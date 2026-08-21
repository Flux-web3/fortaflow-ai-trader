/**
 * Shapes and helpers shared by the two broker adapters.
 *
 * The point of this file is that index.ts never learns which provider it is
 * talking to. Both adapters return NormalisedTrade[] and an AccountSnapshot, so
 * adding a third platform later means writing one more adapter, not editing the
 * router, the database writes or the UI.
 */

/**
 * One realised trade, in this app's terms rather than the provider's.
 *
 * Money is already scaled to whole account currency here — cTrader sends integers
 * with a separate exponent and MetaApi sends floats, and reconciling that inside
 * each adapter is what stops the difference leaking into the database.
 */
export interface NormalisedTrade {
  /** The provider's id for the closing deal. Unique per connection. */
  externalId: string;
  positionId: string;
  symbol: string;
  /**
   * The direction of the *position*, not of the closing deal. Closing a long is a
   * sell, and recording that as a short would invert every long trade in the
   * history. null for deposits, withdrawals and credit adjustments, which arrive
   * in the same feed and have no side.
   */
  direction: "long" | "short" | null;
  volume: number;
  entryPrice: number | null;
  exitPrice: number | null;
  openedAt: string | null;
  closedAt: string;
  profit: number;
  commission: number;
  swap: number;
  comment: string;
  raw: unknown;
}

/** The account header shown on the connection card, refreshed on every sync. */
export interface AccountSnapshot {
  brokerName: string;
  currency: string;
  balance: number | null;
  equity: number | null;
  leverage: number | null;
}

export interface SyncResult {
  snapshot: AccountSnapshot;
  trades: NormalisedTrade[];
}

/**
 * A failure the trader can act on — a wrong password, an unknown server, a
 * provider that is still thinking. Thrown message goes straight to the UI, so it
 * has to read as a sentence rather than as a status code.
 */
export class BrokerError extends Error {
  readonly retryable: boolean;

  constructor(message: string, options: { retryable?: boolean } = {}) {
    super(message);
    this.name = "BrokerError";
    this.retryable = options.retryable ?? false;
  }
}

export const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

export function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...cors, "Content-Type": "application/json" },
  });
}

/**
 * A required secret, or a message naming it.
 *
 * Deliberately not defaulted. A missing MetaApi token that silently became an
 * empty string would surface as "authorization failed" from the provider, which
 * sends whoever is debugging it to the wrong place entirely.
 */
export function requireEnv(name: string): string {
  const value = Deno.env.get(name);
  if (!value) {
    throw new BrokerError(
      `This server is missing ${name}. Set it under Edge Functions → Secrets in the Supabase dashboard, then try again.`,
    );
  }
  return value;
}

export const hasEnv = (name: string): boolean => Boolean(Deno.env.get(name));

/** Coerce whatever a provider sent into a finite number, or null. */
export function toNumber(value: unknown): number | null {
  if (value === null || value === undefined || value === "") return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

const round = (value: number) => Math.round(value * 100) / 100;

/** profit + commission + swap, rounded once. Both costs arrive already signed. */
export const netPnl = (trade: NormalisedTrade): number =>
  round(trade.profit + trade.commission + trade.swap);

/**
 * How far back a first sync reaches, and how far back a repeat sync re-reads.
 *
 * The overlap exists because a broker can post a deal with a timestamp slightly
 * earlier than the moment it became visible — swap and commission in particular
 * are often booked late. Re-reading three days on every sync costs one extra page
 * of history and closes that gap; the unique (connection_id, external_id) index
 * makes the repeats upserts rather than duplicates.
 */
export const FIRST_SYNC_DAYS = 730;
export const RESYNC_OVERLAP_DAYS = 3;

export function syncWindow(lastSyncedAt: string | null): { from: Date; to: Date } {
  const to = new Date();
  const days = lastSyncedAt ? RESYNC_OVERLAP_DAYS : FIRST_SYNC_DAYS;
  const anchor = lastSyncedAt ? new Date(lastSyncedAt) : to;
  const from = new Date(anchor.getTime() - days * 24 * 60 * 60 * 1000);
  return { from, to };
}
