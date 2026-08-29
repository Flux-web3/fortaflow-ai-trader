import {
  asBrokerConnectError,
  BrokerConnectError,
  type BrokerFailureContext,
  describeBrokerFailure,
} from "@/lib/services/brokerFailure";
import { getSupabase, isSupabaseConfigured } from "@/lib/supabase/client";
import {
  BROKER_CONNECTION_COLUMNS,
  BROKER_TRADE_COLUMNS,
  type BrokerConnectionRow,
  type BrokerTradeRow,
  toBrokerConnection,
  toBrokerTrade,
} from "@/lib/supabase/rows";
import type { BrokerConnection, BrokerPlatform, BrokerTrade } from "@/lib/types";

/**
 * Connected MT4 / MT5 / cTrader accounts.
 *
 * Split down the middle on purpose. Reads go straight to Postgres through RLS —
 * they are ordinary table queries and routing them through a function would add a
 * cold start to every page load. Everything that touches a provider goes through
 * the `broker` Edge Function, because the MetaApi token and the cTrader client
 * secret cannot exist in a browser: anything shipped to the client is public, and
 * that token can read every account under this app's MetaApi subscription.
 *
 * The one thing this file must never do is write to broker_trades. Those rows are
 * a mirror of what the broker says happened; the RLS policy is select-only, and an
 * edit made here would be silently reverted by the next sync anyway.
 */

/** Which platforms the deployment has secrets for. */
export interface BrokerProviders {
  mt: boolean;
  ctrader: boolean;
}

export interface ConnectMtInput {
  platform: "mt4" | "mt5";
  login: string;
  /** The investor (read-only) password. Sent once, never stored by this app. */
  password: string;
  server: string;
  label?: string;
  isLive?: boolean;
}

export interface SyncOutcome {
  connectionId: string;
  /** Trades read from the provider this run, including ones already held. */
  pulled?: number;
  /** Rows now stored for the connection. */
  total?: number;
  /** True when the provider is still starting the account up — retry, do not report failure. */
  pending?: boolean;
  message?: string;
}

/**
 * The error body from a non-2xx Edge Function response.
 *
 * Worth the trouble because supabase-js does not read it: `error.message` on a
 * FunctionsHttpError is the literal string "Edge Function returned a non-2xx
 * status code", which tells a trader with a mistyped server name nothing at all.
 * The real sentence is in the body, and the body is only readable through
 * `error.context`.
 */
async function messageFrom(error: unknown): Promise<string> {
  const context = (error as { context?: unknown } | null)?.context;
  if (context instanceof Response) {
    try {
      const body = (await context.clone().json()) as { error?: unknown };
      if (typeof body.error === "string" && body.error) return body.error;
    } catch {
      // Not JSON — fall through to the generic message below.
    }
  }
  return error instanceof Error && error.message
    ? error.message
    : "Could not reach the broker service.";
}

async function call<T>(body: Record<string, unknown>): Promise<T> {
  if (!isSupabaseConfigured) {
    throw new Error("Connecting a trading account needs Supabase configured.");
  }

  const { data, error } = await getSupabase().functions.invoke("broker", { body });
  if (error) throw new Error(await messageFrom(error));

  // 202 is a success status, so a "still starting up" answer arrives here rather
  // than as an error. It still carries a message the caller has to surface.
  if (data && typeof data === "object" && typeof (data as { error?: unknown }).error === "string") {
    throw new Error((data as { error: string }).error);
  }
  return data as T;
}

export const brokerService = {
  /**
   * Which platforms can be offered.
   *
   * Fails *open* — the same choice getEnabledProviders makes for sign-in buttons.
   * A network blip on this one call should not hide a connect form that would have
   * worked; the attempt itself reports a missing secret by name.
   */
  async providers(): Promise<BrokerProviders> {
    try {
      return await call<BrokerProviders>({ action: "providers" });
    } catch {
      return { mt: true, ctrader: true };
    }
  },

  async list(): Promise<BrokerConnection[]> {
    if (!isSupabaseConfigured) return [];

    const { data, error } = await getSupabase()
      .from("broker_connections")
      .select(BROKER_CONNECTION_COLUMNS)
      .order("created_at", { ascending: false });

    if (error) throw new Error(`Could not load your connected accounts: ${error.message}`);
    return ((data ?? []) as unknown as BrokerConnectionRow[]).map(toBrokerConnection);
  },

  /**
   * Pulled trades, newest first.
   *
   * @param connectionId omit for every connection at once — the analytics view of
   *   "all my accounts" rather than one card's history.
   * @param limit capped rather than paged because this feeds a recent-activity
   *   list; a full history belongs in a query that knows what it is looking for.
   */
  async trades(connectionId?: string, limit = 200): Promise<BrokerTrade[]> {
    if (!isSupabaseConfigured) return [];

    let query = getSupabase()
      .from("broker_trades")
      .select(BROKER_TRADE_COLUMNS)
      .order("closed_at", { ascending: false })
      .limit(limit);
    if (connectionId) query = query.eq("connection_id", connectionId);

    const { data, error } = await query;
    if (error) throw new Error(`Could not load the pulled trades: ${error.message}`);
    return ((data ?? []) as unknown as BrokerTradeRow[]).map(toBrokerTrade);
  },

  /**
   * Registers an MT account and attempts a first pull.
   *
   * Refuses a platform that is not in `connectablePlatforms` before spending a request
   * on it. The guard is here rather than only on the form because this method is also
   * reachable from a tab that was open before the platform was withdrawn and from a
   * cached bundle, and the failure it prevents is not a clean one — see that constant.
   *
   * @returns pending=true when the provider is still starting the terminal, which
   *   is the normal outcome for a brand new account and takes about a minute. Not
   *   an error: the connection exists and Sync will work shortly.
   */
  async connectMt(input: ConnectMtInput): Promise<SyncOutcome> {
    const context = { platform: input.platform, server: input.server };

    if (!isConnectablePlatform(input.platform)) {
      throw new BrokerConnectError(
        describeBrokerFailure(
          `${platformLabels[input.platform]} accounts cannot be connected yet. MetaTrader 5 is supported today.`,
          context,
        ),
      );
    }

    try {
      return await call<SyncOutcome>({ action: "connect-mt", ...input });
    } catch (error) {
      // Classified here rather than in `call`, because this is the only caller that
      // knows what was attempted — and a server name is most of what makes the answer
      // useful. See brokerFailure.ts for why the provider's own sentence cannot go
      // straight to a trader.
      throw asBrokerConnectError(error, context);
    }
  },

  /**
   * Where to send the user to authorise cTrader.
   *
   * Built server-side because the URL has to carry the client id, and the id is
   * only meaningful next to the secret that redeems the code it comes back with.
   */
  async ctraderAuthorizeUrl(redirectUri: string): Promise<string> {
    const { url } = await call<{ url: string }>({ action: "ctrader-url", redirectUri });
    return url;
  },

  /**
   * Redeems the code cTrader sent back and creates a connection per account it
   * covers. One grant can authorise several accounts, live and demo.
   *
   * @returns the new connection ids. Nothing is synced yet — the caller syncs each,
   *   because several accounts of history in one request would outlast the
   *   function's time limit.
   */
  completeCtrader(code: string, redirectUri: string): Promise<{ connectionIds: string[] }> {
    return call<{ connectionIds: string[] }>({ action: "connect-ctrader", code, redirectUri });
  },

  /**
   * Pulls whatever the provider has that we do not.
   *
   * @param context the connection's own platform and server. Optional, and the reason it
   *   is optional is who calls this: the trader's own Sync now button has a toast to put
   *   the answer on and passes it, while the background pending-retry on /accounts and the
   *   cTrader callback both swallow the rejection by design and have nothing to phrase.
   *   Passing nothing costs only the terminal name, which defaults to MT5.
   */
  async sync(connectionId: string, context: BrokerFailureContext = {}): Promise<SyncOutcome> {
    try {
      return await call<SyncOutcome>({ action: "sync", connectionId });
    } catch (error) {
      // Same reason as connectMt, and this is the path that was still missing it. A sync
      // failure's raw text went straight to `toast.error`, which is how MetaApi's own
      // account uuid came to be printed on /accounts — and how its "top up your account"
      // reached a trader whose account was fine. See brokerFailure.ts.
      throw asBrokerConnectError(error, context);
    }
  },

  /**
   * Removes the connection and everything pulled through it.
   *
   * The deletion is one statement against broker_connections; the trades and any
   * stored tokens go with it by ON DELETE CASCADE (migration 0006), so it cannot
   * half-happen. For MT the account is also deleted from MetaApi, which is what
   * stops the trader's broker password living on at a third party.
   *
   * @returns warning set when the provider-side removal did not complete. Local
   *   data is gone regardless.
   */
  disconnect(connectionId: string): Promise<{ ok: true; warning: string | null }> {
    return call<{ ok: true; warning: string | null }>({ action: "disconnect", connectionId });
  },
};

/** Human label for a platform, used on cards and in the connect form. */
export const platformLabels: Record<BrokerPlatform, string> = {
  mt4: "MetaTrader 4",
  mt5: "MetaTrader 5",
  ctrader: "cTrader",
};

/**
 * The platforms a trader can actually connect today.
 *
 * MT4 is deliberately absent, and this is a product fact rather than a missing secret:
 * the integrations function ships no MT4 provider module, so an MT4 attempt either fails
 * at the provider or — worse — registers a connection that then never pulls anything.
 * That second outcome reads to the trader as FortaFlow quietly losing their trades, which
 * is a far more expensive misunderstanding than a platform openly marked unavailable.
 *
 * Separate from `BrokerProviders`, which answers a different question: that reports which
 * platforms this *deployment* holds secrets for, and its single `mt` flag cannot distinguish
 * MT4 from MT5 in any case. This is the list that does not vary by environment.
 *
 * Exported so the connect form can grey the choice out before it is made. `connectMt`
 * refuses it independently, because a disabled control is a courtesy and not a guarantee.
 */
export const connectablePlatforms: readonly BrokerPlatform[] = ["mt5", "ctrader"];

/** Whether a trader can connect this platform today. See `connectablePlatforms`. */
export function isConnectablePlatform(platform: BrokerPlatform): boolean {
  return connectablePlatforms.includes(platform);
}
