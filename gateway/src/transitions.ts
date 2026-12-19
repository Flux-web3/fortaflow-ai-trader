/**
 * What a job outcome does to the job and to the connection. Pure, so the policy is tested
 * once and both stores (in-memory and Postgres) only APPLY it, guarded by the lease token.
 */
import { backoffMs } from "./governor";
import type { GatewayLimits, ManagedConnection, StoredState, SyncJob } from "./model";
import type { JobOutcome } from "./worker";

export interface Transition {
  job: { status: SyncJob["status"]; attempts: number; runAfter: number; lastError: string };
  connection: Partial<
    Pick<
      ManagedConnection,
      | "state"
      | "reason"
      | "lastSuccessAt"
      | "cursor"
      | "historyFrom"
      | "historyTo"
      | "historyPartial"
    >
  >;
  /** Destroy the sealed credential (trade-capable password supplied). */
  discardCredential: boolean;
  /** A follow-up job to enqueue (validation → backfill). */
  followUp: SyncJob["kind"] | null;
  audit: { event: string; detail: Record<string, unknown> };
}

const minIso = (a: string | null, b: string | null) =>
  a === null ? b : b === null ? a : a < b ? a : b;
const maxIso = (a: string | null, b: string | null) =>
  a === null ? b : b === null ? a : a > b ? a : b;

const TERMINAL_STATE: Partial<Record<string, StoredState>> = {
  auth_failed: "auth_failed",
  account_mismatch: "auth_failed",
  unsupported_server: "unsupported",
  trade_credential_refused: "trade_credential_refused",
  ingest_rejected: "error",
  revoked: "revoked",
};

export function applyOutcome(
  conn: ManagedConnection,
  job: SyncJob,
  outcome: JobOutcome,
  now: number,
  limits: GatewayLimits,
  random: () => number,
): Transition {
  const nowIso = new Date(now).toISOString();
  if (outcome.ok) {
    const firstImportDone = job.kind !== "validate";
    return {
      job: { status: "succeeded", attempts: job.attempts, runAfter: job.runAfter, lastError: "" },
      connection: {
        state: "active",
        reason: outcome.historyPartial
          ? "The broker returned only part of the requested history; it will be retried."
          : "",
        // A validation is a probe (login + identity + one day), not an import: it must not
        // move the cursor, or a failed backfill would be skipped in favour of incremental.
        ...(firstImportDone
          ? {
              lastSuccessAt: nowIso,
              cursor: outcome.cursor ?? conn.cursor,
              historyFrom: minIso(conn.historyFrom, outcome.historyFrom),
              historyTo: maxIso(conn.historyTo, outcome.historyTo),
              historyPartial: outcome.historyPartial,
            }
          : {}),
      },
      discardCredential: false,
      followUp: job.kind === "validate" ? "backfill" : null,
      audit: {
        event: job.kind === "validate" ? "validated" : "synced",
        detail: {
          kind: job.kind,
          accepted: outcome.accepted,
          refused: outcome.refused,
          historyPartial: outcome.historyPartial,
          positionsComplete: outcome.positionsComplete,
          metrics: outcome.metrics,
        },
      },
    };
  }

  const attempts = job.attempts + 1;
  const terminal = TERMINAL_STATE[outcome.code];
  if (!outcome.retryable || terminal !== undefined) {
    return {
      job: { status: "failed", attempts, runAfter: job.runAfter, lastError: outcome.message },
      connection: { state: terminal ?? "error", reason: outcome.message },
      discardCredential: outcome.discardCredential,
      followUp: null,
      audit: { event: "sync_failed", detail: { code: outcome.code, retryable: false } },
    };
  }
  if (attempts >= limits.maxAttempts) {
    return {
      job: { status: "failed", attempts, runAfter: job.runAfter, lastError: outcome.message },
      connection: {
        // `error` keeps the last good data; the UI derives "stale" from lastSuccessAt.
        state: "error",
        reason: `Sync failed ${attempts} times (${outcome.message}). Your last synced data is kept.`,
      },
      discardCredential: false,
      followUp: null,
      audit: { event: "retries_exhausted", detail: { code: outcome.code, attempts } },
    };
  }
  return {
    job: {
      status: "queued",
      attempts,
      runAfter: now + backoffMs(attempts, limits, random),
      lastError: outcome.message,
    },
    connection: { reason: `Retrying: ${outcome.message}` },
    discardCredential: false,
    followUp: null,
    audit: { event: "sync_retry_scheduled", detail: { code: outcome.code, attempts } },
  };
}
