/**
 * FFB-134 — FortaFlow-managed MetaTrader gateway: domain model.
 *
 * The customer enters server, login and investor password in FortaFlow; everything after
 * that runs on FortaFlow-controlled workers. Nothing here runs on, or asks anything of, the
 * customer's own computer.
 *
 * Provider-neutral on purpose: `Platform` is `mt5` today. MT4 is a separate, unverified
 * qualification (docs/integrations/mt-managed-gateway.md §MT4) and is not a value here.
 */

export const PLATFORMS = ["mt5"] as const;
export type Platform = (typeof PLATFORMS)[number];

import { DEFAULT_STALENESS } from "../../src/lib/integrations/managedMt";

export {
  DEFAULT_STALENESS,
  DISPLAY_STATES,
  STORED_STATES,
  type DisplayState,
  type ManagedConnection,
  type StoredState,
} from "../../src/lib/integrations/managedMt";

export const JOB_KINDS = ["validate", "backfill", "incremental"] as const;
export type JobKind = (typeof JOB_KINDS)[number];

export interface SyncJob {
  id: string;
  connectionId: string;
  userId: string;
  kind: JobKind;
  status: "queued" | "running" | "succeeded" | "failed" | "cancelled";
  attempts: number;
  /** Not before (ms epoch): backoff and cadence. */
  runAfter: number;
  /** Opaque per-claim token. A worker must present it to heartbeat, fetch, or complete. */
  leaseToken: string | null;
  leaseUntil: number | null;
  workerId: string | null;
  lastError: string;
  createdAt: number;
}

/** Freemium resource limits (FFB-134 §13). Defaults are conservative and configurable. */
export interface GatewayLimits {
  maxConnectionsPerUser: number;
  /** Hard cap on terminal processes alive at once on this worker host. */
  maxTerminals: number;
  /** Concurrent sync jobs across all users. */
  maxConcurrentJobs: number;
  /** Concurrent jobs for one user (fair share). */
  maxConcurrentJobsPerUser: number;
  maxInitialHistoryDays: number;
  /** Size of one history read window during backfill. */
  backfillChunkDays: number;
  /** Re-read window behind the cursor to catch late or revised records. */
  overlapDays: number;
  /** Minimum time between incremental syncs of one connection. */
  syncCadenceMs: number;
  /** A connection whose last success is older than cadence × this is shown stale. */
  staleAfterCadences: number;
  maxQueuedJobs: number;
  maxAttempts: number;
  backoffBaseMs: number;
  backoffCapMs: number;
  leaseMs: number;
  /** Hard wall-clock budget for one job (terminal start + login + reads + ingest). */
  jobTimeoutMs: number;
  /** Per-terminal memory budget the host reserves when admitting work (MiB). */
  terminalMemoryBudgetMiB: number;
  /** Total memory the host may spend on terminals (MiB). */
  hostMemoryBudgetMiB: number;
}

export const DEFAULT_LIMITS: GatewayLimits = {
  maxConnectionsPerUser: 2,
  maxTerminals: 2,
  maxConcurrentJobs: 2,
  maxConcurrentJobsPerUser: 1,
  maxInitialHistoryDays: 90,
  backfillChunkDays: 30,
  overlapDays: 3,
  ...DEFAULT_STALENESS,
  maxQueuedJobs: 200,
  maxAttempts: 5,
  backoffBaseMs: 30_000,
  backoffCapMs: 30 * 60_000,
  leaseMs: 5 * 60_000,
  jobTimeoutMs: 4 * 60_000,
  // Placeholder budgets until measured on a real MT5/Wine host (see the gateway doc): they
  // bound admission, they are not a measurement.
  terminalMemoryBudgetMiB: 512,
  hostMemoryBudgetMiB: 1024,
};

export class GatewayError extends Error {
  override name = "GatewayError";
  constructor(
    readonly code:
      | "auth_failed"
      | "unsupported_server"
      | "trade_credential_refused"
      | "account_mismatch"
      | "terminal_unavailable"
      | "terminal_crashed"
      | "broker_outage"
      | "timeout"
      | "revoked"
      | "lease_lost"
      | "capacity"
      | "invalid_snapshot"
      | "ingest_rejected"
      | "ingest_unavailable",
    message: string,
    readonly retryable: boolean,
  ) {
    super(message);
  }
}
