/**
 * An in-memory stand-in for the persistence port, and the reason it is worth
 * having one rather than testing against a real Postgres.
 *
 * The sync engine's interesting behaviour is almost all about *repetition*:
 * re-reading an overlapping window must upsert rather than duplicate, a resumed
 * backfill must pick up from the stored cursor, two concurrent worker ticks must
 * not both claim the same job. Those are assertions about rows, not about SQL, and
 * a real database makes them slow, order-dependent and impossible to run in CI
 * without credentials. What a real database *would* additionally prove is that the
 * RLS policies are right — and that is not provable in TypeScript at all, which is
 * why it lives in `tests/sql/rls.sql` and is run by hand against a live project.
 *
 * THE TENANCY RULE, ENFORCED BY THE DOUBLE
 * Every read and write through `scoped(userId)` is filtered by that user, and
 * every read and write attempted without one throws. This is deliberate and it is
 * the most valuable line in the file. Inside the Edge Function the service-role
 * key bypasses RLS completely, so `.eq("user_id", userId)` is the only thing
 * separating one trader's history from another's — and a missing one is invisible
 * in every functional test, because a test with a single user passes either way.
 * Here, forgetting it fails immediately with the table and operation named.
 *
 * The worker tick is the one legitimate exception: a cron invocation of `run-jobs`
 * processes the queue across all users and cannot scope itself to one. That path
 * uses `service()`, which is spelled out at the call site, counted, and assertable
 * — so a request-path handler that quietly reaches for it can be caught by
 * `expect(repo.serviceCalls).toBe(0)`.
 *
 * WHY EVERY PORT METHOD IS ASYNC EVEN THOUGH A MAP LOOKUP IS NOT
 * Because `repo/db.ts` has to be able to implement the same interface, and it is
 * built on supabase-js, which returns a promise from every call. A synchronous port
 * is one no real adapter can satisfy — the seam would exist for the tests and for
 * nothing else, which is the precise failure mode where the suite is green and the
 * deployed code cannot be written against it. The double pays the cost of an
 * `async` that never yields so that the interface it is standing in for is real.
 *
 * The arrangement helpers on `InMemoryRepo` itself — `seed`, `rows`, `count`,
 * `reset`, `nextId` — stay synchronous, and that is not an inconsistency. They are
 * not part of the port; `repo/db.ts` never implements them. Making a test `await`
 * its own scaffolding buys no fidelity and costs a keyword on every line of setup.
 */

// The dead-letter threshold is imported rather than restated. If the double and the
// engine disagreed about how many attempts a job gets, the tests would prove the
// retry ladder works at a depth production does not use — and the direction that
// breaks is the one where the double is more generous, so every test passes and
// production dead-letters a job that had attempts left.
import type { DisconnectState } from "../../supabase/functions/integrations/repo/port.ts";
import { JOB_BACKOFF } from "../../supabase/functions/integrations/sync/backoff.ts";

// Table names and conflict keys come from the engine's own constants, not from string
// literals retyped here. Two reasons. A rename in `repo/tables.ts` then cannot leave the
// double asserting against a table the engine no longer writes — the failure would be a
// green suite and an empty production table. And `CONFLICT_KEYS` is declared `as const`,
// so passing it straight through is the thing that proves `upsert`'s `readonly string[]`
// signature is the one the real call sites actually need.
import {
  CONFLICT_KEYS,
  JOB_COLUMNS,
  TABLES,
} from "../../supabase/functions/integrations/repo/tables.ts";

export type Row = Record<string, unknown>;

/** A column equality filter. Every value must match for the row to be selected. */
export type Where = Record<string, unknown>;

export interface UpsertResult {
  inserted: number;
  updated: number;
}

/* ------------------------------------------------------------------ */
/* The store                                                           */
/* ------------------------------------------------------------------ */

export class InMemoryRepo {
  #tables = new Map<string, Row[]>();
  #sequence = 0;

  /**
   * How many times the tenancy check was bypassed through `service()`. A
   * request-path test should assert this is zero.
   */
  serviceCalls = 0;

  /** Every operation performed, for diagnosing a test that wrote the wrong thing. */
  readonly operations: string[] = [];

  /** Rows in a table, as stored. Copies, so a test cannot mutate the store. */
  rows(table: string): Row[] {
    return (this.#tables.get(table) ?? []).map((row) => ({ ...row }));
  }

  /**
   * How many rows a table holds, optionally narrowed by a filter.
   *
   * TEST-ONLY, AND UNSCOPED. This one sees every tenant's rows, which is what an
   * assertion needs — "Bob's write landed and Alice's did not" cannot be checked
   * from inside Alice's scope. It is deliberately not the port's `count`; that one
   * is on the handles and is filtered by tenant like everything else there. Do not
   * reach for this from code under test.
   */
  count(table: string, where: Where = {}): number {
    return this.#raw(table).filter((row) => matchesWhere(row, where)).length;
  }

  /**
   * Put rows in directly, bypassing every check, to arrange a test's starting
   * state. Named `seed` rather than `insert` so that it reads as arrangement
   * rather than as the behaviour under test.
   */
  seed(table: string, rows: Row[]): void {
    const target = this.#raw(table);
    for (const row of rows) target.push({ ...row });
  }

  /** A handle that filters and stamps every operation with this user. */
  scoped(userId: string): ScopedRepo {
    if (!userId) {
      throw new Error(
        "scoped() was called with an empty user id. The user id comes from the verified " +
          "JWT; an empty one means the handler read it from the request body or forgot to " +
          "check the token at all.",
      );
    }
    return new ScopedRepo(this, userId);
  }

  /**
   * A handle with no tenancy filter, for the cross-user worker tick only.
   *
   * `reason` is required so the escape hatch cannot be used without saying why in
   * code that a reviewer reads.
   */
  service(reason: string): ServiceRepo {
    if (!reason) throw new Error("service() requires a reason naming the cross-user operation.");
    this.serviceCalls += 1;
    this.operations.push(`service(${reason})`);
    return new ServiceRepo(this);
  }

  /** Next id in a deterministic sequence, so assertions can name a row. */
  nextId(prefix = "id"): string {
    this.#sequence += 1;
    return `${prefix}-${String(this.#sequence).padStart(4, "0")}`;
  }

  reset(): void {
    this.#tables.clear();
    this.#sequence = 0;
    this.serviceCalls = 0;
    this.operations.length = 0;
  }

  /* -- internals used by the handles ------------------------------- */

  /** @internal */
  #raw(table: string): Row[] {
    let rows = this.#tables.get(table);
    if (!rows) {
      rows = [];
      this.#tables.set(table, rows);
    }
    return rows;
  }

  /** @internal */
  table(table: string): Row[] {
    return this.#raw(table);
  }

  /** @internal */
  note(operation: string): void {
    this.operations.push(operation);
  }
}

/* ------------------------------------------------------------------ */
/* Operations, shared by both handles                                  */
/* ------------------------------------------------------------------ */

/**
 * The operations the sync engine's persistence port is expected to offer.
 *
 * Provisional: agent 5 owns the real port and may name these differently. When it
 * lands, this class is the single place that changes — the tests above it are
 * written against these names, so a rename is one file of churn rather than one
 * per test.
 */
abstract class RepoHandle {
  protected readonly repo: InMemoryRepo;
  /** Null on the service handle, which deliberately has no tenant. */
  protected readonly userId: string | null;

  constructor(repo: InMemoryRepo, userId: string | null) {
    this.repo = repo;
    this.userId = userId;
  }

  /** The tenancy filter merged into every `where`. Empty on the service handle. */
  protected scope(): Where {
    return this.userId === null ? {} : { user_id: this.userId };
  }

  /**
   * A caller's `where` or row with the tenancy scope applied, scope winning.
   *
   * WHY THE SPREAD ORDER IS THIS WAY ROUND
   * This used to be `{ ...this.scope(), ...where }`, which put the caller last and so let
   * a caller-supplied `user_id` *override* the tenancy filter. On a scoped handle that is
   * the whole breach in one line: `repo.scoped(alice).select("provider_orders", { user_id:
   * bob })` returned Bob's rows, and the handle whose entire job is to make that
   * impossible was the thing that permitted it. The same order appeared on `insert` and
   * `upsert`, where it meant a row body could claim another trader's `user_id` and be
   * stored under it — an untrusted request body reaching straight through the seam.
   *
   * WHY A CONFLICT THROWS RATHER THAN SILENTLY SCOPING
   * Under RLS the same query returns zero rows: the row must satisfy both the filter and
   * the policy, and no row satisfies both. Silently substituting the scope would instead
   * return the caller's *own* rows, which is safe but is a different answer from
   * production, and returning zero rows quietly would leave a handler that is asking the
   * wrong question looking like a handler with no data. A scoped handle asked about
   * another user is never right — it is either dead weight or an attack — so the double
   * says so at the moment it happens.
   */
  protected withScope(fields: Where, what: "filter" | "row"): Where {
    const scope = this.scope();
    const mine = scope["user_id"];
    const claimed = fields["user_id"];
    if (mine !== undefined && claimed !== undefined && claimed !== mine) {
      throw new Error(
        `A scoped repo handle for user ${JSON.stringify(mine)} was given a ${what} naming ` +
          `user ${JSON.stringify(claimed)}. Against a real database with RLS this ${what} ` +
          `matches nothing, and under the service role it would match another tenant's ` +
          `rows — so this is either a filter the handler should not be building or a ` +
          `user id read from the request body instead of the verified JWT.`,
      );
    }
    return { ...fields, ...scope };
  }

  async select(table: string, where: Where = {}): Promise<Row[]> {
    this.repo.note(`select ${table}`);
    const filter = this.withScope(where, "filter");
    return this.repo
      .table(table)
      .filter((row) => matchesWhere(row, filter))
      .map((row) => ({ ...row }));
  }

  /** The single row matching, or undefined. Throws if the filter matched several. */
  async selectOne(table: string, where: Where = {}): Promise<Row | undefined> {
    const found = await this.select(table, where);
    if (found.length > 1) {
      throw new Error(
        `selectOne on ${table} matched ${found.length} rows for ${JSON.stringify(where)}. ` +
          `Either the filter is too loose or a uniqueness constraint is missing from the migration.`,
      );
    }
    return found[0];
  }

  /**
   * How many rows match, within this handle's tenant.
   *
   * On the handle rather than only on the store because the reconciler needs it, and
   * it needs it *scoped*: "how many of this trader's jobs are still queued" is a
   * number that must not be answerable across tenants. Reusing the store's unscoped
   * `count` there would have leaked another user's queue depth into a response.
   *
   * A count and not a `select().length`, because the real one is
   * `select("*", { count: "exact", head: true })` — it never ships the rows, which
   * matters on `provider_executions` where each row carries the provider's whole
   * untouched payload in `raw`.
   */
  async count(table: string, where: Where = {}): Promise<number> {
    this.repo.note(`count ${table}`);
    const filter = this.withScope(where, "filter");
    return this.repo.table(table).filter((row) => matchesWhere(row, filter)).length;
  }

  async insert(table: string, row: Row): Promise<Row> {
    this.repo.note(`insert ${table}`);
    const stored: Row = { id: this.repo.nextId(table), ...this.withScope(row, "row") };
    this.repo.table(table).push(stored);
    return { ...stored };
  }

  /**
   * Insert or update on a conflict key, which is how every synced table is
   * written: the overlap window re-reads days already pulled, so a conflict is the
   * normal case rather than an error.
   *
   * `conflict` is `readonly string[]` rather than `string[]` because every key in
   * `repo/tables.ts` is declared inside an `as const` object, which makes them
   * `readonly ["user_id", ...]` — not assignable to a mutable `string[]`. The
   * alternative was a spread or a cast at every call site, which is noise that also
   * quietly permits a callee to mutate the shared constant.
   */
  async upsert(table: string, rows: Row[], conflict: readonly string[]): Promise<UpsertResult> {
    this.repo.note(`upsert ${table} (${rows.length})`);
    if (!conflict.length) {
      throw new Error(
        `upsert on ${table} was given no conflict key. Without one a re-sync duplicates ` +
          `every row it re-reads instead of updating it.`,
      );
    }
    const target = this.repo.table(table);
    const result: UpsertResult = { inserted: 0, updated: 0 };

    for (const row of rows) {
      const stamped: Row = this.withScope(row, "row");
      for (const key of conflict) {
        if (stamped[key] === undefined) {
          throw new Error(
            `upsert on ${table} is missing conflict column "${key}" on a row. ` +
              `Postgres would treat the null as distinct from every other null and insert a duplicate.`,
          );
        }
      }
      const existing = target.find((candidate) =>
        conflict.every((key) => candidate[key] === stamped[key]),
      );
      if (existing) {
        Object.assign(existing, stamped);
        result.updated += 1;
      } else {
        target.push({ id: this.repo.nextId(table), ...stamped });
        result.inserted += 1;
      }
    }
    return result;
  }

  async update(table: string, where: Where, patch: Row): Promise<number> {
    this.repo.note(`update ${table}`);
    const filter = this.withScope(where, "filter");
    // The patch goes through the same check, because `Object.assign` below would otherwise
    // apply a `user_id` in the patch and hand the row to another trader. Reassigning
    // ownership is a breach that leaves no trace in the filter.
    const applied = this.withScope(patch, "row");
    const affected = this.repo.table(table).filter((row) => matchesWhere(row, filter));
    for (const row of affected) Object.assign(row, applied);
    return affected.length;
  }

  async delete(table: string, where: Where): Promise<number> {
    this.repo.note(`delete ${table}`);
    const filter = this.withScope(where, "filter");
    const target = this.repo.table(table);
    const keep = target.filter((row) => !matchesWhere(row, filter));
    const removed = target.length - keep.length;
    target.length = 0;
    target.push(...keep);
    return removed;
  }
}

/**
 * The request-path handle. Every operation is filtered by the user id taken from
 * the verified JWT.
 */
export class ScopedRepo extends RepoHandle {
  constructor(repo: InMemoryRepo, userId: string) {
    super(repo, userId);
  }

  /** The user this handle is bound to, for a test's own assertions. */
  get owner(): string {
    return this.userId as string;
  }

  /** The sync cursor for one account and capability, or undefined if never set. */
  async cursor(accountId: string, capability: string): Promise<string | undefined> {
    const row = await this.selectOne(TABLES.cursors, {
      account_id: accountId,
      capability,
    });
    const value = row?.["cursor"];
    return typeof value === "string" ? value : undefined;
  }

  async setCursor(accountId: string, capability: string, cursor: string): Promise<void> {
    await this.upsert(
      TABLES.cursors,
      [{ account_id: accountId, capability, cursor }],
      CONFLICT_KEYS.cursors,
    );
  }

  /**
   * Forget where a capability's last durable write reached, so the next sync starts
   * from the beginning of the account's history again.
   *
   * Two callers, and they are the reason this cannot be left to `setCursor("")`.
   * `disconnect` with purge deletes the trades; a cursor left behind would tell the
   * next backfill that everything up to that point was already written, and the
   * trader would reconnect to a permanently empty history. A forced re-backfill wants
   * the same thing on purpose, after a mapping bug is fixed and rows have to be
   * re-derived from the provider.
   *
   * Deleting the row rather than blanking the column because `cursor` is the column
   * the engine tests for presence. A row holding `''` is a cursor that exists and
   * says "start of time", which happens to work today and stops working the moment a
   * provider's cursor is an opaque token where `''` is not a valid position.
   *
   * Returns how many rows went, so a purge can assert it cleared what it meant to.
   */
  async clearCursor(accountId: string, capability: string): Promise<number> {
    return this.delete(TABLES.cursors, { account_id: accountId, capability });
  }

  /** What migration 0031's function does to the stored rows. The write fence is not modelled:
   *  tests/db/connection-disconnect.local.test.ts proves that against the real database. */
  async disconnectConnection(connectionId: string): Promise<DisconnectState | undefined> {
    const row = this.owned(TABLES.connections, { id: connectionId })[0];
    if (row === undefined) return undefined;
    const changed = row["status"] !== "disconnected";
    const now = new Date().toISOString();
    if (changed)
      Object.assign(row, { status: "disconnected", last_error: "", disconnected_at: now });
    await this.delete(TABLES.credentials, { connection_id: connectionId });
    const devices = this.owned("connector_devices", { connection_id: connectionId });
    for (const device of devices) device["revoked_at"] ??= now;
    for (const code of this.owned("connector_pairings", {
      connection_id: connectionId,
      claimed_at: null,
    })) {
      code["expires_at"] = now;
    }
    for (const job of this.owned(TABLES.jobs, { connection_id: connectionId })) {
      if (["queued", "running", "failed"].includes(String(job["status"]))) {
        Object.assign(job, { status: "cancelled", locked_until: null, finished_at: now });
      }
    }
    return {
      changed,
      providerId: String(row["provider_id"]),
      disconnectedAt: String(row["disconnected_at"] ?? now),
      devices: {
        total: devices.length,
        confirmed: devices.filter((d) => (d["refused_at"] ?? d["unpaired_at"] ?? null) !== null)
          .length,
      },
      remaining: 0,
    };
  }

  async purgeConnection(connectionId: string): Promise<boolean> {
    return (
      (await this.delete(TABLES.connections, { id: connectionId, status: "disconnected" })) > 0
    );
  }

  private owned(table: string, where: Where): Row[] {
    return this.repo
      .table(table)
      .filter((row) => matchesWhere(row, this.withScope(where, "filter")));
  }
}

/**
 * The cross-user handle, for the worker tick alone.
 */
export class ServiceRepo extends RepoHandle {
  constructor(repo: InMemoryRepo) {
    super(repo, null);
  }

  /**
   * Claim up to `max` runnable jobs by taking a lease on them.
   *
   * A lease rather than a plain read because `run-jobs` is callable by a cron
   * schedule and by the UI at the same time. Two ticks that both selected
   * `status = 'queued'` and then both updated it would each run the whole backfill,
   * doubling every provider request and racing each other's cursor writes. Taking
   * the row by setting `locked_until` in the same pass is what makes the endpoint
   * safe to call concurrently, which the wire contract requires of it.
   *
   * A lease that has expired is reclaimable: a worker killed by the function's
   * wall-clock limit leaves a row locked forever otherwise.
   */
  async claimJobs(input: {
    max: number;
    now: number;
    leaseMs: number;
    maxAttempts?: number;
    userId?: string;
  }): Promise<Row[]> {
    const maxAttempts = input.maxAttempts ?? JOB_BACKOFF.maxAttempts;
    const claimable = this.repo
      .table(TABLES.jobs)
      .filter((job) => isRunnable(job, input.now, maxAttempts) && belongsTo(job, input.userId));

    const taken = claimable.slice(0, input.max);
    for (const job of taken) {
      job["status"] = "running";
      // ISO, matching what `sync/jobs.ts` writes and what a `timestamptz` column
      // accepts. See `leaseExpiryMs` for what storing epoch milliseconds here cost.
      job["locked_until"] = new Date(input.now + input.leaseMs).toISOString();
      job["attempts"] = (typeof job["attempts"] === "number" ? job["attempts"] : 0) + 1;
      job["started_at"] = new Date(input.now).toISOString();
    }
    this.repo.note(`claimJobs (${taken.length})`);
    return taken.map((job) => ({ ...job }));
  }

  /**
   * How many jobs `claimJobs` would take right now, without taking any.
   *
   * Shares `isRunnable` and `belongsTo` with `claimJobs` rather than restating either,
   * which is the only version worth having: a queue-depth number that disagrees with what
   * the worker actually picks up is worse than no number, because it is the number an
   * operator uses to decide whether the queue is stuck. That now includes the tenancy
   * filter — a browser-triggered tick that reported the whole deployment's queue depth
   * would leak how busy other traders are, in a field rendered straight to the caller.
   */
  async countRunnable(input: {
    now: number;
    maxAttempts?: number;
    userId?: string;
  }): Promise<number> {
    const maxAttempts = input.maxAttempts ?? JOB_BACKOFF.maxAttempts;
    this.repo.note("countRunnable");
    return this.repo
      .table(TABLES.jobs)
      .filter((job) => isRunnable(job, input.now, maxAttempts) && belongsTo(job, input.userId))
      .length;
  }
}

/* ------------------------------------------------------------------ */
/* Helpers                                                             */
/* ------------------------------------------------------------------ */

function matchesWhere(row: Row, where: Where): boolean {
  return Object.entries(where).every(([column, value]) => row[column] === value);
}

/**
 * When a job's lease expires, as epoch milliseconds.
 *
 * WHY THIS PARSES INSTEAD OF READING A NUMBER
 * `provider_sync_jobs.locked_until` is a Postgres `timestamptz`, so `sync/jobs.ts`
 * writes an ISO instant and `repo/db.ts` sends that over the wire. An earlier version
 * of this double stored epoch milliseconds and gated on `typeof === "number"`, which
 * meant every ISO value the engine actually writes fell through to `0` — read as "the
 * lease expired at the epoch", i.e. claimable now. The backoff ladder was therefore
 * not enforced in tests at all: a job whose retry was pushed twenty minutes out came
 * straight back on the next tick and every lease-expiry assertion passed for the wrong
 * reason. A double that models a representation production does not use is at its most
 * dangerous when it is green about the property under test, and lease expiry is the
 * only property in that file worth testing.
 *
 * Parsed rather than compared as a string. Lexicographic comparison of ISO instants
 * happens to work for same-precision UTC strings and stops working the moment one
 * carries an offset or fractional seconds — which is exactly the kind of correctness
 * that holds until a provider's timestamp format changes.
 */
function leaseExpiryMs(job: Row): number {
  const value = job["locked_until"];
  // Null or absent is a job that was never leased. Claimable, and not an error.
  if (value === null || value === undefined || value === "") return 0;

  if (typeof value === "string") {
    const parsed = Date.parse(value);
    if (Number.isNaN(parsed)) {
      // Loud, not `0`. Defaulting an uninterpretable lease to "expired" is what made
      // the representation mismatch above a silent pass instead of a failure, so the
      // double now refuses to guess and names the value it could not read.
      throw new Error(
        `provider_sync_jobs.locked_until holds ${JSON.stringify(value)}, which is not an ` +
          `ISO instant. The column is a timestamptz and sync/jobs.ts writes ` +
          `new Date(...).toISOString(); a value this double cannot parse means the writer ` +
          `and the schema disagree, and treating it as "expired" would hide that.`,
      );
    }
    return parsed;
  }

  throw new Error(
    `provider_sync_jobs.locked_until holds a ${typeof value}, but the column is a ` +
      `timestamptz and must be written as an ISO string. Epoch milliseconds are rejected ` +
      `or silently coerced by Postgres, so a number here is a bug that only shows up ` +
      `against a real database.`,
  );
}

/**
 * Whether the worker should pick this job up now. The single definition of runnable,
 * shared by `claimJobs` and `countRunnable`.
 *
 * WHY `failed` IS IN HERE, WHICH IS THE WHOLE POINT OF THIS FUNCTION
 * A retryable failure and a dead letter are the same status distinguished only by the
 * other columns. `sync/backoff.ts` writes a retryable failure as `status: 'failed'`
 * with `locked_until` pushed out by the backoff ladder and `attempts` incremented, and
 * a dead letter as `status: 'failed'` with `attempts` at or above `maxAttempts` — a
 * permanent failure such as `auth` is dead-lettered immediately by landing `attempts`
 * on the cap rather than by a separate status.
 *
 * So a predicate that only looked at `queued` and `running` would never pick a failed
 * job up again, and every single failure — a rate limit, a 502, a socket reset — would
 * become permanent. The retry ladder in `backoff.ts` would compute delays that nothing
 * ever waited for. That bug is invisible in a test whose provider always answers.
 *
 * The three clauses, and why each one is a lease check:
 *  - `queued`: a fresh job, or one whose scheduled start is in the future.
 *  - `running`: the lease expired, so the previous worker died mid-job — most often
 *    killed by the function's wall-clock limit. Without this the row is locked forever.
 *  - `failed` with attempts left: the backoff wait is over. `attempts >= maxAttempts`
 *    fails the second half and the row stays put, which is what a dead letter is.
 *
 * `succeeded` and `dead` are claimed by no clause, so both are terminal here. That
 * holds whichever way the `'dead'` status question is resolved: if the engine keeps
 * writing dead letters as `failed` at the cap, the third clause excludes them; if it
 * ever starts writing `'dead'`, that status is not claimed either.
 */
/**
 * Whether a job is in scope for a claim, which is a separate question from whether it is due.
 *
 * A second predicate rather than an extra clause inside `isRunnable`, mirroring the SQL:
 * `provider_claim_sync_jobs` gained `p_user_id` as its own `and` condition and left the
 * runnability test alone. Keeping them apart here means a change to the backoff rules cannot
 * quietly widen who a tick serves, and a change to tenancy cannot quietly change what counts
 * as due.
 *
 * `undefined` means every trader, and that is the unattended scheduler's scope — it serves
 * the whole deployment and has no user to be. It is spelled as an absent argument rather than
 * a magic value so that the privileged case is the one that has to be asked for explicitly.
 *
 * WHY THIS DOUBLE HAS TO IMPLEMENT IT AT ALL
 * A double that ignored `userId` would let `tests/sync/run-jobs-authorization.test.ts` pass
 * while the production path leaked, because those tests assert on what the double was asked
 * to claim. The port grew a tenancy switch; a double that does not model it turns the whole
 * file into a test of nothing.
 */
function belongsTo(job: Row, userId: string | undefined): boolean {
  if (userId === undefined) return true;
  return job[JOB_COLUMNS.userId] === userId;
}

function isRunnable(job: Row, now: number, maxAttempts: number): boolean {
  if (leaseExpiryMs(job) > now) return false;

  const status = job["status"];
  if (status === "queued" || status === "running") return true;
  if (status !== "failed") return false;

  // A missing `attempts` counts as zero rather than as exhausted. The generous
  // direction on purpose: a row the engine wrote without the column is a bug to find
  // by watching it retry, not one to hide by silently dead-lettering it.
  const attempts = typeof job["attempts"] === "number" ? job["attempts"] : 0;
  return attempts < maxAttempts;
}

export const inMemoryRepo = (): InMemoryRepo => new InMemoryRepo();

/**
 * Two users and a connection each, which is the arrangement almost every
 * authorisation test needs: prove that asking as one of them cannot see the
 * other's rows.
 */
export function seedTwoTenants(repo: InMemoryRepo): {
  alice: string;
  bob: string;
  aliceConnection: string;
  bobConnection: string;
} {
  const alice = "11111111-1111-4111-8111-111111111111";
  const bob = "22222222-2222-4222-8222-222222222222";
  const aliceConnection = "aaaaaaaa-0000-4000-8000-000000000001";
  const bobConnection = "bbbbbbbb-0000-4000-8000-000000000002";

  repo.seed("provider_connections", [
    { id: aliceConnection, user_id: alice, provider_id: "binance", status: "connected" },
    { id: bobConnection, user_id: bob, provider_id: "binance", status: "connected" },
  ]);

  return { alice, bob, aliceConnection, bobConnection };
}
