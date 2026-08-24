/**
 * Every table name and every conflict key, in one file.
 *
 * WHY THIS IS CENTRALISED RATHER THAN INLINE
 * Agent 4 owns `supabase/migrations/0008_integrations.sql` and its final names were
 * still settling while this engine was written. Spreading string literals through
 * the engine would mean a rename touches a dozen files and, worse, that a rename
 * missed in one of them fails at runtime against a live database rather than at
 * type-check time. Every name the engine uses is here, so a rename is one edit.
 *
 * WHY THE CONFLICT KEYS LIVE HERE TOO, NEXT TO THE NAMES
 * The conflict key is the whole of the idempotency argument. Every synced row is
 * written with `upsert`, never `insert`, because the incremental window deliberately
 * re-reads days that were already pulled — see `syncWindow()` in
 * `broker/shared.ts`, whose three-day overlap exists because brokers book swap and
 * commission late. Under that design a conflict is the *normal* case, so a table
 * whose key is wrong does not error, it silently doubles a trader's history. Keeping
 * key and name adjacent means the pair can be read as one statement, and it is the
 * pair that has to match the unique index in the migration.
 *
 * The keys all begin with `user_id` even where `account_id` alone would be unique.
 * That is not redundancy: the service-role key inside the Edge Function bypasses
 * RLS, so `user_id` in the conflict key means a row can only ever collide with a row
 * belonging to the same trader, and a bug that mixed up two accounts would insert
 * rather than overwrite somebody else's data.
 */

/** The tables this engine reads and writes. */
export const TABLES = {
  /** One credential grant. Rows inserted with an id we generate — see `repo/db.ts`. */
  connections: "provider_connections",
  /** The sealed credential for a connection. Never read outside `connect`/`verify`/sync. */
  credentials: "provider_credentials",
  /** A tradable account inside a connection, plus its latest snapshot columns. */
  accounts: "provider_accounts",
  instruments: "provider_instruments",
  orders: "provider_orders",
  executions: "provider_executions",
  positions: "provider_positions",
  balances: "provider_balances",
  transactions: "provider_transactions",
  /** The queue. `status`, `locked_until`, `attempts`, `started_at`. */
  jobs: "provider_sync_jobs",
  /** One row per (account, capability): where the last durable write reached. */
  cursors: "provider_sync_cursors",
} as const;

export type TableName = (typeof TABLES)[keyof typeof TABLES];

/**
 * The conflict key per table, as `upsert` wants it.
 *
 * `executions` is the one that matters most. A fill's `external_id` is the
 * provider's own id for that fill, and `(user_id, account_id, external_id)` is
 * therefore the answer to "running the same sync twice must not create a duplicate
 * trade": the second run computes the same key, Postgres finds the row, and the
 * write updates it in place. The requirement is met by the index, not by the engine
 * remembering what it did — which is the only version that survives a crash halfway
 * through a page.
 *
 * `positions` is keyed on the symbol and the side rather than on a provider id
 * because a position is current state rather than history: there is exactly one
 * long and at most one short per market, and most providers give an open position no
 * durable id at all. The side is in the key because a hedge-mode futures account can
 * hold a long and a short on the same market simultaneously, and keying on symbol
 * alone would have the second one overwrite the first.
 *
 * `transactions` includes `kind`. Providers draw their ledger ids from per-endpoint
 * sequences, so a deposit and a funding payment can genuinely share an id; without
 * `kind` in the key one would silently replace the other and the balance would stop
 * reconciling with no clue as to why.
 */
export const CONFLICT_KEYS = {
  accounts: ["user_id", "connection_id", "external_id"],
  credentials: ["connection_id"],
  instruments: ["user_id", "account_id", "provider_symbol"],
  orders: ["user_id", "account_id", "external_id"],
  executions: ["user_id", "account_id", "external_id"],
  positions: ["user_id", "account_id", "provider_symbol", "side"],
  balances: ["user_id", "account_id", "asset"],
  transactions: ["user_id", "account_id", "kind", "external_id"],
  cursors: ["user_id", "account_id", "capability"],
} as const;

/**
 * How many rows go in one statement.
 *
 * The same 500 the legacy broker function settled on, and for the same reason it
 * records there: Postgres will take far more, but every row carries the provider's
 * untouched payload in `raw`, and one enormous statement is a single point of
 * failure where eighty smaller ones are resumable. A backfill that dies on chunk
 * forty has still durably written thirty-nine.
 */
export const WRITE_CHUNK = 500;

/**
 * The five job statuses, and never a sixth.
 *
 * Frozen by the wire contract: `sync-status` returns exactly this union, so adding a
 * word here is a breaking change for the browser. The one that people reach for and
 * must not add is "dead" — a job that has given up is `failed` with `attempts` at the
 * cap, and the browser tells the two apart through `willRetry`, which is exactly
 * `status === "failed" && attempts < maxAttempts`. Adding a status would give the same
 * fact two representations that can disagree.
 */
export const JOB_STATUSES = ["queued", "running", "succeeded", "failed", "cancelled"] as const;
export type JobStatus = (typeof JOB_STATUSES)[number];

/**
 * The columns of `provider_sync_jobs`, named once.
 *
 * Spelled out rather than left to string literals because the queue is the one table
 * where a typo does not throw. `select("locked_untill")` returns undefined, the lease
 * reads as expired, and every worker tick claims every running job — the failure looks
 * like the provider rate-limiting us, not like a misspelling.
 *
 * `lockedUntil` is the lease. A claim sets it to `now + leaseMs`; a failure pushes it
 * out by the backoff delay, which is how one column serves both "someone is working
 * on this" and "nobody may touch this yet".
 */
export const JOB_COLUMNS = {
  id: "id",
  userId: "user_id",
  connectionId: "connection_id",
  accountId: "account_id",
  mode: "mode",
  scope: "scope",
  status: "status",
  phase: "phase",
  progressDone: "progress_done",
  progressTotal: "progress_total",
  attempts: "attempts",
  lockedUntil: "locked_until",
  error: "error",
  startedAt: "started_at",
  finishedAt: "finished_at",
  createdAt: "created_at",
} as const;

/**
 * The columns of `provider_sync_cursors`.
 *
 * `cursor` is an opaque string owned by whichever adapter wrote it — a Binance
 * `fromId`, a Bybit `nextPageCursor`, an ISO instant. Nothing outside that adapter may
 * parse one, which is what lets a single paging loop serve every provider.
 *
 * `reachedAt` is the instant of the durable write, not of the read, and it is what the
 * incremental window is measured back from. `completedAt` is different and both are
 * needed: it is set only when a capability has been backfilled to the horizon, so a
 * backfill interrupted on page forty is distinguishable from one that finished. Without
 * it a resumed sync cannot tell "keep going backwards" from "only look forward", and
 * partial synchronisation is undetectable — which is one of the six things the
 * reconciler is required to find.
 */
export const CURSOR_COLUMNS = {
  userId: "user_id",
  accountId: "account_id",
  capability: "capability",
  cursor: "cursor",
  reachedAt: "reached_at",
  completedAt: "completed_at",
  windowFrom: "window_from",
  windowTo: "window_to",
  rows: "rows_written",
} as const;
