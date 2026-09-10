/**
 * The provider read surface's domain types.
 *
 * WHY THESE ARE SEPARATE FROM THE `Public*` TYPES IN `types/index.ts`
 * The `Public*` shapes are what the `integrations` Edge Function returns: a
 * projection assembled server-side under the service-role key and handed back with
 * fields deliberately removed. These are what the *browser* reads straight out of
 * Postgres through RLS, and the two are not the same job. `PublicPosition` carries
 * eight fields because that is what a connections-list card needs; a positions table
 * needs stop loss, take profit, swap, commission and the ticket, and inventing them
 * on `PublicPosition` would widen a type that four other callers already depend on.
 *
 * WHY EVERY MONEY FIELD IS `number | null`
 * Null is "the provider did not report this", which is a different fact from zero and
 * has to survive all the way to the screen. A position with no stop loss set and a
 * position whose stop loss is at zero are different trades; a `?? 0` here would make
 * them render identically, and the second one is a trade with no protection. The UI
 * renders null as an em dash and never as a number.
 *
 * WHAT IS DELIBERATELY ABSENT
 * `raw` and `snapshot_raw`. Both hold the provider's untouched payload — `accountRow`
 * in `supabase/functions/connector/ingest-map.ts` writes the entire account block
 * into `snapshot_raw` — so neither is in any column projection and neither has a field
 * here. There is no credential, token, pairing secret or device identifier in this
 * file, and there must never be one: the tables that hold those
 * (`provider_credentials`, `connector_devices`, `connector_pairings`) have RLS on with
 * no policy and their grants revoked, so the browser cannot read them at all. Adding a
 * field here that needed one of them would be a request to weaken that, which is a
 * security bug and not a feature.
 *
 * TENANCY
 * No shape here carries `user_id`, and no reader in `src/services/providers/` accepts
 * one. Scoping is done by the `"read own rows"` RLS policy on all ten synced tables,
 * which compares `(select auth.uid())` from the caller's JWT. A `user_id` supplied by
 * client code could therefore only ever be ignored or wrong, so none is accepted.
 */

import type { Direction } from "@/lib/types";

/* ------------------------------------------------------------------ */
/* Vocabularies — each one mirrors an enum in 0008_integrations.sql    */
/* ------------------------------------------------------------------ */

/** `provider_connection_status`, line 83. */
export type ProviderConnectionStatus =
  "pending" | "connected" | "syncing" | "error" | "disconnected";

/** `provider_environment`, line 88. A demo account must never read as live. */
export type ProviderEnvironment = "live" | "demo" | "sandbox";

/** `provider_side`, line 128. Buy/sell for orders and fills. */
export type ProviderSide = "buy" | "sell";

/** `provider_order_type`, line 136. */
export type ProviderOrderType =
  | "market"
  | "limit"
  | "stop"
  | "stopLimit"
  | "takeProfit"
  | "takeProfitLimit"
  | "trailingStop"
  | "other";

/** `provider_order_status`, line 141. */
export type ProviderOrderStatus =
  | "pending"
  | "open"
  | "partiallyFilled"
  | "filled"
  | "cancelled"
  | "rejected"
  | "expired"
  | "unknown";

/* ------------------------------------------------------------------ */
/* Accounts                                                            */
/* ------------------------------------------------------------------ */

/**
 * One synced trading account, as the account screen and the dashboard read it.
 *
 * `login` is the broker's account number and `server` the broker's server name.
 * Neither is a credential — a login is an identifier the trader reads off their own
 * terminal, and MetaQuotes publishes server names — but `login` is still masked for
 * display by `maskLogin` rather than printed in full, because it is an identifier a
 * support screenshot should not leak.
 */
export interface ProviderAccount {
  id: string;
  connectionId: string;
  /** The broker's own account number. */
  login: string | null;
  /** The broker's server name, e.g. `ICMarketsSC-Demo`. Not a credential. */
  server: string | null;
  /** The broker or provider's own name for itself, `''` when it did not say. */
  providerName: string;
  /** The trader-facing name, defaulted to the login by the connector. */
  label: string;
  /** Account denomination, e.g. `USD`. Null when the provider did not report one. */
  currency: string | null;
  environment: ProviderEnvironment;
  /** `spot`, `margin`, `trading`, … The connector always sends `trading` for MT5. */
  segment: string;
  balance: number | null;
  equity: number | null;
  marginUsed: number | null;
  marginFree: number | null;
  marginLevel: number | null;
  leverage: number | null;
  unrealisedPnl: number | null;
  /** When the provider says it observed this snapshot. */
  observedAt: string | null;
  /** When our ingest last wrote this row. The freshness clock reads this. */
  lastSyncedAt: string | null;
}

/**
 * An account with its connection's status attached.
 *
 * The pair travels together for the reason `ActiveAccount` in
 * `src/components/integrations/queries.ts` documents: a label like "Main" is not
 * identifying on its own, and the status belongs to the connection rather than to the
 * account.
 */
export interface ProviderAccountWithConnection {
  account: ProviderAccount;
  connectionId: string;
  connectionStatus: ProviderConnectionStatus;
  /** The provider slug, e.g. `metatrader`. */
  provider: string;
  connectionLabel: string;
}

/* ------------------------------------------------------------------ */
/* Positions                                                           */
/* ------------------------------------------------------------------ */

/**
 * One open position.
 *
 * `side` is `Direction` (`long`/`short`) rather than `ProviderSide`, matching the
 * `provider_position_side` enum and the rest of the app — a position is long or short,
 * an order is a buy or a sell, and collapsing the two vocabularies is how a short
 * eventually renders as a buy.
 *
 * KNOWN LIMITATION, WORTH KNOWING BEFORE TRUSTING A ROW
 * The table's conflict key is `(user_id, account_id, provider_symbol, side)`, so a
 * hedging-mode account holding three separate long EURUSD tickets stores *one* row and
 * the last write wins. `externalId` is that last ticket, not an aggregate. Documented
 * in `supabase/functions/connector/ingest-rows.ts` and unchanged by this phase.
 */
export interface ProviderPosition {
  id: string;
  accountId: string;
  /** The broker's ticket. Null only if the provider sent none. */
  externalId: string | null;
  /** The broker's own spelling, e.g. `EURUSD.pro`. */
  providerSymbol: string;
  /** Uppercased. Broker suffixes are preserved, not stripped. */
  symbol: string;
  side: Direction;
  quantity: number;
  entryPrice: number | null;
  markPrice: number | null;
  stopLoss: number | null;
  takeProfit: number | null;
  unrealisedPnl: number | null;
  swap: number | null;
  commission: number | null;
  leverage: number | null;
  margin: number | null;
  openedAt: string | null;
  providerUpdatedAt: string | null;
}

/* ------------------------------------------------------------------ */
/* Orders                                                              */
/* ------------------------------------------------------------------ */

/** One order, working or historical. */
export interface ProviderOrder {
  id: string;
  accountId: string;
  externalId: string;
  providerSymbol: string;
  symbol: string;
  side: ProviderSide;
  type: ProviderOrderType;
  status: ProviderOrderStatus;
  /** Requested volume. */
  quantity: number;
  filledQuantity: number;
  /** The requested price. Null for a market order. */
  price: number | null;
  averagePrice: number | null;
  stopPrice: number | null;
  stopLoss: number | null;
  takeProfit: number | null;
  /**
   * Non-null because the column is: `placed_at timestamptz not null default now()`
   * in 0008. Same shape and same reasoning as `ProviderExecution.executedAt`. A
   * nullable type here would force every consumer to write a branch the database
   * cannot reach, and the two would then disagree about whether an order can exist
   * without a time.
   */
  placedAt: string;
  /** When the order reached its final state. The connector sends `timeDone`. */
  providerUpdatedAt: string | null;
}

/* ------------------------------------------------------------------ */
/* Executions                                                          */
/* ------------------------------------------------------------------ */

/**
 * One execution — MetaTrader calls it a deal, and it is a fill.
 *
 * WHY `fee` AND ITS COMPONENTS BOTH APPEAR
 * `fee` is the summed cost the connector has always written: commission + swap + the
 * broker's own fee. `commission` and `swap` are the separate components, added by
 * migration 0014 so the trade-history table can show them as their own columns instead
 * of reading them back out of the `raw` payload client-side. Both are null on rows
 * ingested before 0014 — that is the honest answer for a row whose components were
 * never stored, and the UI renders it as an em dash rather than as zero.
 *
 * SIGN CONVENTION
 * Passed through exactly as MetaTrader reports it, which books a commission as a
 * negative number. Nothing here takes an absolute value or negates, so a cost is
 * negative and `realisedPnl + fee` is the net. Do not "fix" a negative commission into
 * a positive one without also changing every sum downstream.
 */
export interface ProviderExecution {
  id: string;
  accountId: string;
  /** The broker's deal ticket. */
  externalId: string;
  /** The order this fill belongs to. Text, not a foreign key. */
  orderExternalId: string | null;
  /** The position this fill opened or closed. */
  positionExternalId: string | null;
  providerSymbol: string;
  symbol: string;
  side: ProviderSide;
  quantity: number;
  price: number;
  /** commission + swap + broker fee, summed, as MetaTrader signs them. */
  fee: number;
  /** Component of `fee`. Null on rows written before migration 0014. */
  commission: number | null;
  /** Component of `fee`. Null on rows written before migration 0014. */
  swap: number | null;
  feeCurrency: string;
  /** The provider's own profit figure for this fill. */
  realisedPnl: number | null;
  executedAt: string;
}

/* ------------------------------------------------------------------ */
/* Summary and freshness                                               */
/* ------------------------------------------------------------------ */

/**
 * The dashboard's provider tiles, in one shape.
 *
 * `hasAccount` is the discriminator that keeps §6's "do not fabricate values" true.
 * A trader with nothing connected and a trader whose account genuinely holds zero
 * positions are different states, and a tile showing `0` for the first one is a
 * fabricated number. So the empty state is chosen on `hasAccount`, not on whether the
 * counts happen to be zero.
 *
 * Every field is null-when-unreported for the same reason: a dash is a true statement
 * about an unknown, and `0` is a false one.
 */
export interface ProviderAccountSummary {
  hasAccount: boolean;
  /** How many accounts are synced across every connection. */
  connectedAccounts: number;
  openPositions: number;
  /** Fills whose `executedAt` falls on the caller's local today. */
  executionsToday: number;
  balance: number | null;
  equity: number | null;
  /** Summed across open positions. Null when none reported one. */
  unrealisedPnl: number | null;
  currency: string | null;
  /** The most recent ingest write across the accounts counted here. */
  lastSyncedAt: string | null;
}

/**
 * How current the data is, and how sure we are.
 *
 * WHY THIS IS NOT A BOOLEAN
 * The connector pushes on a 60-second loop from a process on the trader's own
 * machine. There is no server-side scheduler, so "connected" is not a promise that
 * data is arriving — it is a statement about the last time some did. `staleness`
 * therefore has three states and the UI must not present any of them as real-time.
 *
 * `unknown` is for an account that has never been synced: it has no `lastSyncedAt` at
 * all, which is not the same as one whose sync is old.
 */
export type ProviderStaleness = "fresh" | "stale" | "unknown";

export interface ProviderSyncStatus {
  /** When ingest last wrote for this account. */
  lastSyncedAt: string | null;
  staleness: ProviderStaleness;
  /** Milliseconds since `lastSyncedAt`, or null when it is null. */
  ageMs: number | null;
  /**
   * The connection's stored status.
   *
   * Frozen at whatever connect/verify last wrote: a connector dead for a week still
   * reads `connected`, because nothing in the connector path writes this column. Never
   * present it as liveness — `staleness` is the honest signal.
   */
  connectionStatus: ProviderConnectionStatus;
}
