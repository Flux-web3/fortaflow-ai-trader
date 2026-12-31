/**
 * The broker Edge Function — one endpoint, several actions.
 *
 * WHY THIS IS SERVER-SIDE AT ALL
 * The cTrader client secret and the trader's OAuth tokens must never reach a browser,
 * and any secret shipped in JavaScript is public. (Until 19 Dec 2026 this function also
 * held a MetaApi token for MetaTrader; that path was removed — see METATRADER_CLOSED.)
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

import { createClient, type SupabaseClient } from "npm:@supabase/supabase-js@2.112.3";

import {
  type AccountSnapshot,
  BrokerError,
  cors,
  hasEnv,
  json,
  netPnl,
  type NormalisedTrade,
  requireEnv,
  syncWindow,
} from "./shared.ts";
import * as ctrader from "./ctrader.ts";
import { requestLog } from "../_shared/log.ts";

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

/**
 * MetaTrader through MetaApi was closed on 19 December 2026 (finding F-3, owner-approved).
 *
 * The old `connect-mt` action sent the trader's login, password and server to MetaApi, which
 * then held the password under an account-wide, trade-capable vendor token, and nothing here
 * enforced the investor (read-only) password. FortaFlow's MetaTrader path is now its own
 * managed gateway (FFB-134); until that ships, MetaTrader history comes in by CSV import.
 * There is deliberately no MetaApi client left in this function.
 */
const METATRADER_CLOSED =
  "MetaTrader can no longer be connected this way. Import your MetaTrader history as a CSV " +
  "while FortaFlow's own read-only MetaTrader connection is being finished.";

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

  // Checked before the row claims to be syncing: only cTrader is synced here now.
  if (connection.platform !== "ctrader") throw new BrokerError(METATRADER_CLOSED);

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
    throw new BrokerError(METATRADER_CLOSED);
  }

  await writeTrades(db, connection, trades);
  const total = await finishSync(db, connection, snapshot, to);

  return { connectionId: connection.id, pulled: trades.length, total, pending: false };
}

async function disconnect(db: SupabaseClient, connection: ConnectionRow): Promise<Response> {
  // No third-party call: MetaApi was removed (F-3), and cTrader tokens live only in
  // broker_credentials, which the cascade below deletes.
  // One statement. broker_trades.connection_id and broker_credentials.connection_id
  // are both ON DELETE CASCADE, so the pulled history and any stored tokens go with
  // it — see migration 0006. Nothing is left behind for this account.
  const { error } = await db.from("broker_connections").delete().eq("id", connection.id);
  if (error) throw new BrokerError(`Could not disconnect: ${error.message}`);

  return json({ ok: true, warning: null });
}

/* ------------------------------------------------------------------ */
/* Router                                                             */
/* ------------------------------------------------------------------ */

Deno.serve(async (request) => {
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
  if (request.method !== "POST") return json({ error: "Use POST." }, 405);

  let body: Record<string, unknown>;
  try {
    body = (await request.json()) as Record<string, unknown>;
  } catch {
    return json({ error: "Expected a JSON body." }, 400);
  }
  const action = str(body["action"]);
  const log = requestLog("broker");

  try {
    const db = admin();

    const bearer = request.headers.get("Authorization") ?? "";
    const jwt = bearer.replace(/^Bearer\s+/i, "");
    // Verified against the auth server rather than decoded here: a signature this
    // function does not check is not an identity, and every action below trusts
    // the id it gets.
    const { data: caller, error: unknown } = jwt
      ? await db.auth.getUser(jwt)
      : { data: { user: null }, error: null };
    // "Not you" is a 4xx. Anything else is the sign-in service failing to say.
    if (
      unknown &&
      unknown.name !== "AuthSessionMissingError" &&
      !(unknown.status && unknown.status < 500)
    ) {
      log.done("retryable", { action, reason: "auth_unavailable" });
      return json({ error: "This is not available right now. Try again later." }, 503);
    }
    const userId = caller.user?.id;
    if (!userId) return json({ error: "Sign in again to manage connected accounts." }, 401);

    /** Which platforms this deployment actually has secrets for. */
    if (action === "providers") {
      return json({
        // Always false: MetaTrader through MetaApi is closed (see METATRADER_CLOSED).
        mt: false,
        ctrader: hasEnv("CTRADER_CLIENT_ID") && hasEnv("CTRADER_CLIENT_SECRET"),
      });
    }

    if (action === "connect-mt") return json({ error: METATRADER_CLOSED }, 410);

    if (action === "ctrader-url") {
      const redirectUri = str(body["redirectUri"]);
      if (!redirectUri) throw new BrokerError("Missing the address to return to.");
      return json({ url: ctrader.authorizeUrl(redirectUri) });
    }

    // Before cTrader is asked: its code works once, so it must not be spent on a database that is
    // closed after a restore. An error here is "not now", never "no such connection".
    if (["connect-ctrader", "sync", "disconnect"].includes(action)) {
      const { error } = await db.from("broker_connections").select("id").limit(1);
      if (error) {
        log.done("retryable", { action, reason: "database_unavailable" });
        return json({ error: "This is not available right now. Try again later." }, 503);
      }
    }

    if (action === "connect-ctrader") return await connectCtrader(db, userId, body);

    if (action === "sync" || action === "disconnect") {
      const connectionId = str(body["connectionId"]);
      if (!connectionId) throw new BrokerError("Which connection?");

      const { data, error: unread } = await db
        .from("broker_connections")
        .select("*")
        .eq("id", connectionId)
        // The service-role key ignores RLS, so this is the check. Without it any
        // signed-in caller could name any connection id.
        .eq("user_id", userId)
        .maybeSingle();
      if (unread) throw new Error(`read the connection: ${unread.message}`);
      if (!data) return json({ error: "That connection does not exist." }, 404);
      const connection = data as ConnectionRow;

      if (action === "disconnect") return await disconnect(db, connection);
      // Refused before the row is marked syncing, so a closed path never rewrites status.
      if (connection.platform !== "ctrader") return json({ error: METATRADER_CLOSED }, 410);

      try {
        return json(await syncConnection(db, connection));
      } catch (error) {
        const retryable = error instanceof BrokerError && error.retryable;
        const message = error instanceof Error ? error.message : "The sync failed.";
        // Never left as 'syncing': a status nothing will ever clear reads as a
        // hung account and hides the reason it stopped.
        //
        // Retryable does not write `last_error`:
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
    log.unexpected(error);
    return json({ error: "Something went wrong on our side. Try again shortly." }, 500);
  }
});
