/**
 * The queue's behaviour, asserted against a Map and a fake clock.
 *
 * These four groups exist because `sync/jobs.ts` compiling proves nothing about the only
 * things it is for. A lease-based queue is correct or incorrect exactly at the moments
 * that are hard to reach — two workers arriving together, a lease expiring under a live
 * job, an attempt count landing on its cap, one trader's broken connection sharing a tick
 * with two working ones — and none of those is exercised by a happy-path run.
 *
 * Time is injected throughout. A queue test that slept for real would take six hours to
 * assert the backoff ladder and would be flaky at every rung.
 */

import { describe, expect, test } from "bun:test";

import { fakeClock } from "../support/clock.ts";
import { inMemoryRepo } from "../support/repo.ts";
import type { Row } from "../support/repo.ts";
import {
  JOB_BACKOFF,
  deadLetterAttempts,
  nextDelayMs,
} from "../../supabase/functions/integrations/sync/backoff.ts";
import type { Repo } from "../../supabase/functions/integrations/repo/port.ts";
import { JOB_COLUMNS, TABLES } from "../../supabase/functions/integrations/repo/tables.ts";
import type { RunSync, SyncReport } from "../../supabase/functions/integrations/sync/jobs.ts";
import {
  LEASE_MS,
  enqueueSync,
  listJobs,
  runJobs,
  toFailure,
  toPublicJob,
} from "../../supabase/functions/integrations/sync/jobs.ts";

/**
 * The double, checked against the port it stands in for. An identity with a declared
 * type rather than a cast: if `InMemoryRepo` ever stops implementing `Repo`, this is a
 * type error under `check:tests` instead of a silent mismatch.
 */
const asRepo = (repo: Repo): Repo => repo;

const report = (over: Partial<SyncReport> = {}): SyncReport => ({
  accountId: "acct-a",
  mode: "incremental",
  startedAt: "2026-01-05T09:00:00.000Z",
  finishedAt: "2026-01-05T09:00:01.000Z",
  complete: true,
  rows: 12,
  pages: 1,
  phase: "Backfilling executions",
  ...over,
});

/** A run that always succeeds, recording which jobs it was asked for. */
const recordingRun =
  (seen: string[], over: Partial<SyncReport> = {}): RunSync =>
  (request) => {
    seen.push(request.jobId ?? "");
    return Promise.resolve(report({ accountId: request.accountId, ...over }));
  };

/**
 * Arrange one queue row.
 *
 * `locked_until` is seeded as `null`, and every override below writes an ISO instant,
 * because the column is a `timestamptz`: ISO is what `sync/jobs.ts` writes, what
 * `repo/db.ts` sends over the wire, and now what the double reads. A number here throws
 * rather than being coerced, so the representation cannot drift back apart unnoticed.
 */
function seedJob(repo: ReturnType<typeof inMemoryRepo>, over: Partial<Row> = {}): string {
  const id = (over[JOB_COLUMNS.id] as string | undefined) ?? crypto.randomUUID();
  repo.seed(TABLES.jobs, [
    {
      [JOB_COLUMNS.id]: id,
      [JOB_COLUMNS.userId]: "alice",
      [JOB_COLUMNS.connectionId]: "conn-a",
      [JOB_COLUMNS.accountId]: "acct-a",
      [JOB_COLUMNS.mode]: "incremental",
      [JOB_COLUMNS.scope]: ["executions"],
      [JOB_COLUMNS.status]: "queued",
      [JOB_COLUMNS.phase]: "Waiting to start",
      [JOB_COLUMNS.progressDone]: 0,
      [JOB_COLUMNS.progressTotal]: null,
      [JOB_COLUMNS.attempts]: 0,
      [JOB_COLUMNS.lockedUntil]: null,
      [JOB_COLUMNS.error]: null,
      [JOB_COLUMNS.startedAt]: null,
      [JOB_COLUMNS.finishedAt]: null,
      ...over,
    },
  ]);
  return id;
}

const jobRow = (repo: ReturnType<typeof inMemoryRepo>, id: string): Row => {
  const found = repo.rows(TABLES.jobs).find((row) => row[JOB_COLUMNS.id] === id);
  if (!found) throw new Error(`no job row ${id}`);
  return found;
};

/** A failure shaped the way `IntegrationError` is, without importing one. */
const failure = (kind: string, retryable: boolean, message = "The provider refused.") => ({
  kind,
  retryable,
  message,
});

describe("the claim is atomic", () => {
  /**
   * The test that justifies the whole design.
   *
   * `run-jobs` is reachable from a cron schedule and from the browser at the same time,
   * so two ticks overlapping is ordinary. A read-then-write claim — select the queued
   * rows, then mark them running — passes every sequential test and fails this one,
   * because both ticks would see the same queued row and both would run the backfill.
   */
  test("two concurrent ticks run one job exactly once", async () => {
    const repo = inMemoryRepo();
    const clock = fakeClock();
    const seen: string[] = [];
    const id = seedJob(repo);

    const [first, second] = await Promise.all([
      runJobs({ repo: asRepo(repo), clock, runSync: recordingRun(seen) }),
      runJobs({ repo: asRepo(repo), clock, runSync: recordingRun(seen) }),
    ]);

    expect(seen).toEqual([id]);
    expect(first.ran + second.ran).toBe(1);
    expect(jobRow(repo, id)[JOB_COLUMNS.status]).toBe("succeeded");
  });

  test("the loser of a race claims nothing rather than erroring", async () => {
    const repo = inMemoryRepo();
    const clock = fakeClock();
    const seen: string[] = [];
    seedJob(repo);

    const results = await Promise.all([
      runJobs({ repo: asRepo(repo), clock, runSync: recordingRun(seen) }),
      runJobs({ repo: asRepo(repo), clock, runSync: recordingRun(seen) }),
      runJobs({ repo: asRepo(repo), clock, runSync: recordingRun(seen) }),
    ]);

    expect(results.filter((result) => result.ran === 1)).toHaveLength(1);
    expect(results.filter((result) => result.ran === 0)).toHaveLength(2);
    expect(results.every((result) => result.failed === 0)).toBe(true);
  });

  test("a claim takes the lease it advertises", async () => {
    const repo = inMemoryRepo();
    const clock = fakeClock();
    const id = seedJob(repo);
    const start = clock.now();

    // A run that never resolves would hold the lease; instead observe the lease the
    // claim wrote by reading the row from inside the run.
    let leaseDuringRun: unknown;
    await runJobs({
      repo: asRepo(repo),
      clock,
      runSync: () => {
        leaseDuringRun = jobRow(repo, id)[JOB_COLUMNS.lockedUntil];
        return Promise.resolve(report());
      },
    });

    expect(leaseDuringRun).toBe(new Date(start + LEASE_MS).toISOString());
  });
});

describe("a lease expires", () => {
  /**
   * Why expiry is not an edge case: an Edge Function killed by its wall-clock limit
   * reaches none of the terminal writes, so without reclamation the row stays `running`
   * for ever and the trader's connection never finishes syncing. Nothing in the system
   * would notice — there is no error and no failed status, just a job that stopped.
   */
  test("a held lease is not claimable, and an expired one is", async () => {
    const repo = inMemoryRepo();
    const clock = fakeClock();
    const seen: string[] = [];
    const id = seedJob(repo, {
      [JOB_COLUMNS.status]: "running",
      [JOB_COLUMNS.attempts]: 1,
      [JOB_COLUMNS.lockedUntil]: new Date(clock.now() + LEASE_MS).toISOString(),
    });

    const held = await runJobs({ repo: asRepo(repo), clock, runSync: recordingRun(seen) });
    expect(held.ran).toBe(0);
    expect(seen).toEqual([]);

    await clock.advance(LEASE_MS + 1);

    const expired = await runJobs({ repo: asRepo(repo), clock, runSync: recordingRun(seen) });
    expect(expired.ran).toBe(1);
    expect(seen).toEqual([id]);
  });

  /**
   * The fence.
   *
   * A worker whose lease expired mid-job must not write its result over a row another
   * worker has since taken over. The stale write would mark the job `succeeded` while a
   * live worker was still paging it, and the live worker's own terminal write would then
   * contradict it — a row that reports two different outcomes, with no way to tell which
   * one the trader is looking at.
   *
   * The slow worker is simulated by letting a second tick reclaim the row from inside the
   * first worker's `runSync`, which is exactly the interleaving the fence exists for.
   */
  test("a worker whose lease was taken over cannot record its result", async () => {
    const repo = inMemoryRepo();
    const clock = fakeClock();
    const id = seedJob(repo);
    const seen: string[] = [];

    const slow = await runJobs({
      repo: asRepo(repo),
      clock,
      runSync: async () => {
        // Our lease lapses and a second worker legitimately reclaims the row.
        await clock.advance(LEASE_MS + 1);
        await runJobs({ repo: asRepo(repo), clock, runSync: recordingRun(seen) });
        return report({ phase: "Stale result from the slow worker" });
      },
    });

    // The second worker owns the outcome. The first is turned away and admits it.
    expect(seen).toEqual([id]);
    expect(slow.ran).toBe(0);
    expect(jobRow(repo, id)[JOB_COLUMNS.phase]).toBe("Backfilling executions");
  });
});

describe("job-level retry and the dead-letter boundary", () => {
  const throwing =
    (thrown: unknown): RunSync =>
    () =>
      Promise.reject(thrown);
  const noJitter = () => 0;

  test("a retryable failure increments attempts and waits the ladder's delay", async () => {
    const repo = inMemoryRepo();
    const clock = fakeClock();
    const id = seedJob(repo);
    const at = clock.now();

    const tick = await runJobs({
      repo: asRepo(repo),
      clock,
      runSync: throwing(failure("network", true, "The connection dropped.")),
      random: noJitter,
    });

    const row = jobRow(repo, id);
    const expected = nextDelayMs(1, JOB_BACKOFF, { random: noJitter });

    expect(tick.failed).toBe(1);
    expect(tick.ran).toBe(0);
    expect(row[JOB_COLUMNS.status]).toBe("failed");
    expect(row[JOB_COLUMNS.attempts]).toBe(1);
    expect(row[JOB_COLUMNS.lockedUntil]).toBe(new Date(at + expected).toISOString());
    // Not finished — it is going to run again, and a `finished_at` would say otherwise.
    expect(row[JOB_COLUMNS.finishedAt]).toBeNull();
    expect(toPublicJob(row).willRetry).toBe(true);
  });

  /**
   * The boundary, asserted from both sides.
   *
   * One attempt before the cap must still retry and one at the cap must not, because a
   * queue that gives up one attempt early silently shortens every trader's retry window
   * and one that gives up one attempt late keeps hammering a provider that has already
   * refused six times. Only the pair of assertions pins it.
   */
  test("the last attempt retries and the one on the cap dead-letters", async () => {
    const repo = inMemoryRepo();
    const clock = fakeClock();
    const cap = JOB_BACKOFF.maxAttempts;

    const penultimate = seedJob(repo, { [JOB_COLUMNS.attempts]: cap - 2 });
    await runJobs({
      repo: asRepo(repo),
      clock,
      runSync: throwing(failure("providerDown", true)),
      random: noJitter,
    });
    const stillGoing = jobRow(repo, penultimate);
    expect(stillGoing[JOB_COLUMNS.attempts]).toBe(cap - 1);
    expect(toPublicJob(stillGoing).willRetry).toBe(true);
    expect(stillGoing[JOB_COLUMNS.finishedAt]).toBeNull();

    const last = seedJob(repo, { [JOB_COLUMNS.attempts]: cap - 1 });
    await runJobs({
      repo: asRepo(repo),
      clock,
      runSync: throwing(failure("providerDown", true)),
      random: noJitter,
    });
    const done = jobRow(repo, last);
    expect(done[JOB_COLUMNS.attempts]).toBe(cap);
    expect(done[JOB_COLUMNS.status]).toBe("failed");
    expect(toPublicJob(done).willRetry).toBe(false);
    expect(done[JOB_COLUMNS.finishedAt]).toBe(clock.iso());
  });

  /**
   * A permanent failure must not spend the ladder.
   *
   * A revoked API key returns `auth` on the first attempt and would return `auth` on the
   * sixth. Retrying it costs six hours of a trader staring at "syncing" before being told
   * something they could have been told immediately. The row is pushed straight to the
   * cap, because the cap is the only thing `claimJobs` can see — it reads columns, not
   * reasons.
   */
  test("a non-retryable failure dead-letters on the first attempt", async () => {
    const repo = inMemoryRepo();
    const clock = fakeClock();
    const id = seedJob(repo);

    await runJobs({
      repo: asRepo(repo),
      clock,
      runSync: () => Promise.reject(failure("auth", false, "The API key was rejected.")),
    });

    const row = jobRow(repo, id);
    expect(row[JOB_COLUMNS.attempts]).toBe(deadLetterAttempts(1, JOB_BACKOFF));
    expect(toPublicJob(row).willRetry).toBe(false);
    expect(row[JOB_COLUMNS.error]).toContain("The API key was rejected.");
  });

  test("a dead-lettered job is never claimed again and stops counting as runnable", async () => {
    const repo = inMemoryRepo();
    const clock = fakeClock();
    const seen: string[] = [];
    seedJob(repo, {
      [JOB_COLUMNS.attempts]: JOB_BACKOFF.maxAttempts,
      [JOB_COLUMNS.status]: "failed",
    });

    const tick = await runJobs({ repo: asRepo(repo), clock, runSync: recordingRun(seen) });

    expect(seen).toEqual([]);
    expect(tick.ran).toBe(0);
    expect(tick.remaining).toBe(0);
  });
});

describe("one broken connection is isolated from everyone else", () => {
  /**
   * The requirement, demonstrated rather than asserted in prose: "do not allow one broken
   * provider connection to affect other users or integrations".
   *
   * A tick is the single place in this system where different traders' work shares an
   * execution context, so it is the only place that requirement can be violated. One
   * unguarded `await` would let Alice's revoked key abort the tick, leaving Bob's job and
   * her own second connection leased but untouched — unrunnable for a full lease, every
   * tick, for as long as her key stays broken.
   */
  test("a poisoned job fails alone while the other jobs in the tick succeed", async () => {
    const repo = inMemoryRepo();
    const clock = fakeClock();

    const poisoned = seedJob(repo, {
      [JOB_COLUMNS.userId]: "alice",
      [JOB_COLUMNS.connectionId]: "conn-broken",
      [JOB_COLUMNS.accountId]: "acct-broken",
    });
    const otherUser = seedJob(repo, {
      [JOB_COLUMNS.userId]: "bob",
      [JOB_COLUMNS.connectionId]: "conn-bob",
      [JOB_COLUMNS.accountId]: "acct-bob",
    });
    const otherConnection = seedJob(repo, {
      [JOB_COLUMNS.userId]: "alice",
      [JOB_COLUMNS.connectionId]: "conn-healthy",
      [JOB_COLUMNS.accountId]: "acct-healthy",
    });

    const seen: string[] = [];
    const tick = await runJobs({
      repo: asRepo(repo),
      clock,
      runSync: (request) => {
        seen.push(request.connectionId);
        if (request.connectionId === "conn-broken") {
          return Promise.reject(failure("auth", false, "The API key was revoked."));
        }
        return Promise.resolve(report({ accountId: request.accountId }));
      },
    });

    // Every job was attempted: the poison did not abort the loop.
    expect(seen).toHaveLength(3);
    expect(tick.ran).toBe(2);
    expect(tick.failed).toBe(1);

    expect(jobRow(repo, poisoned)[JOB_COLUMNS.status]).toBe("failed");
    expect(jobRow(repo, otherUser)[JOB_COLUMNS.status]).toBe("succeeded");
    expect(jobRow(repo, otherConnection)[JOB_COLUMNS.status]).toBe("succeeded");

    // And nobody else's row carries the broken connection's error.
    expect(jobRow(repo, otherUser)[JOB_COLUMNS.error]).toBeNull();
    expect(jobRow(repo, otherConnection)[JOB_COLUMNS.error]).toBeNull();
  });

  test("the job that fails first does not stop the ones behind it", async () => {
    const repo = inMemoryRepo();
    const clock = fakeClock();
    const first = seedJob(repo, { [JOB_COLUMNS.connectionId]: "conn-broken" });
    const second = seedJob(repo, { [JOB_COLUMNS.connectionId]: "conn-ok" });

    const tick = await runJobs({
      repo: asRepo(repo),
      clock,
      runSync: (request) =>
        request.connectionId === "conn-broken"
          ? Promise.reject(failure("network", true))
          : Promise.resolve(report()),
    });

    expect(tick.ran).toBe(1);
    expect(jobRow(repo, first)[JOB_COLUMNS.status]).toBe("failed");
    expect(jobRow(repo, second)[JOB_COLUMNS.status]).toBe("succeeded");
  });
});

describe("the rest of the queue's contract", () => {
  /**
   * A thrown string must never reach the trader.
   *
   * `error` is rendered on the connection card, so whatever lands in it is shown. A
   * provider client that rejects with a raw response, or code that throws a template
   * string, would otherwise put an internal value on somebody's screen — and the string
   * most likely to be thrown by an HTTP layer is the one with the signed URL in it.
   */
  test("anything thrown that is not a failure becomes a generic non-retryable one", () => {
    const raw = toFailure("https://api.example.com/v3/account?signature=deadbeef");
    expect(raw.retryable).toBe(false);
    expect(raw.kind).toBe("unknown");
    expect(raw.message).not.toContain("signature");

    // The common path is a pass-through: `IntegrationError` already has this shape.
    const shaped = toFailure({
      kind: "rateLimit",
      retryable: true,
      message: "Slow down.",
      retryAfterMs: 5000,
    });
    expect(shaped).toEqual({
      kind: "rateLimit",
      retryable: true,
      message: "Slow down.",
      retryAfterMs: 5000,
    });
  });

  test("a job poisoned with a thrown string still dead-letters and does not leak it", async () => {
    const repo = inMemoryRepo();
    const clock = fakeClock();
    const id = seedJob(repo);

    const tick = await runJobs({
      repo: asRepo(repo),
      clock,
      runSync: () => Promise.reject("secret=abc123"),
    });

    const row = jobRow(repo, id);
    expect(tick.failed).toBe(1);
    expect(String(row[JOB_COLUMNS.error])).not.toContain("abc123");
    expect(toPublicJob(row).willRetry).toBe(false);
  });

  /**
   * A continuation is not a failure.
   *
   * A two-year backfill legitimately spans many ticks. If each tick kept the attempt
   * increment that `claimJobs` made, six ticks of perfectly healthy progress would
   * dead-letter the job — with every page it read already durably written, so the trader
   * would be told the sync failed while looking at most of their history.
   */
  test("an incomplete run is requeued and gives the attempt back", async () => {
    const repo = inMemoryRepo();
    const clock = fakeClock();
    const id = seedJob(repo, { [JOB_COLUMNS.attempts]: 2 });

    const tick = await runJobs({
      repo: asRepo(repo),
      clock,
      runSync: () =>
        Promise.resolve(report({ complete: false, rows: 500, phase: "Backfilling executions" })),
    });

    const row = jobRow(repo, id);
    expect(tick.ran).toBe(1);
    expect(row[JOB_COLUMNS.status]).toBe("queued");
    expect(row[JOB_COLUMNS.attempts]).toBe(2);
    expect(row[JOB_COLUMNS.finishedAt]).toBeNull();
    expect(row[JOB_COLUMNS.progressDone]).toBe(500);
    expect(row[JOB_COLUMNS.lockedUntil]).toBe(clock.iso());
  });

  test("enqueueSync generates the id itself and returns the frozen wire shape", async () => {
    const repo = inMemoryRepo();
    const clock = fakeClock();

    const result = await enqueueSync({
      repo: asRepo(repo),
      userId: "alice",
      connectionId: "conn-a",
      accountId: "acct-a",
      scope: ["executions", "balances"],
      clock,
    });

    expect(result).toEqual({ jobId: result.jobId, status: "queued", queued: true });
    expect(result.jobId).toMatch(/^[0-9a-f-]{36}$/);

    const row = jobRow(repo, result.jobId);
    // The id is ours, not Postgres's: the caller needs it in its response and cannot wait
    // to be told, and elsewhere in this system an id is bound into a credential's AAD
    // before the row exists.
    expect(row[JOB_COLUMNS.id]).toBe(result.jobId);
    expect(row[JOB_COLUMNS.mode]).toBe("incremental");
    expect(row[JOB_COLUMNS.attempts]).toBe(0);
    // Claimable immediately: `claimJobs` compares a timestamp, so a null would need a
    // special case in every implementation of the port.
    expect(row[JOB_COLUMNS.lockedUntil]).toBe(clock.iso());

    const [listed] = await listJobs({ repo: asRepo(repo), userId: "alice" });
    expect(listed?.status).toBe("queued");
    expect(listed?.willRetry).toBe(false);
    expect(listed?.progress).toEqual({ done: 0, total: null });
  });

  /**
   * The lease representation, which used to be a pinned divergence.
   *
   * `sync/jobs.ts` writes `locked_until` as an ISO instant, which is what a `timestamptz`
   * column takes and what `repo/db.ts` sends. The in-memory double once wrote and read
   * epoch milliseconds and treated any non-number as zero, so a backoff lease written by
   * this file read as "claimable now" and the retry delay was not enforced in tests at
   * all — a silent pass. The double now stores the wire representation and throws on a
   * number rather than defaulting to zero, so the two sides agree.
   *
   * That makes the delay observable rather than merely written, which is what this test
   * now checks: the same tick declines to claim, and a tick past the lease claims.
   */
  test("the lease is written as an ISO instant and is honoured until it expires", async () => {
    const repo = inMemoryRepo();
    const clock = fakeClock();
    const id = seedJob(repo);
    const at = clock.now();
    const seen: string[] = [];

    await runJobs({
      repo: asRepo(repo),
      clock,
      runSync: () => Promise.reject(failure("network", true)),
      random: () => 0,
    });

    const lease = jobRow(repo, id)[JOB_COLUMNS.lockedUntil];
    expect(typeof lease).toBe("string");
    const expiry = new Date(String(lease)).getTime();
    expect(expiry).toBeGreaterThan(at);

    // Still inside the lease: the failed row is retryable but not yet due.
    const early = await runJobs({ repo: asRepo(repo), clock, runSync: recordingRun(seen) });
    expect(early.ran).toBe(0);
    expect(seen).toEqual([]);

    await clock.advance(expiry - clock.now() + 1);

    const due = await runJobs({ repo: asRepo(repo), clock, runSync: recordingRun(seen) });
    expect(due.ran).toBe(1);
    expect(seen).toEqual([id]);
  });
});
