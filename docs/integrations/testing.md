# Testing the integrations layer

How the broker and exchange integrations are tested, why the suite is split the way it
is, and what a new test is expected to do. For the shape of the system under test see
[`architecture.md`](./architecture.md); for the tables the assertions are written
against see [`schema.md`](./schema.md).

The short version: adapters are pure functions over scripted responses, the sync engine
runs against an in-memory repository, the rules that keep both of those possible are
enforced by a test rather than by review, and the one thing TypeScript cannot prove —
that a row-level security policy exists — lives in SQL and is run by hand.

## Running everything

The suite itself is Bun's runner over `tests/`:

```bash
bun test tests
```

That is also what `bun run test` does — `package.json` defines `"test": "bun test tests"`.
Naming the directory matters: without it Bun would also walk `node_modules`.

`bun test` transpiles TypeScript without checking it, so a test can be quietly broken —
a renamed export, an argument of the wrong type — and still report a pass. Two separate
type-checks close that gap, because the three regions of this codebase need three
different sets of globals and cannot share one config:

```bash
bun run check:tests   # tsc -p tsconfig.tests.json
bun run check:edge    # tsc -p tsconfig.edge.json
```

`check:tests` is the Bun-flavoured one. `tsconfig.tests.json` pulls in `bun:test` and
Bun's globals, holds the tests to the same strictness as the application (`strict`,
`noUncheckedIndexedAccess`, `noPropertyAccessFromIndexSignature`), and deliberately
leaves `npm:` specifiers unmapped: Bun cannot resolve them, so a test that transitively
imports `@supabase/supabase-js` fails as a type error at the import rather than as a
confusing runtime failure inside the runner.

`check:edge` type-checks the Deno Edge Functions using the Node-installed `tsc` already in
`devDependencies`, rather than requiring a second 40 MB runtime. `tsconfig.edge.json` makes
Deno source readable to it in two ways: `paths` maps the pinned
`npm:@supabase/supabase-js@2.112.3` specifier onto the identical version in `node_modules`,
and `allowImportingTsExtensions` accepts Deno's mandatory `./shared.ts` form.
`edge-globals.d.ts` supplies the slice of the `Deno` namespace the functions actually use —
`Deno.env.get` and `Deno.serve`, nothing else, so reaching for a new Deno API fails loudly
instead of being waved through by `any` — and `"types": []` keeps Node's `process` and
`Buffer` undeclared, since neither exists there at runtime. This proves the types line up,
not that the code runs on Deno; before it existed, `supabase/functions/` was the one region
nothing checked, because `tsc --noEmit` over the app's `tsconfig.json` never looks at it.

### Tests against the real functions and a real database

`tests/db/` is skipped unless the local stack's environment is exported, and runs in CI through
`scripts/local-supabase/stack.sh test`. `tests/db/edge-harness.ts` serves the unmodified
`connector` and `integrations` functions on loopback and can park, refuse or lose any one of
their database requests, which is how the disconnect races are made to happen every time
rather than waited for. Exchanges are stubbed; a request to any real host fails.
`scripts/e2e/mt5-disconnect.mjs` does the same with a browser and the real connector program.

### The SQL test is not part of `bun test`

`tests/sql/rls.sql` is excluded from the Bun run, and not by oversight: Docker is not
installed on the development machine, so there is no local Postgres for it to run
against. It is run by hand against a staging project:

```bash
psql "$STAGING_DATABASE_URL" -v ON_ERROR_STOP=1 -f tests/sql/rls.sql
```

`ON_ERROR_STOP=1` is load-bearing. Without it psql prints the failure, carries on to the
closing `rollback`, and exits 0 — a broken policy would look like a pass. Everything
runs inside one transaction that ends in `rollback`, so the two test users and every
seeded row disappear; it is still not safe against production, because it writes before
it rolls back. Silence is success: each section ends with one `ok` notice.

`tests/sql/rls_core.sql` (the core trading tables) and `tests/sql/function_privileges.sql`
(who may EXECUTE the four RPC functions, from migration `0017`) are run the same way and
under the same rules.

## The layers, and what each one catches alone

The suite has five layers. They are not redundant: each catches a class of bug the others
are structurally incapable of seeing.

**Architecture gates** — `tests/architecture/testability.test.ts`. These read the source
text of `supabase/functions/integrations/` and fail naming the file and line. Rule 3.1
forbids three things in every module except `index.ts`, `config.ts` and `repo/db.ts`: a
reference to the `Deno` global, an import of `@supabase/supabase-js` (bare or `npm:`
spelling), and a call to global `fetch`. The point is not tidiness. Bun has no `Deno` global
and cannot resolve `npm:` specifiers, so a single `Deno.env.get()` in a mapper makes that
module and everything importing it unloadable — and the failure presents as a broken test
suite, whose cheapest apparent fix is deleting the test. Rule 4 is the read-only gate: no
module under `integrations/` may combine a mutating HTTP method with an order, trade,
transfer or withdrawal endpoint, and that one has no exemptions at all. A text scan is the
right tool because it inspects files no test happens to import and cannot be switched off by
adding a declaration file. It is also comment-aware: Kraken's authenticated _reads_ are
genuinely `POST`, so a naive scan would be all false positives, while blanking from the
first `//` would truncate `"https://api.kraken.com/0/private/AddOrder"` and produce a false
negative in a security gate.

**Unit tests over pure mappers** — `tests/providers/**`, `tests/core/**`,
`tests/lib/import/**`, `tests/functions/broker/shared.test.ts`. A mapper is a function from
provider JSON to a normalised row, so it needs no doubles: give it a fixture, assert on the
result. This is the only layer that catches a payload the author did not believe in, which
is why `tests/support/fixtures.ts` insists fixtures are trimmed _real_ captures. Trimming
rows is fine; trimming fields is how you lose the bug. The bugs that reach production are
the unpredicted ones — quantities as decimal strings so `a - b` concatenates, microsecond
timestamps landing a date in 1970, a `commission` field absent rather than zero on a rebated
fill — and each is obvious in a real payload and invisible in a hand-written one.

**Action tests through the real registry** — `tests/actions/**`. A mapper test and an engine
test between them still leave the request path unasserted: what an action does with a body,
which descriptor it resolves, what it refuses before writing anything, and what the row looks
like once it has finished. `tests/actions/connect-connector.test.ts` is the first file at this
layer and takes the auth kind whose shape is unlike the other five — MetaTrader's `connector`,
which arrives as `credentials: {}` because the trader has nothing to type, the connector on
their own machine being what will read the terminal. It runs against the real registry and the
real adapter rather than a double, because that adapter's `verify()` returns a constant without
touching the network, so a fake would have replaced the code under test with a restatement of
the answer expected from it; the `fakeTransport` handed out anyway is asserted to have recorded
nothing.

Two habits from that file are worth copying. Every "this was allowed" assertion needs a paired
"and it is still being checked" — an empty credential that connects proves nothing on its own,
because a `checkCredentials` deleted outright would pass it, so the same empty credential is put
to a provider that declares required fields and the refusal is required to name the field's
label. And a constant an action does not read has to be asserted where it is produced:
`connectAction` answers a hardcoded `verified: true` and never consults `VerifyResult.ok`, so
the adapter's `verify()` is called directly in the same file. This is also the only layer that
reaches the encryption — `storeCredential`, the keyring, and a sealed row asserted not to
contain its own plaintext — since an adapter test is handed a plaintext credential record by
design. That costs a `Deno.env` stand-in, installed at the top of the file and argued there:
`config.ts` is one of the three modules rule 3.1 permits to read the environment, so the seam
being stood in front of is the seam the architecture nominated rather than one worked around.

**Engine tests against the in-memory repository** — `tests/sync/**` and `tests/reconcile/**`.
The sync engine's
interesting behaviour is almost entirely repetition: an overlapping window must upsert rather
than duplicate, a resumed backfill must continue from the stored cursor, two concurrent
worker ticks must not both claim the same job. Those are assertions about rows, not about
SQL, and `inMemoryRepo()` makes them fast, deterministic and runnable without credentials.
It is not a loose stand-in — it imports `JOB_BACKOFF` from `sync/backoff.ts` and
`TABLES`/`CONFLICT_KEYS` from `repo/tables.ts` rather than restating them, so a rename cannot
leave the double green about a table the engine no longer writes. Every port method is
`async` even though a map lookup is not, because `repo/db.ts` must satisfy the same
interface; a synchronous port would be a seam existing only for the tests, which is the exact
failure mode where the suite is green and the deployed code cannot be written against it.
`tests/reconcile/**` sits at the same layer, over the module a trader consults when FortaFlow's
numbers and the venue's disagree, and it is shaped around the second failure direction as much
as the first: roughly half of it asserts that a discrepancy is _not_ reported, because a
reconciler that cries mismatch over a perfectly synced account gets muted, and a muted
reconciler is not a reconciler. Its provider is a hand-built adapter whose capability list is
the dial driving the skip behaviour — the clearest example in the suite of a fake adapter, and
the one to read before writing another.

**Tenancy, in two layers that cannot substitute for each other.** In the browser the
publishable key means Postgres RLS is the only thing between one trader and another's rows,
and no TypeScript test can prove a `create policy` statement exists. That is what
`tests/sql/rls.sql` is for: it seeds both tenants, stubs identity with `set_config` on both
`request.jwt.claim.sub` and `request.jwt.claims` (because `auth.uid()` has read from either
across Supabase releases), asserts `auth.uid()` really is the tenant — an unauthenticated
null `uid` would empty every read and look like a pass — then checks each table as Alice, as
Bob, and as `anon` with no session. Inside an Edge Function the picture inverts: the
service-role key bypasses RLS by design, so `.eq("user_id", userId)` is the only boundary,
and a missing one is invisible in any functional test with a single user. That half is
enforced by the double: every read and write through `repo.scoped(userId)` is filtered and
stamped, and an unscoped operation throws with the table and operation named. The worker tick
is the one legitimate exception — `run-jobs` claims from the queue across all users — so it
goes through `service()`, which is counted and assertable with
`expect(repo.serviceCalls).toBe(0)` from any request-path test. Read that exception as design
intent rather than as a description of the deployment, because the cross-user service-role
caller it was written for is precisely the caller `identify()` rejects: the gate in
`supabase/functions/integrations/index.ts` runs ahead of `run-jobs` too and wants a token
that resolves to a real end user, so a service-role tick gets a 401. Today the only thing
that reaches the tick is a trader's own browser polling while the page is open. The assertion
is still worth keeping — the unscoped reach has to end at the queue before any scheduled
caller could be let in.

The TypeScript side of that is `tests/security/**`, three files with three different jobs.
`tenancy.test.ts` reads `supabase/migrations/0008_integrations.sql` as text, which is the only
way to assert that a policy exists on every table and _only_ where intended without a database
to run it against. `tenancy-boundary.test.ts` takes the other half — that the application layer
never asks for another trader's rows and refuses to write across tenants — at the seam where
the service-role key means nothing else is watching. `connector-pairing.test.ts` covers the
surface the MetaTrader connector authenticates through, and is worth reading for what a tenancy
assertion has to establish past the refusal itself: that another trader's row and a row that
does not exist are refused _identically_ — a connection id when minting a pairing code, a device
id when revoking one — because a distinguishable "not yours" is an existence oracle over other
traders' devices; that a refusal leaves no row behind and touches nothing of the other trader's;
that the code is persisted only as a digest and reaches no log line, asserted by stringifying
the stored row and requiring the plaintext not to appear anywhere in it; and that revoking is a
revocation rather than a delete, and idempotent, so a second call does not rewrite when the
first one happened.

That file also carries the one assertion rule 3.1 makes impossible to write the obvious way.
`sha256Hex` exists twice — in `repo/connector.ts` and in `connector/shared.ts` — because the
second is not importable from the first, so a test cannot load both copies and compare their
output. It closes that in two moves instead: the importable copy is pinned against the published
FIPS 180-4 vectors, and the other copy is read off disk as text with the two function
declarations required to be identical character for character. Byte equality with a copy that is
itself pinned to the standard is the stronger form anyway — equal digests over a handful of
inputs would survive a divergence in the encoding, the padding or the case, and this does not.
The guard the pairing test needs for that to mean anything is the one worth copying if the
pattern is ever reused: a test asserting two extracted strings are equal passes vacuously on
`"" === ""` the moment a rename makes the extraction find nothing, so a separate assertion
requires each extraction to have found a declaration at all.

## Writing a test for a new provider adapter

Start from `bun:test` and the doubles. Import paths are relative and carry the `.ts`
extension — there is no path alias for `tests/`, because `bun test` resolves `paths` from
the root `tsconfig.json` rather than from `tsconfig.tests.json`, so an alias would
type-check and then fail at runtime with "Cannot find module".

```ts
import { describe, expect, test } from "bun:test";
import { testContext } from "../../support/index.ts";
```

`testContext()` returns the four doubles already wired together — transport, clock, limiter,
logger — with the limiter given the clock so its acquisitions are timestamped in the same
virtual time as the transport's retries. Tests needing only one or two import the concrete
module instead (`../support/clock.ts`, `../support/repo.ts`); either is fine.

Script the provider's responses with `FakeTransport` and never touch the network. This is not
about speed or CI hygiene. An adapter that reaches for global `fetch` cannot be handed a
scripted response at all, and the moment that is true its error handling, its retry ladder and
its request signing are all untestable — there is no way to make a real endpoint return a 429
with a `Retry-After` of 2, a truncated body, or a 200 whose `avgPrice` is `"0.00"`, and those
are precisely the paths that break in production. Rule 3.1 exists to keep that door shut.

Two levels are available, answering different questions. `fakeTransport()` stands in for the
injected `fetchJson`-style transport, where a response is already parsed and a failure is
already an `IntegrationError`; use it to ask whether the adapter signed correctly, paged until
done, and mapped the payload. `fakeFetch()` stands in for the global `fetch` the _real_
transport is built over, where a response is a status, a header bag and a string that may not
be JSON at all; use it for the transport and the retry ladder, via `replyTruncated`,
`replyEmpty`, `replyRateLimited`, `replyNetworkError` and `replyTimeout`. Both throw on an
unscripted request, naming the method, the URL and everything that _was_ queued — returning an
empty body instead would move the failure ten lines into the adapter, where it reads as a
mapping bug.

Use `fakeClock()` rather than `Date.now` and `setTimeout`. Its `sleeps` array is the assertion
surface for a backoff schedule — `expect(clock.sleeps).toEqual([250, 500, 1000])` — which
matters because a ladder that quietly collapsed to three immediate attempts would still
satisfy a test checking only "it eventually succeeded", and would then hammer a provider until
the key was banned. In the default `auto` mode a sleep resolves immediately and jumps virtual
time forward, so four retries with a two-minute ladder finish in microseconds; `manual` mode
plus `await clock.advance(ms)` covers the one case `auto` cannot express, where two overlapping
waits must be observed finishing in a particular order. A negative or non-finite duration
throws rather than being treated as zero, because that is what a backoff computed from a
malformed `Retry-After` looks like.

Use `inMemoryRepo()` rather than a database, and finish by checking the doubles were fully
used:

```ts
transport.assertDrained(); // nothing left queued — a pagination loop that stopped early
transport.assertAllRoutesUsed(); // every route answered something
```

`routeUses(match)` gives the per-route count for a narrower assertion. A scripted route that
was never requested almost always means the test is asserting on a code path it never reached:
either the call it stood in for was never made, or an earlier `on()` with an overlapping
matcher swallowed it and has been silently inert ever since. Nothing else in the double
notices, and `requestsMatching()` cannot — it counts requests matching a matcher, not requests
that particular route answered.

## The rules, and why each one exists

**Never assert on a real network call.** A test that reaches a provider is not a test: it
fails when the provider is slow, passes when the provider is broken in a way the fixture
would have caught, and cannot script the failure paths at all. It also cannot run in CI
without live credentials, which means it stops running. Script the response instead.

**Never seed `provider_sync_jobs.locked_until` as epoch milliseconds.** The column is a
Postgres `timestamptz`; `sync/jobs.ts` writes `new Date(...).toISOString()` and
`repo/db.ts` sends that over the wire, so a number is a representation production never
uses. The double throws on one deliberately, and the history is the argument: an earlier
version stored epoch milliseconds and gated on `typeof === "number"`, so every ISO value
the engine actually writes fell through to `0` — read as "the lease expired at the epoch",
i.e. claimable immediately. The backoff ladder was therefore not enforced in tests at all;
a job whose retry had been pushed twenty minutes out came straight back on the next tick
and every lease-expiry assertion passed for the wrong reason. A double that models a
representation production does not use is at its most dangerous when it is green about the
property under test. An unparseable string throws for the same reason, rather than
defaulting to "expired"; `null` or absent is a job that was never leased, which is
claimable and not an error. In practice, seed through `TABLES`/`JOB_COLUMNS` and compare
against exact ISO strings, as `tests/sync/jobs.test.ts` does.

**Prefer one row per tenant in tenancy fixtures.** Both `seedTwoTenants()` in
`tests/support/repo.ts` and the seed block in `tests/sql/rls.sql` give Alice and Bob
exactly one row each, and use the same four UUIDs so that a failure in one layer can be
read against the other layer's output. With one row apiece every assertion is `= 1`, so a
policy that leaks reads as 2 and a policy that over-blocks reads as 0, and the two
failures are distinguishable at a glance. A fixture with three and four rows would collapse
both into "the number is wrong". Test the over-block direction explicitly too — a policy
tight enough to fail a tenant's read of her _own_ row is not secure, it is broken.

**When a double and production disagree, change the double.** The double exists to stand
in for production, so a divergence is resolved by moving it towards production, never by
adjusting production to suit the double and never by leaving the two apart with a comment.
The direction of the error is what makes this non-negotiable: a double that is more
generous than production — one more retry attempt, a lease that reads as expired, a table
name the engine no longer writes — keeps the whole suite green while the deployed code
fails. That is why the double imports `JOB_BACKOFF`, `TABLES` and `CONFLICT_KEYS` from the
engine rather than restating them, and why the `locked_until` mismatch above was fixed in
the double rather than pinned as a known difference.

## Known reds and known limitations

The standing convention: when a test fails because the production behaviour is genuinely
wrong, the test is left failing and reported. It is not deleted, not skipped, and above all
its expectation is not loosened to make the run green. A loosened expectation is worse than
a red one, because a red is a bug someone is looking at and a loosened assertion is a bug
that is now permanently silent — the suite will report success over that behaviour forever,
including after somebody makes it worse.

Where the broken code is out of scope to change, the second-best form is used instead: the
current wrong behaviour is asserted exactly as it is, the test name and a comment say
plainly that this is a description and not an endorsement, and the limitation is recorded
here. Pinning it that way still fails if the behaviour drifts, which is the property a
loosened assertion gives up. There are, at the time of writing, no failing or skipped tests
in `bun test tests`; the three entries below are pinned gaps in `supabase/functions/broker/shared.ts`,
the legacy broker function that is explicitly not being rewritten, all covered in
`tests/functions/broker/shared.test.ts`.

**`netPnl` rounds an exact half penny down, not up.** `Math.round(1.005 * 100) / 100` is
`1`, because `1.005` has no exact binary representation and `1.005 * 100` evaluates to
`100.49999999999999`. The scale-round-unscale idiom is therefore half-up in intent and
half-down in fact, on whichever values fall the wrong side of the representation. The error
is bounded at one penny per trade and does not accumulate, because each trade is rounded
independently from unrounded inputs rather than from a running total. It is recorded here so
that the general provider platform does not copy the idiom without knowing what it does.

**`syncWindow` does not clamp an inverted window.** A clock skewed forward on the
provider's side, or a `last_synced_at` hand-edited in the SQL editor, can leave the last
sync ahead of now. The resulting window has `from` after `to`, and an inverted window
returns no deals at all — which reads downstream as "this account has stopped trading"
rather than as an error. The test asserts the inversion, which is what makes the gap
visible.

**`toNumber` coerces a boolean.** `Number(true)` is `1`, so a provider sending `true` where
a price was expected books a trade at a price of one. Narrow, but real. Note that the test
covering it is named for the behaviour that _should_ hold while asserting the behaviour that
does — worth renaming when the underlying function is next touched.
