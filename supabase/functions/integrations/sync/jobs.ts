/**
 * The job queue: enqueueing a sync, claiming work under a lease, and deciding what a
 * failed job's row should say.
 *
 * WHY A LEASE RATHER THAN A READ-THEN-UPDATE
 * `run-jobs` is called by a Supabase cron schedule *and* by the browser while a job is
 * visibly running, so two ticks overlapping is the normal case rather than a rare race.
 * Two ticks that each selected `status = 'queued'` and then each wrote `running` would
 * both run the whole backfill: every provider request doubled, the trader's rate limit
 * spent twice as fast, and two paging loops writing the same cursor row in an order
 * neither controls. Claiming is therefore a single conditional write inside
 * `claimJobs` — the row is taken by whichever transaction gets there first, and the
 * loser sees a row that is no longer claimable and moves on.
 *
 * WHY AN EXPIRED LEASE IS RECLAIMABLE, WHICH IS NOT AN EDGE CASE
 * An Edge Function killed by its wall-clock limit never reaches any of the terminal
 * writes below. Without expiry that job stays `running` for ever and the trader's
 * connection never finishes syncing, with nothing in the system able to notice. The
 * lease is what makes the platform's own timeout survivable: the row simply becomes
 * claimable again and the next tick continues from the stored cursor.
 *
 * WHAT THIS FILE DELIBERATELY DOES NOT DO
 * It does not retry a request. A 429 or a 502 from a provider is retried inside
 * `core/http.ts`, close enough to the call to honour a `Retry-After` header, and this
 * layer only ever sees the failure that survived that. Retrying here as well would
 * multiply the two ladders together: six job attempts times three request attempts is
 * eighteen hits on a provider that has explicitly asked us to stop, which is how an
 * API key gets banned rather than throttled.
 *
 * It also contains no provider knowledge whatsoever — no name, no branch, no capability
 * special case. A job row names a connection; the composition root turns that into a
 * closure that already holds the right adapter and the decrypted credential, and hands
 * it here as `runSync`. That indirection is the whole reason this file can be tested
 * against a Map and no HTTP.
 */

import type { BackoffPolicy, Failure } from "./backoff.ts";
import { JOB_BACKOFF, deadLetterAttempts, decideRetry } from "./backoff.ts";
import type { ClockLike, LoggerLike } from "./ports.ts";
import { silentLogger } from "./ports.ts";
import type { SyncMode } from "./cursor.ts";
import type { Repo, Row } from "../repo/port.ts";
import type { JobStatus } from "../repo/tables.ts";
import { JOB_COLUMNS, TABLES } from "../repo/tables.ts";
import type { Capability } from "../core/capabilities.ts";

/**
 * What running one job means, as the queue needs to see it.
 *
 * Declared structurally here rather than imported from the engine, for the same reason
 * `ports.ts` mirrors `AdapterContext`: TypeScript compares interfaces by shape, so the
 * queue can be written and tested against a stub before the paging loop exists, and
 * needs no edit when it lands. The dependency that matters is not the engine's code but
 * its answer, and the answer is three facts — how much was written, how far it got, and
 * whether it finished.
 */
export interface SyncRequest {
  userId: string;
  connectionId: string;
  accountId: string;
  mode: SyncMode;
  scope: readonly Capability[];
  /** Epoch ms after which the engine starts no further pages. */
  deadlineAt?: number;
  signal?: AbortSignal;
  jobId?: string;
}

/**
 * What one sync run reports back.
 *
 * `complete` is the field the queue turns on. False does not mean failure — it means
 * the run stopped because its wall-clock budget ran out partway through a two-year
 * backfill, with every page it did read durably written and the cursor sitting exactly
 * where it stopped. That job must be requeued, not failed, which is the distinction
 * `applyContinuation` below exists to make.
 */
export interface SyncReport {
  accountId: string;
  mode: SyncMode;
  startedAt: string;
  finishedAt: string;
  complete: boolean;
  rows: number;
  pages: number;
  /** Free text for a human: "Backfilling executions", never `fetchExecutions`. */
  phase: string;
  /** How much history remains, where the provider can say. Null when it cannot. */
  total?: number | null;
}

/**
 * The injected entry point to the engine.
 *
 * A function rather than an object so the composition root can close over the adapter,
 * the transport, the limiter and the decrypted credential — none of which may be named
 * in this directory — and hand the queue something that takes a request and returns a
 * report.
 */
export type RunSync = (request: SyncRequest) => Promise<SyncReport>;

/**
 * How long a claim holds: five minutes.
 *
 * Chosen against the two failures either side of it. Too short and a lease expires while
 * the job is still legitimately working, a second tick claims it, and the design's whole
 * purpose is defeated more subtly than if there were no lease at all — two workers on
 * one backfill, each believing it holds the row. Too long and a job killed by the
 * platform's wall-clock limit sits unclaimable for that long, which the trader
 * experiences as a connection stuck at "syncing" with no movement.
 *
 * Five minutes clears the Supabase Edge Function wall-clock ceiling, which is measured
 * in low single-digit minutes, so no honest tick can outlive its own lease. And because
 * `pg_cron` can be scheduled every minute, a job lost to a timeout is back in play
 * within roughly one lease rather than one backfill.
 */
export const LEASE_MS = 5 * 60 * 1000;

/** Jobs per tick. Small, because a tick shares one Edge Function's wall clock. */
export const DEFAULT_MAX_JOBS = 5;

/**
 * A job as the browser sees it, mirroring the frozen wire type in
 * `src/lib/types/index.ts`. Redeclared rather than imported because `src/**` compiles
 * under a different tsconfig that this Edge Function cannot pull in.
 */
export interface PublicSyncJob {
  id: string;
  connectionId?: string;
  accountId: string | null;
  mode: SyncMode;
  status: JobStatus;
  phase: string | null;
  progress: { done: number; total: number | null };
  startedAt: string | null;
  finishedAt: string | null;
  /** A sentence for the trader, or null. Never a status code. */
  error: string | null;
  attempts: number;
  willRetry: boolean;
}

/**
 * Whether the worker intends to try this job again — the only place the dead-letter
 * distinction is expressed.
 *
 * The status enum is frozen at five values and none of them is "dead", so a job that has
 * given up and a job that failed a moment ago and will retry shortly are the same
 * `failed` string on the wire. They want different sentences and different buttons, and
 * this predicate is what tells them apart. It is deliberately the whole rule and not a
 * stored column: a boolean written at failure time could disagree with `attempts`, and
 * then two fields would describe one fact.
 */
const computeWillRetry = (status: JobStatus, attempts: number, policy: BackoffPolicy): boolean =>
  status === "failed" && attempts < policy.maxAttempts;

/**
 * Column coercions.
 *
 * The port returns untyped rows on purpose, and PostgREST is looser than its schema:
 * an integer can arrive as a string, a null as a null, an absent column as undefined.
 * Coercing in one place beats `Number(row.attempts)` at eight call sites, where
 * `Number(undefined)` is `NaN` and a `NaN` attempt count compares false against every
 * cap — which would make a dead job retry for ever.
 */
const asText = (value: unknown): string | null =>
  typeof value === "string" && value !== "" ? value : null;

const asCount = (value: unknown): number => {
  if (typeof value === "number" && Number.isFinite(value)) return Math.max(0, value);
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return Math.max(0, parsed);
  }
  return 0;
};

const asNullableCount = (value: unknown): number | null => {
  if (value === null || value === undefined || value === "") return null;
  const parsed = asCount(value);
  return Number.isFinite(parsed) ? parsed : null;
};

/** Project a queue row onto the wire shape. */
export function toPublicJob(row: Row, policy: BackoffPolicy = JOB_BACKOFF): PublicSyncJob {
  const status = (asText(row[JOB_COLUMNS.status]) ?? "queued") as JobStatus;
  const attempts = asCount(row[JOB_COLUMNS.attempts]);
  const connectionId = asText(row[JOB_COLUMNS.connectionId]);
  return {
    id: asText(row[JOB_COLUMNS.id]) ?? "",
    ...(connectionId ? { connectionId } : {}),
    accountId: asText(row[JOB_COLUMNS.accountId]),
    mode: (asText(row[JOB_COLUMNS.mode]) ?? "incremental") as SyncMode,
    status,
    phase: asText(row[JOB_COLUMNS.phase]),
    progress: {
      done: asCount(row[JOB_COLUMNS.progressDone]),
      total: asNullableCount(row[JOB_COLUMNS.progressTotal]),
    },
    startedAt: asText(row[JOB_COLUMNS.startedAt]),
    finishedAt: asText(row[JOB_COLUMNS.finishedAt]),
    error: asText(row[JOB_COLUMNS.error]),
    attempts,
    willRetry: computeWillRetry(status, attempts, policy),
  };
}

/**
 * The `sync-status` read. Always through a scoped handle, so a trader cannot poll
 * another trader's job by guessing an id.
 */
export async function listJobs(input: {
  repo: Repo;
  userId: string;
  connectionId?: string;
  jobId?: string;
  policy?: BackoffPolicy;
}): Promise<PublicSyncJob[]> {
  const scoped = input.repo.scoped(input.userId);
  const rows = await scoped.select(TABLES.jobs, {
    [JOB_COLUMNS.userId]: input.userId,
    ...(input.jobId ? { [JOB_COLUMNS.id]: input.jobId } : {}),
    ...(input.connectionId ? { [JOB_COLUMNS.connectionId]: input.connectionId } : {}),
  });
  return rows.map((row) => toPublicJob(row, input.policy ?? JOB_BACKOFF));
}

export interface EnqueueInput {
  repo: Repo;
  userId: string;
  connectionId: string;
  accountId?: string | null;
  mode?: SyncMode;
  scope?: readonly Capability[];
  clock: ClockLike;
}

/**
 * Enqueue a sync and return immediately.
 *
 * The action never blocks for a backfill: two years of executions across six
 * capabilities cannot finish inside an HTTP request, and an endpoint that tried would
 * time out having done most of the work and reported none of it. So the contract is
 * `{ jobId, status, queued: true }` and the browser polls.
 *
 * The id is generated here and inserted explicitly rather than defaulted by Postgres,
 * because a caller that needs the id in its response cannot wait to be told it, and
 * elsewhere in this system an id is bound into a credential's AAD before the row exists
 * at all. One habit, consistently applied, beats two.
 *
 * `locked_until` is set to now rather than left null so that a job is claimable the
 * instant it lands: `claimJobs` compares a timestamp, and a null would either need a
 * special case in every implementation of the port or would sort as claimable by
 * accident. Saying so explicitly means the queue has one rule.
 */
export async function enqueueSync(input: EnqueueInput): Promise<{
  jobId: string;
  status: JobStatus;
  queued: true;
}> {
  const jobId = crypto.randomUUID();
  const nowIso = input.clock.iso();
  const scoped = input.repo.scoped(input.userId);

  await scoped.insert(TABLES.jobs, {
    [JOB_COLUMNS.id]: jobId,
    [JOB_COLUMNS.userId]: input.userId,
    [JOB_COLUMNS.connectionId]: input.connectionId,
    [JOB_COLUMNS.accountId]: input.accountId ?? null,
    [JOB_COLUMNS.mode]: input.mode ?? "incremental",
    [JOB_COLUMNS.scope]: input.scope ? [...input.scope] : null,
    [JOB_COLUMNS.status]: "queued",
    [JOB_COLUMNS.phase]: "Waiting to start",
    [JOB_COLUMNS.progressDone]: 0,
    [JOB_COLUMNS.progressTotal]: null,
    [JOB_COLUMNS.attempts]: 0,
    [JOB_COLUMNS.lockedUntil]: nowIso,
    [JOB_COLUMNS.error]: null,
    [JOB_COLUMNS.startedAt]: null,
    [JOB_COLUMNS.finishedAt]: null,
    [JOB_COLUMNS.createdAt]: nowIso,
  });

  return { jobId, status: "queued", queued: true };
}

/**
 * Coerce anything thrown into a `Failure`.
 *
 * `IntegrationError` already has this shape, so the common path is a pass-through. The
 * defensive branches matter more than they look: a thrown string, or a provider client
 * rejecting with a raw response object, would otherwise be stringified straight into the
 * `error` column, which is rendered to the trader. That is both incomprehensible and a
 * plausible way to leak a signed URL. Anything unrecognised becomes a non-retryable
 * `unknown` with a sentence written here, and the real value goes to the log instead.
 *
 * Unrecognised is non-retryable on purpose. A failure we cannot classify is one we have
 * no reason to believe will pass on a second attempt, and retrying it six times over six
 * hours turns a code bug into sustained load with no better outcome.
 */
export function toFailure(thrown: unknown): Failure {
  if (
    typeof thrown === "object" &&
    thrown !== null &&
    typeof (thrown as { kind?: unknown }).kind === "string" &&
    typeof (thrown as { retryable?: unknown }).retryable === "boolean" &&
    typeof (thrown as { message?: unknown }).message === "string"
  ) {
    const shaped = thrown as Failure;
    return {
      kind: shaped.kind,
      retryable: shaped.retryable,
      message: shaped.message,
      ...(typeof shaped.retryAfterMs === "number" ? { retryAfterMs: shaped.retryAfterMs } : {}),
    };
  }
  return {
    kind: "unknown",
    retryable: false,
    message: "The sync stopped with an unexpected error. Support has the details.",
  };
}

/** The patch for a run that finished everything it was asked for. */
const successPatch = (report: SyncReport, nowIso: string): Row => ({
  [JOB_COLUMNS.status]: "succeeded",
  [JOB_COLUMNS.phase]: report.phase,
  [JOB_COLUMNS.progressDone]: report.rows,
  [JOB_COLUMNS.progressTotal]: report.total ?? null,
  [JOB_COLUMNS.error]: null,
  [JOB_COLUMNS.lockedUntil]: nowIso,
  [JOB_COLUMNS.finishedAt]: nowIso,
});

/**
 * The patch for a run that stopped because its budget ran out mid-backfill.
 *
 * WHY THIS UNDOES THE ATTEMPT INCREMENT
 * `claimJobs` increments `attempts` as it takes the lease, which is right for a job that
 * might die without writing anything — the count has to survive a crash to be worth
 * having. But a continuation is not a failure. A two-year backfill legitimately spans
 * many ticks, and if each tick kept its increment the job would hit the six-attempt cap
 * and dead-letter itself after six ticks of perfectly healthy progress, with every page
 * it read already durably written. So the claim's increment is given back: the row is
 * restored to the count it had before this tick, floored at zero.
 *
 * The count is derived by subtracting one from the claimed row rather than remembered,
 * because the claimed row is the only value known to be what the database holds.
 *
 * `locked_until` is now, not a backoff delay — there is nothing wrong, and making the
 * trader wait thirty seconds between pages of their own history would turn a two-minute
 * backfill into an afternoon. `finished_at` stays null: it is not finished.
 */
const continuationPatch = (report: SyncReport, attempts: number, nowIso: string): Row => ({
  [JOB_COLUMNS.status]: "queued",
  [JOB_COLUMNS.phase]: report.phase,
  [JOB_COLUMNS.progressDone]: report.rows,
  [JOB_COLUMNS.progressTotal]: report.total ?? null,
  [JOB_COLUMNS.attempts]: Math.max(0, attempts - 1),
  [JOB_COLUMNS.lockedUntil]: nowIso,
  [JOB_COLUMNS.error]: null,
  [JOB_COLUMNS.finishedAt]: null,
});

/**
 * The patch for a failure, from a decision `backoff.ts` already made.
 *
 * Both outcomes are `failed`, because the status enum is frozen at five values and a
 * dead-lettered job has nowhere else to go. What separates them is `attempts`: a retry
 * leaves the claimed count and pushes the lease out by the backoff delay, so
 * `claimJobs` finds it again when the delay elapses; a dead letter is raised to the cap,
 * which is exactly what stops `claimJobs` from ever reclaiming it. Raising the count is
 * how a permanent failure on the first attempt — a revoked key, which will be revoked on
 * the sixth try too — stops immediately instead of burning six hours to learn nothing.
 *
 * `finished_at` is null on a retry and set on a dead letter, so "when did this end" has
 * an answer only when it has actually ended.
 */
const failurePatch = (
  decision: { retry: boolean; delayMs: number; reason: string },
  attempts: number,
  nowMs: number,
  nowIso: string,
  policy: BackoffPolicy,
): Row =>
  decision.retry
    ? {
        [JOB_COLUMNS.status]: "failed",
        [JOB_COLUMNS.attempts]: attempts,
        [JOB_COLUMNS.lockedUntil]: new Date(nowMs + decision.delayMs).toISOString(),
        [JOB_COLUMNS.error]: decision.reason,
        [JOB_COLUMNS.finishedAt]: null,
      }
    : {
        [JOB_COLUMNS.status]: "failed",
        [JOB_COLUMNS.attempts]: deadLetterAttempts(attempts, policy),
        [JOB_COLUMNS.lockedUntil]: nowIso,
        [JOB_COLUMNS.error]: decision.reason,
        [JOB_COLUMNS.finishedAt]: nowIso,
      };

export interface WorkerTickInput {
  repo: Repo;
  clock: ClockLike;
  runSync: RunSync;
  max?: number;
  log?: LoggerLike;
  policy?: BackoffPolicy;
  leaseMs?: number;
  /** Epoch ms after which the tick starts no further jobs. */
  deadlineAt?: number;
  signal?: AbortSignal;
  /** Injected so a test can assert the backoff ladder instead of tolerating it. */
  random?: () => number;
  /**
   * Drain only this trader's jobs. Absent means every trader's.
   *
   * WHY A TICK HAS A SCOPE AT ALL
   * `run-jobs` has two callers with two entitlements. The unattended scheduler serves the
   * whole deployment and leaves this off; a browser polling its own spinner passes its own
   * id, because a signed-in trader draining the deployment's queue spends other traders'
   * provider rate-limit budget and is told a queue depth that is not theirs. The value
   * arrives from the request's verified credential in `actions/sync.ts` and is never read
   * from the body — a client-supplied id here would be the same hole with extra steps.
   */
  userId?: string;
}

/** Whether the tick may still start another job. */
const budgetSpent = (input: WorkerTickInput, nowMs: number): boolean =>
  input.signal?.aborted === true || (input.deadlineAt !== undefined && nowMs >= input.deadlineAt);

/**
 * Hand a claimed job back without running it.
 *
 * Used when the tick's own budget runs out with jobs still leased. Holding leases the
 * tick will never honour would make those jobs unclaimable for five minutes for no
 * reason, which the trader sees as a queue that stalled. Releasing them to `queued` with
 * an immediate lease lets the next tick — possibly already running — pick them up now.
 * The claim's attempt increment is given back for the same reason a continuation gives
 * it back: nothing was tried, so nothing was spent.
 */
const releasePatch = (attempts: number, nowIso: string): Row => ({
  [JOB_COLUMNS.status]: "queued",
  [JOB_COLUMNS.attempts]: Math.max(0, attempts - 1),
  [JOB_COLUMNS.lockedUntil]: nowIso,
});

/**
 * One worker tick: claim what is runnable, run it, record what happened.
 *
 * WHY THE JOBS RUN ONE AFTER ANOTHER RATHER THAN CONCURRENTLY
 * The obvious `Promise.all` is wrong here in two ways. Every job in a tick shares this
 * Edge Function's memory and, for jobs on the same provider, a rate-limit budget — so
 * five concurrent backfills is the reliable way to get five traders' API keys throttled
 * at the same instant. And a sequential loop bounds the cost of one poisoned connection
 * to its own iteration, where a concurrent one lets a job that hangs until the wall-clock
 * limit take every other claimed job down with it, unrecorded.
 *
 * WHY EVERY JOB IS WRAPPED INDIVIDUALLY
 * "Do not allow one broken provider connection to affect other users or integrations" is
 * a requirement, and a tick is the one place in this system where different users' work
 * touches the same execution. A single unguarded `await` would mean one trader's revoked
 * key aborts the tick and leaves every other claimed job leased-but-untouched for five
 * minutes — so the broken connection would slow down everybody, repeatedly, which is
 * precisely the outcome the requirement names. The `try` around each job is therefore not
 * defensive habit, it is the isolation boundary.
 */
export async function runJobs(input: WorkerTickInput): Promise<{
  ran: number;
  remaining: number;
  failed: number;
}> {
  const log = input.log ?? silentLogger;
  const policy = input.policy ?? JOB_BACKOFF;
  const leaseMs = input.leaseMs ?? LEASE_MS;
  const max = input.max ?? DEFAULT_MAX_JOBS;

  // The one legitimately cross-user handle in the engine, and the reason is stated so it
  // is greppable: a scheduled tick serves every trader and cannot scope itself to one. The
  // unscoped reach ends at the queue — each job's own data is touched through a scoped
  // handle re-entered with the `user_id` off the row.
  //
  // `input.userId` narrows even that. When it is set the handle is still the service one —
  // the queue functions are granted to `service_role` alone — but the claim carries a
  // user predicate, so a browser-triggered tick reaches only its own rows. The reason
  // string says which of the two this is, because "the worker claimed across all users"
  // in a log next to a browser request is the shape of the bug this closes.
  const service = input.repo.service(
    input.userId === undefined
      ? "scheduled worker tick claims queued sync jobs across all users"
      : "browser-triggered worker tick claims queued sync jobs for its own caller",
  );

  const claimed = await service.claimJobs({
    max,
    now: input.clock.now(),
    leaseMs,
    maxAttempts: policy.maxAttempts,
    userId: input.userId,
  });

  let ran = 0;
  let failed = 0;

  for (const row of claimed) {
    const jobId = asText(row[JOB_COLUMNS.id]);
    const userId = asText(row[JOB_COLUMNS.userId]);
    const attempts = asCount(row[JOB_COLUMNS.attempts]);

    // THE FENCE. Every write this iteration makes is conditional on the lease still
    // holding the value `claimJobs` gave us.
    //
    // Without it there is a silent corruption that only appears under the exact
    // conditions the lease exists to handle. This worker's lease expires — it was slow,
    // or the platform stalled it — a second worker legitimately reclaims the row and
    // starts again, and then this worker finishes and writes `succeeded` over a job
    // somebody else now owns. The row would claim to be finished while a live worker was
    // still paging, and the second worker's own terminal write would later contradict it.
    // Filtering on the lease we hold makes a stale write match zero rows instead, which
    // is the only safe outcome: we lost the row, so we say nothing about it.
    const where = {
      [JOB_COLUMNS.id]: jobId,
      [JOB_COLUMNS.lockedUntil]: row[JOB_COLUMNS.lockedUntil],
    };

    // A row the queue cannot attribute to a user cannot be run through a scoped handle,
    // and running it through the service handle would be a tenancy hole opened by a data
    // fault. Dead-letter it and carry on.
    if (!jobId || !userId) {
      log.error("sync job row is unusable", { jobId, hasUser: Boolean(userId) });
      if (jobId) {
        await service.update(TABLES.jobs, where, {
          [JOB_COLUMNS.status]: "failed",
          [JOB_COLUMNS.attempts]: deadLetterAttempts(attempts, policy),
          [JOB_COLUMNS.error]: "This job could not be run and needs to be re-created.",
          [JOB_COLUMNS.lockedUntil]: input.clock.iso(),
          [JOB_COLUMNS.finishedAt]: input.clock.iso(),
        });
        failed += 1;
      }
      continue;
    }

    if (budgetSpent(input, input.clock.now())) {
      await service.update(TABLES.jobs, where, releasePatch(attempts, input.clock.iso()));
      continue;
    }

    try {
      const started = await service.update(TABLES.jobs, where, {
        [JOB_COLUMNS.status]: "running",
        [JOB_COLUMNS.startedAt]: asText(row[JOB_COLUMNS.startedAt]) ?? input.clock.iso(),
        [JOB_COLUMNS.error]: null,
      });
      // The job stopped being ours between the claim and here: cancelled by a disconnect, or
      // reclaimed. Running it anyway would call the provider for nothing.
      if (started === 0) {
        log.info("sync job was cancelled or reclaimed before it started", { jobId });
        continue;
      }

      const report = await input.runSync({
        userId,
        connectionId: asText(row[JOB_COLUMNS.connectionId]) ?? "",
        accountId: asText(row[JOB_COLUMNS.accountId]) ?? "",
        mode: (asText(row[JOB_COLUMNS.mode]) ?? "incremental") as SyncMode,
        scope: Array.isArray(row[JOB_COLUMNS.scope])
          ? (row[JOB_COLUMNS.scope] as Capability[])
          : [],
        ...(input.deadlineAt === undefined ? {} : { deadlineAt: input.deadlineAt }),
        ...(input.signal === undefined ? {} : { signal: input.signal }),
        jobId,
      });

      const nowIso = input.clock.iso();
      const changed = await service.update(
        TABLES.jobs,
        where,
        report.complete
          ? successPatch(report, nowIso)
          : continuationPatch(report, attempts, nowIso),
      );

      // Zero rows changed means the fence turned us away: our lease expired mid-job and
      // another worker owns the row now. Nothing is lost — every page we read was
      // durably written and the cursor advanced with it, so the new owner resumes from
      // exactly there. What we must not do is claim the outcome as ours.
      if (changed === 0) {
        log.warn("sync job lease was lost before its result could be recorded", { jobId });
      } else {
        ran += 1;
      }
    } catch (thrown) {
      // The isolation boundary. Nothing past this point may throw, because a throw here
      // would escape the loop and strand every job claimed after this one.
      failed += 1;
      const failure = toFailure(thrown);
      const decision = decideRetry(failure, attempts, policy, {
        ...(input.random === undefined ? {} : { random: input.random }),
      });

      log.warn("sync job failed", {
        jobId,
        attempts,
        kind: failure.kind,
        retry: decision.retry,
        delayMs: decision.delayMs,
      });

      try {
        await service.update(
          TABLES.jobs,
          where,
          failurePatch(decision, attempts, input.clock.now(), input.clock.iso(), policy),
        );
      } catch (writeFailure) {
        // The database refused the write that records the failure. There is nothing left
        // to try and nowhere else to put it, but the lease still expires on its own, so
        // the job returns to the queue rather than being lost. Log and keep going: the
        // remaining claimed jobs belong to other traders and are still runnable.
        log.error("could not record a failed sync job", {
          jobId,
          kind: toFailure(writeFailure).kind,
        });
      }
    }
  }

  // Measured after the work, so a browser polling `run-jobs` sees the queue shrink. The
  // count uses the same attempt cap as the claim, or a dead-lettered job would be counted
  // as outstanding for ever and the UI would never report the queue as drained. It uses
  // the same scope for the same reason: `remaining` is the number a trader reads as their
  // own backlog, and answering it with the deployment's depth is the leak this closes.
  const remaining = await service.countRunnable({
    now: input.clock.now(),
    maxAttempts: policy.maxAttempts,
    userId: input.userId,
  });

  return { ran, remaining, failed };
}
