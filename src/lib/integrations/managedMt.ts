/**
 * FFB-134 — FortaFlow-managed MetaTrader connection states, shared by the web app (what the
 * customer sees) and the gateway worker (what it writes). One definition, two consumers, so
 * the UI and the worker can never disagree about what "stale" means.
 *
 * "Stale" is never stored: nothing writes a row at the moment data goes stale, so it is
 * derived from the last success and the clock on every read. Stale data is never "live".
 * Pure module: no I/O, no secrets.
 */

/**
 * Stored connection states (the registry row). "Connected but stale" is NOT stored: it is
 * derived at read time from `lastSuccessAt` and the cadence, because nothing writes a row at
 * the moment data goes stale.
 */
export const STORED_STATES = [
  "pending",
  "validating",
  "active",
  "auth_failed",
  "unsupported",
  "trade_credential_refused",
  "worker_unavailable",
  "error",
  "revoked",
] as const;
export type StoredState = (typeof STORED_STATES)[number];

/** What the UI shows (FFB-134 §6). */
export const DISPLAY_STATES = [
  "not_connected",
  "pending",
  "validating",
  "connected_syncing",
  "connected_stale",
  "partial_history",
  "auth_failed",
  "unsupported",
  "worker_unavailable",
  "revoked",
] as const;
export type DisplayState = (typeof DISPLAY_STATES)[number];

export interface ManagedConnection {
  connectionId: string;
  userId: string;
  platform: "mt5";
  /** Exact trade-server identifier as the broker publishes it. */
  server: string;
  login: string;
  state: StoredState;
  /** Human-readable, secret-free reason for the current state. */
  reason: string;
  /** Last fully successful sync (ISO). */
  lastSuccessAt: string | null;
  /** Earliest/latest broker history the store holds for this connection. */
  historyFrom: string | null;
  historyTo: string | null;
  /** True when the last sync could not read the whole requested history. */
  historyPartial: boolean;
  /** Where the next incremental window starts (ISO). Null before the initial backfill. */
  cursor: string | null;
  consentAt: string;
  consentVersion: string;
  revokedAt: string | null;
  createdAt: string;
}

export interface StalenessPolicy {
  syncCadenceMs: number;
  staleAfterCadences: number;
}

/** The freemium cadence: one incremental sync per hour; stale after three missed. */
export const DEFAULT_STALENESS: StalenessPolicy = {
  syncCadenceMs: 60 * 60 * 1000,
  staleAfterCadences: 3,
};

const isoOrNull = (v: unknown): string | null =>
  typeof v === "string" && v !== "" ? new Date(v).toISOString() : null;

/**
 * One `mt_gateway_connections` row → `ManagedConnection`. Shared by the browser (RLS
 * select-own) and the gateway (service role) so the two can never read the row differently.
 * The table holds no secret; the credential lives in `mt_gateway_credentials`, which the
 * browser cannot select at all.
 */
export function managedConnectionFromRow(r: Record<string, unknown>): ManagedConnection {
  const state = String(r["state"]);
  return {
    connectionId: String(r["connection_id"]),
    userId: String(r["user_id"]),
    platform: "mt5",
    server: String(r["server"]),
    login: String(r["login"]),
    // An unknown state from a newer schema reads as an error, never as healthy.
    state: (STORED_STATES as readonly string[]).includes(state) ? (state as StoredState) : "error",
    reason: String(r["reason"] ?? ""),
    lastSuccessAt: isoOrNull(r["last_success_at"]),
    historyFrom: isoOrNull(r["history_from"]),
    historyTo: isoOrNull(r["history_to"]),
    historyPartial: r["history_partial"] === true,
    cursor: isoOrNull(r["cursor_at"]),
    consentAt: String(r["consent_at"] ?? ""),
    consentVersion: String(r["consent_version"] ?? ""),
    revokedAt: isoOrNull(r["revoked_at"]),
    createdAt: String(r["created_at"] ?? ""),
  };
}

export interface DisplayStatus {
  state: DisplayState;
  /** Secret-free, customer-readable sentence. */
  message: string;
  lastSuccessAt: string | null;
  historyFrom: string | null;
  historyTo: string | null;
  /** Never true when the state is stale, failed, revoked or unavailable. */
  current: boolean;
}

export function displayStatus(
  c: ManagedConnection | null,
  now: number,
  limits: StalenessPolicy,
): DisplayStatus {
  const base = {
    lastSuccessAt: c?.lastSuccessAt ?? null,
    historyFrom: c?.historyFrom ?? null,
    historyTo: c?.historyTo ?? null,
  };
  const mk = (state: DisplayState, message: string, current = false): DisplayStatus => ({
    ...base,
    state,
    message,
    current,
  });
  if (c === null) return mk("not_connected", "No MetaTrader account is connected.");
  switch (c.state) {
    case "revoked":
      return mk("revoked", "Disconnected. FortaFlow no longer holds or uses this credential.");
    case "pending":
      return mk("pending", "Connection received. Waiting for a FortaFlow worker to validate it.");
    case "validating":
      return mk("validating", "FortaFlow is signing in to your broker with the investor password.");
    case "auth_failed":
      return mk("auth_failed", c.reason || "The broker rejected the login or investor password.");
    case "unsupported":
      return mk("unsupported", c.reason || "This broker server is not supported. Use CSV import.");
    case "trade_credential_refused":
      return mk(
        "auth_failed",
        "That password allows trading. FortaFlow only accepts the read-only investor password; the credential was discarded.",
      );
    case "worker_unavailable":
      return mk(
        "worker_unavailable",
        c.reason || "FortaFlow's sync capacity is full. Your last synced data is kept.",
      );
    case "error":
    case "active": {
      if (c.lastSuccessAt === null) {
        return c.state === "error"
          ? mk("worker_unavailable", c.reason || "The last sync failed and will be retried.")
          : mk("validating", "Connected. The first history import has not finished yet.");
      }
      const age = now - Date.parse(c.lastSuccessAt);
      const staleAfter = limits.syncCadenceMs * limits.staleAfterCadences;
      if (!(age <= staleAfter) || c.state === "error") {
        return mk(
          "connected_stale",
          `Data is not current. Last successful sync: ${c.lastSuccessAt}.${
            c.reason ? ` ${c.reason}` : ""
          }`,
        );
      }
      if (c.historyPartial) {
        return mk(
          "partial_history",
          "Connected. The broker returned only part of the requested history.",
          true,
        );
      }
      return mk("connected_syncing", "Connected and syncing.", true);
    }
  }
}
