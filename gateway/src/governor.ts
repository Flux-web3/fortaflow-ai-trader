/**
 * Freemium resource governor and fair scheduler (FFB-134 §13).
 *
 * Every admission decision is explicit and explainable. When capacity is exhausted work is
 * DEFERRED, never dropped, and the connection is reported as degraded with the reason —
 * the last good data stays where it is.
 */
import type { GatewayLimits, SyncJob } from "./model";

export interface CapacitySnapshot {
  runningJobs: number;
  runningByUser: ReadonlyMap<string, number>;
  liveTerminals: number;
  /** MiB currently reserved for live terminals on this host. */
  reservedMemoryMiB: number;
}

export type Admission =
  | { admit: true }
  | {
      admit: false;
      reason: "global_concurrency" | "user_concurrency" | "terminal_cap" | "memory_budget";
    };

export function admit(job: SyncJob, cap: CapacitySnapshot, limits: GatewayLimits): Admission {
  if (cap.runningJobs >= limits.maxConcurrentJobs)
    return { admit: false, reason: "global_concurrency" };
  if ((cap.runningByUser.get(job.userId) ?? 0) >= limits.maxConcurrentJobsPerUser) {
    return { admit: false, reason: "user_concurrency" };
  }
  if (cap.liveTerminals >= limits.maxTerminals) return { admit: false, reason: "terminal_cap" };
  if (cap.reservedMemoryMiB + limits.terminalMemoryBudgetMiB > limits.hostMemoryBudgetMiB) {
    return { admit: false, reason: "memory_budget" };
  }
  return { admit: true };
}

/**
 * Fair order: among runnable jobs, users with fewer jobs running go first; then validation
 * before backfill before incremental (a new customer waiting on "validating" matters more
 * than a refresh); then oldest first. Deterministic for a given input.
 */
export function fairOrder(
  jobs: readonly SyncJob[],
  runningByUser: ReadonlyMap<string, number>,
  now: number,
): SyncJob[] {
  const rank = { validate: 0, backfill: 1, incremental: 2 } as const;
  return jobs
    .filter((j) => j.status === "queued" && j.runAfter <= now)
    .slice()
    .sort(
      (a, b) =>
        (runningByUser.get(a.userId) ?? 0) - (runningByUser.get(b.userId) ?? 0) ||
        rank[a.kind] - rank[b.kind] ||
        a.runAfter - b.runAfter ||
        a.createdAt - b.createdAt ||
        a.id.localeCompare(b.id),
    );
}

/** Exponential backoff with FULL jitter (no fleet-wide lockstep after an outage). */
export function backoffMs(attempt: number, limits: GatewayLimits, random: () => number): number {
  const ceiling = Math.min(
    limits.backoffCapMs,
    limits.backoffBaseMs * 2 ** Math.max(0, attempt - 1),
  );
  return Math.floor(random() * ceiling);
}

export interface HistoryWindow {
  from: number;
  to: number;
}

const DAY = 86_400_000;

/**
 * The history windows one job must read.
 *  - backfill: [now − min(requested, cap), now] in `backfillChunkDays` chunks, oldest first;
 *  - incremental: [cursor − overlap, now] in one window (the overlap re-reads late/revised
 *    records; idempotent upserts make the re-read harmless).
 */
export function planWindows(
  kind: SyncJob["kind"],
  now: number,
  cursorIso: string | null,
  requestedDays: number,
  limits: GatewayLimits,
): HistoryWindow[] {
  if (kind === "validate") return [{ from: now - DAY, to: now }];
  if (kind === "incremental" && cursorIso !== null) {
    const cursor = Date.parse(cursorIso);
    const from = Math.max(
      cursor - limits.overlapDays * DAY,
      now - limits.maxInitialHistoryDays * DAY,
    );
    return [{ from: Math.min(from, now), to: now }];
  }
  const days = Math.max(1, Math.min(requestedDays, limits.maxInitialHistoryDays));
  const start = now - days * DAY;
  const out: HistoryWindow[] = [];
  for (let from = start; from < now; from += limits.backfillChunkDays * DAY) {
    out.push({ from, to: Math.min(now, from + limits.backfillChunkDays * DAY) });
  }
  return out;
}
