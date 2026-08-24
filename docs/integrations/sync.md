# Sync engine

How a trader's history gets from a provider into `provider_*` tables, and why running
it twice cannot corrupt anything.

This document owns the *engine*: windows, cursors, idempotency, the job queue and its
lease, retry policy, and reconciliation. It deliberately does not restate column
definitions or RLS — [`schema.md`](./schema.md) owns those, and where this document
names a column it is naming the contract, not describing it. Decisions that were
genuinely contested live in [`decisions.md`](./decisions.md); the layering rule lives
in [`architecture.md`](./architecture.md).

Source of truth for everything below:

| Concern | File |
| --- | --- |
| Table and conflict-key names, write chunking | `supabase/functions/integrations/repo/tables.ts` |
| Data-access seam (no supabase-js in `sync/**`) | `repo/port.ts`, `repo/db.ts` |
| Cursor state, window constants | `sync/cursor.ts` |
| Queue, lease, worker tick | `sync/jobs.ts` |
| Job-level retry ladder, dead letter | `sync/backoff.ts` |
| Request-level retry, timeouts | `core/http.ts` |
| Injected clock, limiter, logger | `sync/ports.ts` |
| Read-only audit | `sync/reconcile.ts` |

---

## 1. Two kinds of sync, and how the cursor chooses

There is one code path and two windows. Nothing branches on the provider — differences
are expressed as capabilities (`canServe`), never as an `if` on a provider id.

- **Initial (historical) sync** reaches back `FIRST_SYNC_DAYS` (730) from now, or to the
  provider's `historyHorizonDays`, whichever is nearer. It runs when a capability has
  never been synced for the account.
- **Incremental sync** reaches back from the cursor's `reached_at`, minus
  `RESYNC_OVERLAP_DAYS` (3). It runs when a cursor row already exists.

Both constants live in `sync/cursor.ts`. The overlap is not caution, it is a
requirement: brokers book swap and commission late, so a fill that settled on Monday can
have its financing adjusted on Wednesday. A window starting exactly where the last one
ended would keep Monday's fee for the life of the account.

> **Status.** `sync/cursor.ts` holds the constants and the cursor state; the window
> planner that consumes them (`engine.ts`) is not in the tree yet. The table below is the
> contract it must implement, and `FIRST_SYNC_DAYS` must be clamped by the descriptor's
> `historyHorizonDays` — asking for more history than a provider will serve wastes a
> request and, on some venues, returns an error rather than a short answer.

The choice is made per `(account, capability)`, not per account, because capabilities
progress at different rates and one provider may serve some and not others:

| Stored cursor state | Window chosen |
| --- | --- |
| No row for this capability | Initial — back to the horizon |
| Row exists, `completed_at` is null | Continue the backfill from `cursor` |
| Row exists, `completed_at` set | Incremental — from `reached_at` minus the overlap |

`completed_at` is what makes "backfilled to the horizon" different from "stopped on page
forty". Without it a half-finished backfill reports itself complete, the missing history
is never fetched, and nothing in the system knows. It is also finding 6 of
reconciliation, below.

### The ordering rule: rows first, cursor second

**Invariant.** A cursor is committed only *after* the rows it describes have come back
from the database. There is no fast path that skips this.

The failure it prevents: a page is fetched, the cursor is advanced, then the Edge
Function is killed by its wall-clock limit before the rows are written. The next sync
starts *after* the page whose rows never landed, and no later run will ever look there
again, because every subsequent window is measured from a cursor that has already moved
past them. The trader is permanently missing a day of fills.

Reversing the order costs one page re-read on a crash and nothing otherwise — and the
re-read is free, which is the subject of the next section.

---

## 2. Why running the same sync twice cannot create duplicate trades

Every synced row is written with `upsert`, never `insert`. Under the three-day overlap
above, a conflict is the *normal* case rather than an error case, so this property is not
"the engine remembers what it did" — it is a unique index in the migration doing the
work. That distinction matters because the engine's memory does not survive a crash
halfway through a page, and the index does.

The keys are in `CONFLICT_KEYS` (`repo/tables.ts`), and each must match a unique index in
`0008_integrations.sql`:

| Table | Conflict key |
| --- | --- |
| `provider_executions` | `(user_id, account_id, external_id)` |
| `provider_orders` | `(user_id, account_id, external_id)` |
| `provider_positions` | `(user_id, account_id, provider_symbol, side)` |
| `provider_balances` | `(user_id, account_id, asset)` |
| `provider_transactions` | `(user_id, account_id, kind, external_id)` |
| `provider_instruments` | `(user_id, account_id, provider_symbol)` |
| `provider_accounts` | `(user_id, connection_id, external_id)` |
| `provider_sync_cursors` | `(user_id, account_id, capability)` |

### Executions specifically

A trade in the product sense is derived from fills, so the row that must never double is
`provider_executions`, and the column combination that guarantees it is:

```
(user_id, account_id, external_id)
```

`external_id` is the *provider's own id for that fill* — its trade id, exec id or deal
id — never a value we generate. So the second run of an overlapping window computes the
same key, Postgres finds the existing row, and the write updates it in place. Re-reading
three days changes late-booked fees on rows that already exist and inserts nothing.

Three things would break this, and all three fail *silently* — no error, just a history
that doubles a little more with every sync, taking volume, fee totals, win rate and
realised P&L with it:

1. **The key not matching the index.** Upserting on a key with no unique index behind it
   inserts instead of conflicting. This is why `CONFLICT_KEYS` sits in the same file as
   the table names, so the pair reads as one statement.
2. **A null in a key column.** Postgres treats a null as distinct from every other null,
   so the row inserts rather than conflicts — and the duplicate appears only for rows
   where that column happened to be absent, which is why it survives testing.
   `RepoHandle.upsert` refuses a row missing a conflict column rather than defaulting it.
3. **A synthetic `external_id`.** An id derived from a page offset or a row position
   differs between two runs of the same window, so the upsert cannot collide and no key
   can de-duplicate the result afterwards. Fill ids must come from the provider.

`user_id` leads every key even where `account_id` alone would be unique. The Edge
Function holds the service-role key and bypasses RLS, so `user_id` in the key means a row
can only ever collide with a row belonging to the same trader; a bug that mixed up two
accounts would insert rather than overwrite somebody else's data.

Writes go out in chunks of `WRITE_CHUNK` (500). Postgres would take far more, but every
row carries the provider's untouched payload in `raw`, and one enormous statement is a
single point of failure where eighty smaller ones are resumable: a backfill that dies on
chunk forty has still durably written thirty-nine.

---

## 3. Job lifecycle and the lease

A sync is never run inside the request that asked for it. Two years of executions across
six capabilities cannot finish inside one Edge Function's wall clock, so the action
enqueues a job and returns; `run-jobs` does the work.

Which raises the question of what calls `run-jobs`, and the honest answer is that only the
browser does. This deployment has no scheduler at all — no `pg_cron` migration, no
`vercel.json` cron, no workflow — and adding one would not help as the router stands,
because `identify()` in `supabase/functions/integrations/index.ts` runs ahead of every
action including `run-jobs` and requires a bearer token that `auth.getUser()` resolves to a
real end user. A service-role JWT carries no user, so a scheduled `net.http_post` receives
a 401 rather than a tick. The one thing that advances the queue is the 2.5-second poll in
`src/components/integrations/queries.ts`, which fires only while a job is live and only
while the trader has the page open. Close the tab and the sync stops where it stands.

```mermaid
stateDiagram-v2
    [*] --> queued: enqueueSync
    queued --> running: claimJobs takes a lease
    running --> succeeded: report.complete
    running --> queued: report incomplete (continuation, lease released now)
    running --> failed: throw -> decideRetry
    failed --> running: lease expired, attempts left
    failed --> [*]: attempts at cap (dead letter)
    succeeded --> [*]
    running --> queued: tick budget spent (released, not failed)
```

`JOB_STATUSES` has exactly five values — `queued`, `running`, `succeeded`, `failed`,
`cancelled` — and never a sixth. In particular there is no `dead`: a job that has given
up is `failed` with `attempts` at the cap, and the wire tells the two apart through
`willRetry`, which is exactly `status === "failed" && attempts < maxAttempts`. Adding a
status would give one fact two representations that can disagree.

### `locked_until` is the lease, and it does two jobs

One column answers both "somebody is working on this" and "nobody may touch this yet".
A claim sets it to `now + LEASE_MS` (five minutes); a failure pushes it out by the backoff
delay; a continuation or a release sets it to *now*, so the next tick can pick the job up
immediately.

**Why a lease rather than read-then-update.** `run-jobs` is called concurrently in practice —
several traders' browsers polling at once, each on its own interval, and one trader's second
tab counts too — so the wire contract requires it to be safe to call concurrently. The cron
that would have been the other caller does not exist here, and the requirement survives
without it.
Two ticks that each selected `status = 'queued'` and then each marked it running would
both run the whole backfill, doubling every provider request and racing each other's
cursor writes. So claiming is *one* statement, a Postgres function
(`provider_claim_sync_jobs`) using `for update skip locked` and `attempts = attempts + 1`,
because PostgREST can express neither and a select-then-update leaves a gap wide enough
for exactly that race. See `repo/db.ts`.

**Why an expired lease is reclaimable.** An Edge Function killed by its wall-clock limit
never reaches any terminal write. Without reclamation a job caught by the platform timeout
would sit in `running` forever and the trader's connection would never finish. Five
minutes is chosen to clear that ceiling, so no honest tick outlives its own lease.

### Invariant: the fence

> **Every write a worker makes to a job row is conditional on `locked_until` still holding
> the exact value the claim returned. A worker whose lease has expired cannot write a
> terminal state over a job another worker has reclaimed.**

This is implemented as the `where` clause built once per iteration in `runJobs`
(`sync/jobs.ts`), `{ id, locked_until: <the value we claimed> }`, and used for *every*
subsequent update in that iteration — running, success, continuation, failure, release,
and the unusable-row path.

**Do not remove it.** A real bug was found here. The sequence: this worker's lease expires
because it was slow or the platform stalled it; a second worker legitimately reclaims the
row and starts again; then the first worker finishes and writes `succeeded` over a job
somebody else now owns. The row claims to be finished while a live worker is still paging,
and the second worker's own terminal write later contradicts it. The corruption appears
only under the exact conditions the lease exists to handle, which is why it survived
casual testing.

With the fence, a stale write matches zero rows. `runJobs` checks the returned count and
logs `sync job lease was lost before its result could be recorded` rather than counting
the job as run. Nothing is lost when this happens: every page read was durably written and
the cursor advanced with it, so the new owner resumes from exactly there. The only thing
the losing worker must not do is claim the outcome as its own.

---

## 4. Two retry layers, and they are not the same thing

Readers conflate these constantly. They are different files, different time scales, and
different failures.

| | Request-level | Job-level |
| --- | --- | --- |
| Lives in | `core/http.ts` (`retryingTransport`) | `sync/backoff.ts` (`decideRetry`) |
| Retries | One HTTP call | One whole sync job |
| Policy | `REQUEST_BACKOFF`: 250 ms base, factor 4, capped at 10 s, 3 attempts | `JOB_BACKOFF`: 30 s base, factor 3, capped at 6 h, 6 attempts |
| Waits | *Inside* the invocation, holding the wall clock | *Between* invocations, via `locked_until` |
| Visible to the caller | No — the caller never learns it happened | Yes — `attempts` and `error` on the job row |
| Ladder | ~250 ms, 1 s, 4 s | 30 s, ~90 s, ~4 min, ~15 min, ~40 min, ~2 h |

The inner ladder is the right layer for a blip — a 429, a 503, a timeout, a truncated
body — and the wrong layer for everything else, because it holds an Edge Function's wall
clock open while it waits. The outer ladder's waits are minutes and hours, which is only
possible *because* they are waits between invocations. A function that tried to sleep for
forty minutes would be killed long before it woke.

They multiply, which is why the inner one is small: three request attempts inside six job
attempts is eighteen requests against a provider that is already unhappy. Both use the
same `nextDelayMs` arithmetic; only the constants differ.

**Jitter is not decoration.** Every connection whose provider went down at the same moment
failed at the same moment, so an unjittered ladder retries all of them at the same moment,
repeatedly — a self-inflicted load spike on the provider exactly as it recovers.
Randomising a quarter of each wait spreads a hundred connections over several minutes. It
is *equal* jitter (keep 75%, randomise 25%) rather than full jitter, because full jitter
can return a near-zero delay on any rung and would retry a two-hour-old failure
immediately.

**A provider's `Retry-After` outranks our schedule when it is longer**, because it is
stating a fact about when it will serve us again. When it is shorter, the ladder wins: a
three-second `Retry-After` on a fifth consecutive failure is answering a different question
from the one we are asking.

### Invariant: `kind` refines `retryable` downwards only

> **`retryable` is the authoritative signal. A failure's `kind` may turn a retryable
> failure into a terminal one; it may never turn a terminal failure into a retryable one.**

`TERMINAL_KINDS` in `sync/backoff.ts` is that downward refinement, and it is wired into
`decideRetry`:

```ts
if (!failure.retryable || TERMINAL_KINDS.includes(failure.kind)) {
  // dead letter, no delay
}
```

`TERMINAL_KINDS` is `auth`, `permission`, `badRequest`, `notSupported`.

**Do not unwire this.** It was a declared-but-unused constant, and while it was unused a
terminal `auth` failure flagged retryable was being retried on the full ladder. That is not
merely wasteful — **several exchanges count failed authentications towards an account
lock-out**, so a patient retry loop turns a fixable key problem into a locked provider
account, which is a worse outcome than the original failure and one the trader cannot undo
from our side.

Why each kind is terminal:

- `auth`, `permission` — the trader's to fix: a revoked key, an IP allow-list that no
  longer contains us, a scope never granted. Retrying cannot help and can harm.
- `badRequest` — our bug. A malformed parameter will be malformed on the sixth attempt too.
  Better it appears once, on a job the trader can see failed, than six times over
  three hours.
- `notSupported` — the engine called an adapter method the provider does not have, which
  the capability check exists to prevent. It is a mistake in a descriptor, and no amount of
  waiting edits a descriptor.

Checking `retryable` *first* is what keeps the rule one-directional: a mistyped `kind`
degrades to the error's own answer rather than widening it. (`Failure.kind` is typed
`string`, not `ErrorKind`, so `backoff.ts` compiles without importing `core/errors.ts` —
the cost is that a typo is not a compile error, hence the ordering.)

### Retry versus dead letter

Both endings write `status = 'failed'`, and that is deliberate: the enum has no `dead`.
What distinguishes them on the row is `attempts`.

- **Retry** — `attempts` incremented, `locked_until` pushed out by the jittered delay,
  `error` set to a sentence naming the next attempt. `willRetry` is true.
- **Dead letter** — `attempts` pushed to `deadLetterAttempts()`, i.e. *at least*
  `maxAttempts`, even when the failure happened on attempt one. `claimJobs` decides
  reclaimability by comparing `attempts` against `maxAttempts` and cannot read a reason
  string, so a permanent failure must **land on** the cap or it would be reclaimed and
  reported as pending a retry that never comes. The true attempt count is preserved in
  the `error` prose instead.

A job that stops for good always leaves a sentence a trader can act on: what happened,
whether anything further will happen on its own, and what to do if not.

---

## 5. How reconciliation relates to sync

`sync/reconcile.ts` answers one question after a sync has run: *is what we stored actually a
faithful picture of what the provider holds?* It is a read-only audit. It detects and
reports; it never repairs.

Two properties, both load-bearing:

- **Read-only.** It places, amends and cancels nothing, moves no funds, and writes no rows
  at all — not even its own findings, which are returned to the caller so that the decision
  to persist them stays in the action layer. An architecture test enforces the first part by
  scanning source text.
- **It never repairs.** A reconciler that fixed what it found would destroy the evidence —
  the interesting question about a duplicate is which write produced it, and a silent delete
  answers that forever — and every repair is a guess about which side is right. The provider
  usually is, but a provider mid-incident serving a truncated position list is not, and
  "repair" there means deleting a real position.

Every check reports one of four statuses, and `skipped` is the one that matters most:
a provider with no position endpoint yields *"position check skipped, capability absent"*,
which must never render as the same green tick as *"position check passed"*. A report's
`ok` flag is false only for `mismatch`; warnings and skips do not fail it, and the summary
sentence counts skips out loud so "all checks passed" cannot appear over four checks that
never ran.

Every numeric comparison uses a tolerance, never equality — decimal strings from Postgres
and from providers are rounded differently at different scales, and a reconciler that cries
wolf over `0.1 + 0.2` gets muted.

### The six findings, and what a trader does with each

| Finding | What it means | Expected action |
| --- | --- | --- |
| **missing-trades** | Fills the provider reports in the window that we do not hold. Lost history. | Re-sync the window. The upsert makes the re-read free, and the fills land. |
| **duplicate-trades** | One provider fill stored as more than one row. | Do **not** re-sync — it will not help. Check that the unique index behind `(user_id, account_id, external_id)` exists and matches; then have the surplus rows removed deliberately. |
| **missing-fills** | An order whose `filled_quantity` is not accounted for by any executions. | Re-sync executions for the window. Until then, anything derived from fills understates this account. |
| **position-state** | Stored size, side or entry disagrees with the provider, or we hold a position it does not. | Re-sync; positions are snapshots and are overwritten wholesale. Treat "stored but not open" as urgent — the account is being shown exposure it does not have. |
| **balances** | A stored asset total outside tolerance of the provider's. Reported per asset, with both figures. | Usually a missing transaction (funding, fee, transfer). Re-sync transactions for the window; if it persists, the ledger has a gap worth investigating. |
| **partial-sync** | A capability never synced, a backfill short of its horizon with no job behind it, a cursor claiming ground whose rows never landed, or a job that ended mid-window. | Re-run the sync. A cursor with progress past unwritten rows is the serious case: that ground will never be revisited on its own, so the cursor must be cleared (`clearCursor`) to force a backfill. |

---

## 6. Isolation: one broken connection cannot stall anyone else

A worker tick claims up to `DEFAULT_MAX_JOBS` (5) jobs belonging to *different traders* and
runs them in one Edge Function invocation. Several independent mechanisms keep one bad
connection from spreading:

1. **Per-job failure containment.** Each job runs in its own `try`/`catch` inside the loop.
   Nothing past that boundary may throw, because a throw would escape the loop and strand
   every job claimed after it — including other traders'. Even the write that *records* a
   failure is wrapped: if the database refuses it, the tick logs and continues, and the
   job's lease expires on its own so it returns to the queue rather than being lost.
2. **Jobs run sequentially, not concurrently.** Concurrency here would let one job that
   hangs until the wall-clock limit consume the budget of every job beside it. Sequential
   execution bounds each job's damage to its own iteration.
3. **A dead letter ends the ladder.** A permanently broken connection stops after
   `maxAttempts` (or immediately, for `TERMINAL_KINDS`) instead of re-queueing itself
   forever and taking a claim slot on every tick.
4. **The tick's budget check.** When a tick's wall clock is nearly spent, remaining claimed
   jobs are *released* — lease set to now, no failure recorded — so the next tick picks them
   up immediately rather than waiting five minutes for a lease to lapse. "Immediately"
   assumes another tick arrives, and in this deployment only an open page produces one: a
   trader who closes the tab mid-backfill leaves those released jobs sitting at `queued`
   indefinitely, which is a better outcome than a five-minute stall only for as long as
   somebody is watching.
5. **Tenancy in the type system.** The cross-user handle is reached only through
   `repo.service(reason)`, and the one legitimate use is claiming from the queue. Each job's
   own data is touched through `repo.scoped(userId)` re-entered with the `user_id` off the
   row, so the unscoped reach ends at the queue. RLS details are in
   [`schema.md`](./schema.md).
6. **Rate limiting is per adapter, not global.** `createLimiter` (`sync/limiter.ts`) builds
   a token bucket from that provider's declared budgets, or from `CONSERVATIVE_BUDGETS`
   when the descriptor declares none, and the adapter for one connection holds its own
   instance. A `penalise()` caused by one account's 429 slows that account's requests and
   nobody else's. Because jobs run sequentially, a tick has at most one bucket actively
   spending at a time.

What is *not* isolated, deliberately: a provider that is down affects every connection to
that provider. Each fails independently, gets its own jittered ladder, and its own error
sentence.

---

## 7. Testability constraints (why the code looks like this)

Two rules shape every file in `sync/**`, and breaking either fails an architecture test
rather than showing up at runtime:

- **No supabase-js, no `fetch`, no `Deno.*`.** All persistence goes through `ScopedRepo` /
  `ServiceRepo` (`repo/port.ts`); `repo/db.ts` implements the port over supabase-js for
  production and an in-memory double implements it for tests. The engine's interesting
  behaviour is almost entirely about repetition and concurrency — overlapping windows that
  must upsert, resumed backfills, two ticks that must not both claim one job — and asserting
  on those against a `Map` is exact and immediate where asserting against a real Postgres is
  slow and flaky.
- **Time, rate limiting and logging are injected**, never reached for. Everything
  interesting in this directory is a decision about *when*, and a retry ladder nobody can
  assert on quietly collapses into three immediate attempts that get the trader's API key
  banned. Hence `ClockLike.iso()` beside `now()`: one stray `new Date().toISOString()` is a
  row stamped with real time inside a test that thinks it is in January 2026.

Nothing in the engine logs a credential. Log fields carry connection ids and account ids
only.

---

## 8. One sync, end to end

```mermaid
sequenceDiagram
    participant UI as Browser poll (the only caller)
    participant Q as run-jobs (worker tick)
    participant E as sync engine
    participant A as ProviderAdapter
    participant DB as Postgres

    UI->>Q: invoke
    Q->>DB: claimJobs (one statement, for update skip locked)
    DB-->>Q: up to 5 jobs, lease = now + LEASE_MS, attempts + 1
    loop per job, sequentially, fenced on locked_until
        Q->>E: runSync(userId, connectionId, accountId, mode, scope)
        E->>DB: readCursors(account)
        DB-->>E: cursor state per capability
        Note over E: initial vs incremental window per capability
        loop per page, while budget remains
            E->>A: limiter.acquire() then fetch<capability>(account, window)
            A-->>E: Page{items, cursor, done}
            E->>DB: upsert rows (chunks of 500, on CONFLICT_KEYS)
            DB-->>E: written
            E->>DB: commit cursor (only now)
        end
        E-->>Q: SyncReport{complete, rows, pages}
        Q->>DB: update job WHERE id AND locked_until = claimed value
    end
    Q->>DB: countRunnable
    Q-->>UI: {ran, remaining, failed}
```

The two orderings in that diagram are the whole engine: **rows before cursor**, and
**every job write fenced on the lease**. Everything else is policy.
