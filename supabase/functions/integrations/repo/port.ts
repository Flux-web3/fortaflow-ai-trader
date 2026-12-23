/**
 * The persistence port: everything the sync engine may ask of a database, and
 * nothing about how one works.
 *
 * WHY A PORT AT ALL
 * Hard rule 1 of the team brief: nothing in `sync/**` may import supabase-js or
 * touch `Deno`, because `bun test` can resolve neither. That rule is what makes the
 * engine testable, and this interface is the seam it turns on. `repo/db.ts`
 * implements it over supabase-js for production; `tests/support/repo.ts` implements
 * it in memory for the tests. Neither knows about the other.
 *
 * The second reason is more valuable than the first. The engine's interesting
 * behaviour is almost entirely about repetition and concurrency — an overlapping
 * window that must upsert rather than duplicate, a resumed backfill that must
 * continue from a stored cursor, two worker ticks that must not both claim one job.
 * Asserting on those against a real Postgres means credentials in CI, ordering
 * flakes and slow tests; asserting on them against a Map is exact and immediate.
 *
 * WHY EVERY METHOD IS ASYNCHRONOUS EVEN THOUGH THE IN-MEMORY DOUBLE NEEDS NO WAIT
 * A port that cannot be implemented over a network is not a port. supabase-js
 * returns promises, so if these signatures were synchronous the production
 * implementation could not satisfy them and the seam would exist only for the
 * tests — the exact failure mode where a suite passes and the deployed code cannot
 * be written. The double pays a trivial cost for this: an `async` keyword and an
 * `await` at each call site.
 *
 * WHY TENANCY IS IN THE TYPE SYSTEM AND NOT IN A CONVENTION
 * There is no way to read or write anything through this port without first choosing
 * between `scoped(userId)` and `service(reason)`. The service-role key the Edge
 * Function holds bypasses RLS completely, so `.eq("user_id", userId)` is the only
 * thing separating one trader's history from another's, and a missing one is
 * invisible in every functional test because a test with a single user passes either
 * way. Making the choice explicit and unavoidable means the dangerous option has to
 * be typed out, with a reason, in code a reviewer reads.
 */

import type { Capability } from "../core/capabilities.ts";

/** A database row as this layer handles it: column names to values, untyped. */
export type Row = Record<string, unknown>;

/** A column equality filter. Every entry must match for a row to be selected. */
export type Where = Record<string, unknown>;

/** What an upsert did, split so a test can tell an insert from an overwrite. */
export interface UpsertResult {
  inserted: number;
  updated: number;
}

/** What `disconnect_provider_connection` (migration 0031) read back after disconnecting. */
export interface DisconnectState {
  /** False when the connection was already disconnected. */
  changed: boolean;
  providerId: string;
  disconnectedAt: string | null;
  /** Computers ever paired, and how many are known to have been told to stop or unpaired. */
  devices: { total: number; confirmed: number };
  /** Credentials, live devices, unused codes and open jobs still stored. Zero, or it failed. */
  remaining: number;
}

/**
 * The operations available on either handle.
 *
 * Deliberately small and deliberately not a query builder. Every question the engine
 * asks is "the rows in this table matching these column equalities", and offering
 * ranges, joins or ordering here would mean the in-memory double had to implement a
 * query planner to stay faithful. Where a genuine range is needed — the reconciler
 * counting executions inside a window — it is expressed as a named method below,
 * implemented once per side, rather than as a general predicate language.
 */
export interface RepoHandle {
  select(table: string, where?: Where): Promise<Row[]>;

  /**
   * The single row matching, or undefined.
   *
   * Throws when the filter matched several, rather than quietly taking the first.
   * Two rows where one was expected means either the filter is too loose or a unique
   * index is missing from the migration, and both are worth failing loudly over: the
   * quiet version picks an arbitrary row and produces a result that is wrong in a way
   * nobody can reproduce.
   */
  selectOne(table: string, where?: Where): Promise<Row | undefined>;

  /** How many rows match. Counted server-side; the rows themselves are not fetched. */
  count(table: string, where?: Where): Promise<number>;

  insert(table: string, row: Row): Promise<Row>;

  /**
   * Insert or overwrite on a conflict key. The only way synced data is ever written.
   *
   * An empty `conflict` is refused rather than defaulted, because an upsert without a
   * conflict key is an insert, and an insert on a re-read window duplicates every row
   * it re-reads. A row missing one of the conflict columns is refused for the subtler
   * version of the same reason: Postgres treats a null as distinct from every other
   * null, so the row would insert rather than conflict and the duplicate would appear
   * only for the rows where that column happened to be absent.
   */
  upsert(table: string, rows: Row[], conflict: readonly string[]): Promise<UpsertResult>;

  update(table: string, where: Where, patch: Row): Promise<number>;

  delete(table: string, where: Where): Promise<number>;
}

/**
 * The request-path handle. Every read and write is filtered by the user id taken
 * from the verified JWT, and every write is stamped with it.
 */
export interface ScopedRepo extends RepoHandle {
  /** The user this handle is bound to. */
  readonly owner: string;

  /**
   * Where the last durable write for this account and capability reached, or
   * undefined if none has ever completed.
   *
   * A cursor is an opaque string owned by the adapter that produced it. Nothing
   * outside the adapter may parse one: a Binance `fromId`, a Bybit `nextPageCursor`
   * and an ISO instant are all valid values here and the engine treats all three the
   * same way, which is what lets one paging loop serve every provider.
   */
  cursor(accountId: string, capability: Capability): Promise<string | undefined>;

  /**
   * Record where a capability has reached.
   *
   * Called only *after* the page it describes has been durably written. The order is
   * the whole point: a cursor stored before its rows means a crash between the two
   * loses those rows permanently and silently, because the next sync starts after
   * them and no later run will ever look there again. Storing it afterwards means a
   * crash costs one page re-read, which the conflict key makes free.
   */
  setCursor(accountId: string, capability: Capability, cursor: string): Promise<void>;

  /** Forget a cursor, so the next sync for it backfills from the horizon again. */
  clearCursor(accountId: string, capability: Capability): Promise<void>;

  /**
   * Disconnect one of this trader's connections, in one transaction, and report what is
   * stored afterwards. Repeatable. Undefined when the id is not this trader's or does not
   * exist: the two are the same answer.
   */
  disconnectConnection(connectionId: string): Promise<DisconnectState | undefined>;

  /** Delete an already disconnected connection and everything synced through it. */
  purgeConnection(connectionId: string): Promise<boolean>;
}

/**
 * The cross-user handle, for the worker tick and for nothing else.
 *
 * A cron invocation of `run-jobs` processes the queue for every trader and cannot
 * scope itself to one of them. That is the single legitimate exception to the
 * tenancy rule, and it is confined to this interface so that its use is greppable.
 * Every job row still carries a `user_id`, and the worker re-enters `scoped()` with
 * the id off the row before it touches any of that trader's data — so the unscoped
 * reach ends at the queue.
 */
export interface ServiceRepo extends RepoHandle {
  /**
   * Claim up to `max` runnable jobs by taking a lease on them, and return the ones
   * actually taken.
   *
   * A lease rather than a read-then-update because `run-jobs` is called by a cron
   * schedule and by the browser at the same time — the wire contract requires it to
   * be safe to call concurrently. Two ticks that both selected `status = 'queued'`
   * and then both marked it running would each run the whole backfill, doubling every
   * provider request and racing each other's cursor writes.
   *
   * An expired lease is reclaimable, and that is not an edge case: an Edge Function
   * killed by its wall-clock limit never gets to write a status, so without
   * reclamation a job caught by the timeout stays `running` forever and the trader's
   * connection never finishes. The lease is what makes the timeout survivable.
   *
   * A job in `failed` is reclaimable too, while it still has attempts left, because
   * that is how the job-level backoff in `sync/backoff.ts` is expressed: a failed
   * attempt writes the reason, increments `attempts` and pushes `locked_until` out by
   * the backoff delay. `maxAttempts` is passed in rather than known here so that the
   * dead-letter threshold stays a policy decision in one place — a job that has
   * exhausted its attempts must not be picked up again, or the dead-letter state
   * means nothing.
   */
  claimJobs(input: {
    max: number;
    /** Epoch milliseconds, from the injected clock. Never `Date.now()` at a call site. */
    now: number;
    /** How long the claim holds. Comfortably longer than one tick's work. */
    leaseMs: number;
    /** Jobs at or above this many attempts are dead-lettered and never reclaimed. */
    maxAttempts?: number;
    /**
     * Claim only this trader's jobs. Absent means every trader's.
     *
     * THIS IS THE TENANCY SWITCH ON THE ONE UNSCOPED READ IN THE PORT.
     * The cross-user claim is legitimate for exactly one caller — the unattended
     * scheduler, which serves the whole deployment and has no user to be. It was
     * previously the *only* behaviour, so a signed-in trader whose browser polled
     * `run-jobs` drained everybody's queue and spent everybody's provider budget. The
     * browser now passes its own id here and the scheduler leaves it off, so the
     * privilege stops depending on who happened to open a tab.
     */
    userId?: string;
  }): Promise<Row[]>;

  /**
   * How many jobs are still runnable, for the `remaining` field of `run-jobs`.
   *
   * `userId` scopes the count the same way it scopes the claim, and the two must agree:
   * a browser told "nine remaining" about a queue it may not touch is being shown
   * another trader's backlog as its own.
   */
  countRunnable(input: { now: number; maxAttempts?: number; userId?: string }): Promise<number>;
}

/**
 * The root of the port. Choose a tenancy stance, then operate.
 */
export interface Repo {
  scoped(userId: string): ScopedRepo;
  /**
   * An unscoped handle. `reason` names the cross-user operation and is required, so
   * the escape hatch cannot be reached without saying why in code that is read.
   */
  service(reason: string): ServiceRepo;
}
