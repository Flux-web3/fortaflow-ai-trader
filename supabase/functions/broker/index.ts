/**
 * The broker Edge Function — one endpoint, several actions.
 *
 * WHY THIS IS SERVER-SIDE AT ALL
 * Three things here must never reach a browser: the MetaApi token (it can read and
 * trade every account under this app's MetaApi subscription), the cTrader client
 * secret, and the trader's own broker password. A browser calling MetaApi directly
 * would have to hold the first, and any secret shipped in JavaScript is public.
 *
 * WHY ONE FUNCTION AND NOT SIX
 * Every action needs the same three things: the caller's identity, the connection
 * row, and the service-role client that can write to tables the browser cannot.
 * Splitting them into six functions would duplicate that setup six times and give
 * the user six `supabase functions deploy` commands to run instead of one.
 *
 * WHAT THE CALLER MAY NOT DECIDE
 * user_id is taken from the verified JWT, never from the request body, and every
 * database read is filtered by it — the service-role key bypasses RLS, so this
 * filter is the only thing standing between one trader and another's history.
 */

import { withCors } from "../_shared/cors.ts";
import { createClient, type SupabaseClient } from "npm:@supabase/supabase-js@2.112.3";

import {
  type AccountSnapshot,
  BrokerError,
  hasEnv,
  json,
  netPnl,
  type NormalisedTrade,
  requireEnv,
  syncWindow,
} from "./shared.ts";
import * as ctrader from "./ctrader.ts";
import * as metaapi from "./metaapi.ts";

type Platform = "mt4" | "mt5" | "ctrader";

interface ConnectionRow {
  id: string;
  user_id: string;
  platform: Platform;
  label: string;
  account_login: string;
  server: string;
  is_live: boolean;
  external_account_id: string | null;
  status: string;
  last_synced_at: string | null;
}

const admin = (): SupabaseClient =>
  createClient(requireEnv("SUPABASE_URL"), requireEnv("SUPABASE_SERVICE_ROLE_KEY"), {
    auth: { persistSession: false, autoRefreshToken: false },
  });

/** A trimmed non-empty string from untrusted JSON, or "". */
const str = (value: unknown): string => (typeof value === "string" ? value.trim() : "");

/* ------------------------------------------------------------------ */
/* Writing a sync into the database                                    */
/* ------------------------------------------------------------------ */

/**
 * 500 rows a statement. Postgres will take far more, but each row carries the
 * provider's whole payload in `raw`, and one 40,000-row statement is a single
 * point of failure where eighty smaller ones are resumable.
 */
const CHUNK = 500;

async function writeTrades(
  db: SupabaseClient,
  connection: ConnectionRow,
  trades: NormalisedTrade[],
): Promise<void> {
  const rows = trades.map((trade) => ({
    connection_id: connection.id,
    user_id: connection.user_id,
    external_id: trade.externalId,
    position_id: trade.positionId,
    symbol: trade.symbol,
    direction: trade.direction,
    volume: trade.volume,
    entry_price: trade.entryPrice,
    exit_price: trade.exitPrice,
    opened_at: trade.openedAt,
    closed_at: trade.closedAt,
    profit: trade.profit,
    commission: trade.commission,
    swap: trade.swap,
    net_pnl: netPnl(trade),
    comment: trade.comment,
    raw: trade.raw ?? {},
  }));

  for (let start = 0; start < rows.length; start += CHUNK) {
    const { error } = await db
      .from("broker_trades")
      // The overlap window re-reads days already pulled, so conflicts are the
      // normal case, not an error: a late-booked swap updates the row it belongs
      // to instead of appearing twice.
      .upsert(rows.slice(start, start + CHUNK), { onConflict: "connection_id,external_id" });
    if (error) throw new BrokerError(`Could not save the pulled trades: ${error.message}`);
  }
}

async function finishSync(
  db: SupabaseClient,
  connection: ConnectionRow,
  snapshot: AccountSnapshot,
  syncedTo: Date,
): Promise<number> {
  const { count } = await db
    .from("broker_trades")
    .select("id", { count: "exact", head: true })
    .eq("connection_id", connection.id);

  const total = count ?? 0;
  await db
    .from("broker_connections")
    .update({
      status: "connected",
      broker_name: snapshot.brokerName,
      currency: snapshot.currency,
      balance: snapshot.balance,
      equity: snapshot.equity,
      leverage: snapshot.leverage,
      last_synced_at: syncedTo.toISOString(),
      last_error: "",
      synced_trades: total,
    })
    .eq("id", connection.id);

  return total;
}

/* ------------------------------------------------------------------ */
/* cTrader token handling                                              */
/* ------------------------------------------------------------------ */

interface StoredSecret {
  accessToken?: string;
  refreshToken?: string;
}

/**
 * A usable cTrader access token for this connection, refreshing if it is close to
 * expiry.
 *
 * The refresh is written back to every connection sharing the same refresh token,
 * not just this one. cTrader invalidates the old refresh token when it issues a
 * new pair, so a trader who connected four accounts from one grant would find
 * three of them permanently broken the first time the fourth refreshed.
 */
async function ctraderAccessToken(db: SupabaseClient, connection: ConnectionRow): Promise<string> {
  const { data } = await db
    .from("broker_credentials")
    .select("secret, expires_at")
    .eq("connection_id", connection.id)
    .maybeSingle();

  const secret = (data?.secret ?? {}) as StoredSecret;
  if (!secret.refreshToken) {
    throw new BrokerError(
      "This cTrader connection has lost its authorisation. Disconnect it and connect again.",
    );
  }

  const expiresAt = data?.expires_at ? new Date(data.expires_at as string).getTime() : 0;
  // A minute of headroom: a token that expires mid-sync fails halfway through and
  // leaves the connection in 'syncing' with a confusing message.
  if (secret.accessToken && expiresAt > Date.now() + 60_000) return secret.accessToken;

  const renewed = await ctrader.refreshTokens(secret.refreshToken);
  const { data: siblings } = await db
    .from("broker_credentials")
    .select("connection_id, secret")
    .eq("user_id", connection.user_id);

  const share = (siblings ?? []).filter(
    (row) => (row.secret as StoredSecret | null)?.refreshToken === secret.refreshToken,
  );
  const targets = share.length ? share.map((row) => row.connection_id as string) : [connection.id];

  await db.from("broker_credentials").upsert(
    targets.map((connectionId) => ({
      connection_id: connectionId,
      user_id: connection.user_id,
      secret: { accessToken: renewed.accessToken, refreshToken: renewed.refreshToken },
      expires_at: renewed.expiresAt,
    })),
    { onConflict: "connection_id" },
  );

  return renewed.accessToken;
}

/* ------------------------------------------------------------------ */
/* Actions                                                            */
/* ------------------------------------------------------------------ */

async function connectMt(
  db: SupabaseClient,
  userId: string,
  body: Record<string, unknown>,
): Promise<Response> {
  const platform = str(body["platform"]);
  const login = str(body["login"]);
  const password = typeof body["password"] === "string" ? body["password"] : "";
  const server = str(body["server"]);
  const label = str(body["label"]);
  const isLive = body["isLive"] !== false;

  if (platform !== "mt4" && platform !== "mt5") {
    throw new BrokerError("Choose MetaTrader 4 or MetaTrader 5.");
  }
  if (!login || !password || !server) {
    throw new BrokerError("Account number, password and server are all needed.");
  }

  // Checked before provisioning so a reconnect of an account already registered
  // reuses it rather than paying for a duplicate.
  const existing = await metaapi.findAccount(login, server);
  const accountId =
    existing ??
    (await metaapi.provisionAccount({
      platform,
      login,
      password,
      server,
      name: label || `${platform.toUpperCase()} ${login}`,
    }));

  const { data: connection, error } = await db
    .from("broker_connections")
    .upsert(
      {
        user_id: userId,
        platform,
        label: label || `${platform.toUpperCase()} ${login}`,
        account_login: login,
        server,
        is_live: isLive,
        external_account_id: accountId,
        status: "pending",
        last_error: "",
      },
      { onConflict: "user_id,platform,account_login" },
    )
    .select("*")
    .single();

  if (error || !connection) {
    throw new BrokerError(`Could not save the connection: ${error?.message ?? "unknown error"}`);
  }

  // Try to pull straight away. A reconnect of an account MetaApi still has running
  // succeeds here; a brand new one almost never does, because the terminal behind it takes
  // a minute or two to reach the broker for the first time. Both are normal, and
  // `ensureReady` inside the sync is what tells either of them apart from an account that
  // is genuinely broken — it also starts a stopped account on the way past, which is why
  // there is no longer an eager deploy above it.
  try {
    return json(await syncConnection(db, connection as ConnectionRow));
  } catch (cause) {
    const id = (connection as ConnectionRow).id;
    const retryable = cause instanceof BrokerError && cause.retryable;
    const message = cause instanceof Error ? cause.message : "The account is still starting up.";

    // The branch is the point, and it is the same rule as the sync handler's. A retryable
    // failure is not an error — it means "ask again shortly" — so it must not write
    // `last_error`, which the connection card draws as the reason an account needs
    // attention. Recording MetaApi's "not connected to broker yet" there is how a
    // connection under a minute from working came to be presented as broken.
    await db
      .from("broker_connections")
      .update(
        retryable
          ? { status: "pending", last_error: "" }
          : { status: "error", last_error: message },
      )
      .eq("id", id);

    return json({
      connectionId: id,
      pending: retryable,
      message: retryable ? `Account connected. ${message}` : message,
    });
  }
}

async function connectCtrader(
  db: SupabaseClient,
  userId: string,
  body: Record<string, unknown>,
): Promise<Response> {
  const code = str(body["code"]);
  const redirectUri = str(body["redirectUri"]);
  if (!code || !redirectUri) throw new BrokerError("The cTrader sign-in did not complete.");

  const tokens = await ctrader.exchangeCode(code, redirectUri);
  const accounts = await ctrader.listAccounts(tokens.accessToken);
  if (!accounts.length) {
    throw new BrokerError(
      "cTrader reported no trading accounts for that login. Check you granted access to the account you meant.",
    );
  }

  const connectionIds: string[] = [];
  for (const account of accounts) {
    const login = account.login || account.ctidTraderAccountId;
    const { data: connection, error } = await db
      .from("broker_connections")
      .upsert(
        {
          user_id: userId,
          platform: "ctrader",
          label: `${account.brokerTitle || "cTrader"} ${login}${account.isLive ? "" : " (demo)"}`,
          account_login: login,
          server: account.brokerTitle,
          is_live: account.isLive,
          external_account_id: account.ctidTraderAccountId,
          broker_name: account.brokerTitle,
          status: "pending",
          last_error: "",
        },
        { onConflict: "user_id,platform,account_login" },
      )
      .select("id")
      .single();

    if (error || !connection) continue;
    const connectionId = connection.id as string;
    connectionIds.push(connectionId);

    // One grant covers every account it listed, so each connection gets its own
    // copy of the same pair. The row is unreachable with the publishable key —
    // broker_credentials has RLS on and no policy at all.
    await db.from("broker_credentials").upsert(
      {
        connection_id: connectionId,
        user_id: userId,
        secret: { accessToken: tokens.accessToken, refreshToken: tokens.refreshToken },
        expires_at: tokens.expiresAt,
      },
      { onConflict: "connection_id" },
    );
  }

  if (!connectionIds.length) throw new BrokerError("Could not save the cTrader connection.");
  // Deliberately not synced here. A grant can cover several accounts and each may
  // hold years of history; doing them all inline would outlast the function's time
  // limit and report a failure for work that had partly succeeded.
  return json({ connectionIds, synced: false });
}

async function syncConnection(db: SupabaseClient, connection: ConnectionRow) {
  if (!connection.external_account_id) {
    throw new BrokerError("This connection was never finished. Disconnect it and try again.");
  }

  // Checked before the row claims to be syncing, because 'syncing' is a promise that data
  // is on its way. MetaApi hands back an account id long before the terminal behind it has
  // reached the broker, and reading it that early is the whole of the failure `ensureReady`
  // exists to stop. It also returns the region the account is really running in — which is
  // why nothing below can build a client-API URL without having called it.
  const region =
    connection.platform === "ctrader"
      ? ""
      : await metaapi.ensureReady(connection.external_account_id);

  await db.from("broker_connections").update({ status: "syncing" }).eq("id", connection.id);

  const { from, to } = syncWindow(connection.last_synced_at);
  let snapshot: AccountSnapshot;
  let trades: NormalisedTrade[];

  if (connection.platform === "ctrader") {
    const accessToken = await ctraderAccessToken(db, connection);
    const result = await ctrader.syncAccount({
      accessToken,
      ctidTraderAccountId: connection.external_account_id,
      isLive: connection.is_live,
      from,
      to,
    });
    snapshot = result.snapshot;
    trades = result.trades;
  } else {
    snapshot = await metaapi.accountInformation(connection.external_account_id, region);
    trades = await metaapi.pullHistory(connection.external_account_id, from, to, region);
  }

  await writeTrades(db, connection, trades);
  const total = await finishSync(db, connection, snapshot, to);

  return { connectionId: connection.id, pulled: trades.length, total, pending: false };
}

async function disconnect(db: SupabaseClient, connection: ConnectionRow): Promise<Response> {
  // MetaApi is holding the trader's broker password, so removing our row is only
  // half of a disconnect. Done first, because if it fails we want to say so — but
  // not to refuse, which would leave the trader unable to disconnect at all.
  let warning: string | null = null;
  if (connection.platform !== "ctrader" && connection.external_account_id) {
    try {
      warning = await metaapi.deleteAccount(connection.external_account_id);
    } catch (error) {
      warning = error instanceof Error ? error.message : "Could not reach MetaApi.";
    }
  }

  // One statement. broker_trades.connection_id and broker_credentials.connection_id
  // are both ON DELETE CASCADE, so the pulled history and any stored tokens go with
  // it — see migration 0006. Nothing is left behind for this account.
  const { error } = await db.from("broker_connections").delete().eq("id", connection.id);
  if (error) throw new BrokerError(`Could not disconnect: ${error.message}`);

  return json({
    ok: true,
    warning: warning
      ? `Disconnected and deleted the stored history. One thing did not complete: ${warning}`
      : null,
  });
}

/* ------------------------------------------------------------------ */
/* Router                                                             */
/* ------------------------------------------------------------------ */

Deno.serve(
  withCors(
    async (request) => {
      if (request.method !== "POST") return json({ error: "Use POST." }, 405);

      let body: Record<string, unknown>;
      try {
        body = (await request.json()) as Record<string, unknown>;
      } catch {
        return json({ error: "Expected a JSON body." }, 400);
      }
      const action = str(body["action"]);

      try {
        const db = admin();

        const bearer = request.headers.get("Authorization") ?? "";
        const jwt = bearer.replace(/^Bearer\s+/i, "");
        // Verified against the auth server rather than decoded here: a signature this
        // function does not check is not an identity, and every action below trusts
        // the id it gets.
        const { data: caller } = jwt ? await db.auth.getUser(jwt) : { data: { user: null } };
        const userId = caller.user?.id;
        if (!userId) return json({ error: "Sign in again to manage connected accounts." }, 401);

        /** Which platforms this deployment actually has secrets for. */
        if (action === "providers") {
          return json({
            mt: hasEnv("METAAPI_TOKEN"),
            ctrader: hasEnv("CTRADER_CLIENT_ID") && hasEnv("CTRADER_CLIENT_SECRET"),
          });
        }

        if (action === "connect-mt") return await connectMt(db, userId, body);

        if (action === "ctrader-url") {
          const redirectUri = str(body["redirectUri"]);
          if (!redirectUri) throw new BrokerError("Missing the address to return to.");
          return json({ url: ctrader.authorizeUrl(redirectUri) });
        }

        if (action === "connect-ctrader") return await connectCtrader(db, userId, body);

        if (action === "sync" || action === "disconnect") {
          const connectionId = str(body["connectionId"]);
          if (!connectionId) throw new BrokerError("Which connection?");

          const { data } = await db
            .from("broker_connections")
            .select("*")
            .eq("id", connectionId)
            // The service-role key ignores RLS, so this is the check. Without it any
            // signed-in caller could name any connection id.
            .eq("user_id", userId)
            .maybeSingle();
          if (!data) return json({ error: "That connection does not exist." }, 404);
          const connection = data as ConnectionRow;

          if (action === "disconnect") return await disconnect(db, connection);

          try {
            return json(await syncConnection(db, connection));
          } catch (error) {
            const retryable = error instanceof BrokerError && error.retryable;
            const message = error instanceof Error ? error.message : "The sync failed.";
            // Never left as 'syncing': a status nothing will ever clear reads as a
            // hung account and hides the reason it stopped.
            //
            // Retryable does not write `last_error`, for the reason spelled out in connectMt:
            // that column is the connection card's "needs attention" text, and a provider
            // saying "come back in a minute" is not that. Leaving it empty is also what keeps
            // the row in 'pending', which is the signal the client polls on.
            await db
              .from("broker_connections")
              .update(
                retryable
                  ? { status: "pending", last_error: "" }
                  : { status: "error", last_error: message },
              )
              .eq("id", connection.id);
            return json({ error: message, retryable }, retryable ? 202 : 400);
          }
        }

        return json({ error: `Unknown action "${action}".` }, 400);
      } catch (error) {
        if (error instanceof BrokerError) {
          return json(
            { error: error.message, retryable: error.retryable },
            error.retryable ? 202 : 400,
          );
        }
        console.error("broker function failed", error);
        return json({ error: "Something went wrong on our side. Try again shortly." }, 500);
      }
    },
    { methods: "POST, OPTIONS", allowedOrigins: () => Deno.env.get("ALLOWED_ORIGINS") },
  ),
);
