# Integration layer — architecture

How FortaFlow reads a trader's history out of a broker or an exchange, and why it is
built the way it is.

This document is the map. Two companions own things it deliberately does not repeat:

- [`decisions.md`](./decisions.md) §1 — why the new `provider_*` tables coexist with
  the legacy `broker_*` schema from migration 0006, and how the old one retires.
- [`decisions.md`](./decisions.md) §2 — read-only enforcement, including why
  "read-only" is not the same rule as "no POST".
- [`adding-a-provider.md`](./adding-a-provider.md) — the walkthrough for adding the
  seventh provider.

## The one rule

Nothing above the adapter seam contains a provider's name in a conditional.

The sync engine, the Edge Function's routing, the connect form and the analytics are
written against two vocabularies: the normalised types in `core/types.ts` and the
capability union in `core/capabilities.ts`. They ask *"does this provider declare
`positions`?"*, never *"is this Binance?"*. Below the seam, six providers disagree
about pagination, signing, symbol notation, and what the word "trade" means.

That rule is the whole reason for the layout below. It is what makes a new provider
cost one directory and one line in a registry, instead of a change to the code that
computes a trader's P&L.

## Layers

```mermaid
flowchart TB
    subgraph edge["Edge Function — the only runtime-aware files"]
        index["index.ts<br/>routing · JWT identity · CORS · error shaping"]
        config["config.ts<br/>env · the one real fetch · keyring"]
        db["repo/db.ts<br/>supabase-js"]
    end

    subgraph core["core/ — the seam and the vocabulary"]
        adapter["adapter.ts<br/>ProviderAdapter · AdapterContext · ports"]
        http["http.ts<br/>timeout · request retry · parsing"]
        types["types.ts · capabilities.ts · errors.ts · crypto.ts"]
    end

    subgraph engine["sync/ — provider-agnostic orchestration"]
        jobs["jobs.ts · queue, leases, job retry"]
        limiter["limiter.ts · backoff.ts · ports.ts"]
    end

    subgraph provs["providers/ — the only provider-aware code"]
        registry["index.ts · the registry"]
        mt["metatrader/"]
        cex["binance/ bybit/ okx/ coinbase/ kraken/"]
    end

    index --> registry
    index --> config
    index --> engine
    engine --> registry
    registry --> mt & cex
    mt & cex -.implements.-> adapter
    mt & cex --> http
    engine --> db
    core -.no runtime, no network, no database.-> core
```

Read the arrows as "depends on". The one that matters is the one that is missing:
nothing in `core/` or `sync/` points at `providers/*`, and nothing in `providers/*`
points at `sync/`.

## The seam

`core/adapter.ts` holds two types and everything else follows from them.

**`ProviderAdapter`** — two required methods and twelve optional ones. `verify()` and
`listAccounts()` are required because a provider that can do neither is not a
provider. The rest are optional because the providers genuinely differ: MetaTrader has
no deposits endpoint worth the name, Coinbase has no funding payments, Kraken's
positions only mean something on margin. Forcing five adapters to throw "not
supported" from a method the engine was told existed would be worse than admitting the
difference in the type.

Which optional methods are actually optional is not a judgement call. Each entity
capability obliges exactly one method, and `CAPABILITY_METHOD` in `core/adapter.ts` is
that table:

| Declared capability | Obliged method |
| --- | --- |
| `orders` | `fetchOrders` |
| `openOrders` | `fetchOpenOrders` |
| `executions` | `fetchExecutions` |
| `positions` | `fetchPositions` |
| `balances` | `fetchBalances` |
| `transactions`, `deposits`, `withdrawals`, `fundingPayments` | `fetchTransactions` |
| `instruments` | `fetchInstruments` |
| `serverTime` | `serverTime` |
| `permissionIntrospection` | `fetchPermissions` |

Four capabilities share `fetchTransactions` because they are *kinds* within the
`Transaction` union rather than separate endpoints. An adapter that can read only
deposits declares only `deposits` and filters — which is what lets the engine tell a
genuine gap apart from a provider that never had any funding rows.

The six asset-class capabilities (`spot`, `margin`, `futures`, `options`, `forex`,
`cfd`) oblige nothing: they describe which markets the credential reaches, and drive
what the UI offers to sync. `historicalBackfill` and `incrementalSync` are properties
of the same read methods. `realtime` is not implemented by anything in scope.

**`AdapterContext`** — every port an adapter is allowed to depend on, as one object:

| Port | Contract | Why injected |
| --- | --- | --- |
| `transport` | `Transport` | So a test can script a 429 then a 200, and so every request passes one timeout and one limiter |
| `clock` | `ClockLike` | Signatures are timestamped; a test in January 2026 must not stamp rows with real time |
| `limiter` | `LimiterLike` | One budget per provider, shared across concurrent jobs |
| `log` | `LoggerLike` | Structured, and asserted to carry no credential |
| `credentials` | `Credentials` | Decrypted per connection, read via `requireCredential()` |
| `repo` | `ScopedRepo`, optional | Reads and mappings must not need it |
| `signal`, `environment`, `baseUrl`, `jobId` | — | Cancellation, host selection, correlation |

The first five are exactly the five that `tests/support/index.ts`'s `testContext()`
supplies, under the same names, so an adapter test reads
`createAdapter({ ...testContext(), credentials })` and is done. Everything after them
is optional, which is the property that keeps adapter tests cheap: an adapter needing
the database or the environment for its core read path has a design problem, and the
type says so.

## One sync, end to end

```mermaid
sequenceDiagram
    participant W as worker tick (index.ts)
    participant Q as sync/jobs.ts
    participant R as repo (ScopedRepo)
    participant G as providers/index.ts
    participant A as adapter
    participant H as core/http.ts
    participant P as provider

    W->>Q: claim due jobs (lease them)
    Q->>R: cursor(accountId, capability)
    R-->>Q: "1737412800000"
    Q->>G: create(providerId, context)
    G-->>Q: ProviderAdapter
    loop until page.done
        Q->>A: fetchExecutions(account, window)
        A->>H: signed HttpRequest
        H->>H: limiter.acquire(weight)
        H->>P: GET /api/v3/myTrades
        P-->>H: 429 Retry-After: 2
        H->>H: penalise · sleep · retry
        H->>P: GET /api/v3/myTrades
        P-->>H: 200 [...]
        H-->>A: HttpResponse
        A-->>Q: Page<Execution> { items, cursor, done }
        Q->>R: upsert rows on conflict key
        Q->>R: setCursor(...)
    end
    Q->>R: mark job succeeded, release lease
```

Two properties of that loop are worth stating explicitly.

**The adapter owns pagination; the engine owns the loop.** The engine feeds the
previous page's `cursor` into the next `SyncWindow` and never inspects it. That is what
lets one loop serve five pagination styles. `Page.done` is separate from `Page.cursor`
because several providers return a cursor on the final page too, and reading "cursor
present" as "more to come" turns a finished backfill into a loop that asks for the same
empty page until the function's wall clock kills it.

**The cursor advances only after the rows are committed.** Written the other way
round, a failure between the two loses a page silently — and a lost page of executions
is a wrong number on the trader's dashboard, not an empty card.

## Retry happens at two layers, and they are not the same layer

This is the distinction most likely to be collapsed by accident, so:

| | `core/http.ts` | `sync/backoff.ts` + `jobs.ts` |
| --- | --- | --- |
| Unit | one request | one job |
| Question | would another attempt in a second survive? | should this account's sync be tried again later? |
| Attempts | 3, including the first | 6, then dead-letter |
| First wait | 250ms | 30s |
| Ceiling | 10s — it holds the function's wall clock | 6h |
| State | a loop variable | `attempts` on a queue row |

Both exist because they answer different questions. A 502 from a load balancer cycling
a backend clears in under a second, and failing the whole job for it would delay a
backfill by half a minute for nothing. An exchange in a maintenance window will not
clear in ten seconds however many times we ask.

The danger is multiplying them together: three request attempts inside six job
attempts is eighteen requests at a provider that already said stop, which is how a rate
limit becomes a ban. So the request layer is deliberately small, bounded, and never
sleeps past `MAX_RETRY_DELAY_MS` — and when it gives up it carries the provider's full
`Retry-After` on the error, so the job layer can schedule against the real wait instead
of guessing. `nextDelayMs` is shared by both layers with different constants, so there
is one implementation of exponential-backoff-with-jitter in the codebase.

## Rate limiting

One limiter per provider per deployment, not one per job. Two concurrent jobs on the
same exchange share a budget, because the provider counts the key and not the worker.
`core/http.ts` calls `acquire(weight)` *before* sending — a limiter told about a request
after it was issued is a limiter describing the past — and calls `penalise()` on a
refusal whether or not that request is retried, because the ban outlives the attempt and
the next caller through the transport must not walk into it.

Binance and OKX publish per-endpoint weights; `HttpOptions.weightOf` is where an
adapter supplies them. Treating a weight-40 account read as one unit is how a budget
that looked generous is exhausted in a dozen calls.

## Errors

`core/errors.ts` defines one error type, `IntegrationError`, with a `kind` that decides
three separate things: whether the request layer retries, whether the job layer retries,
and which HTTP status the browser gets. Messages are written as sentences for a trader,
because they are rendered — and they are redacted on the way out regardless, so an
adapter that echoed a provider's copy of a request cannot be the reason a key appears in
a browser's network tab.

An error that is *not* an `IntegrationError` is never shown. An unexpected `TypeError`
is our bug, its message describes our internals, and the trader gets a sentence saying
so while the detail goes to the log.

## What may touch the runtime

Exactly three files: `index.ts`, `config.ts`, and `repo/db.ts`. Only they may reference
`Deno.*`, import `@supabase/supabase-js`, or call global `fetch`. There is one call to
the network primitive in the entire layer, in `config.ts`'s `fetchTransport()`.

This is enforced by `tests/architecture/testability.test.ts`, which reads the source
text of every other file in the tree and fails naming `file:line`. It is a test rather
than a tsconfig rule because the type system would only catch it in modules a test
happens to import — so a brand-new adapter reaching for `Deno.env` would be caught only
once somebody wrote a test for it.

The reason is practical, not stylistic: `bun` has no `Deno` global and cannot resolve an
`npm:` specifier, so a single `Deno.env.get()` inside a mapping module makes that module
and everything importing it unloadable by the test runner. That failure does not look
like a rule violation, it looks like the suite being broken, and the cheapest way out of
it is to delete the test.

## Read-only

FortaFlow reads a trader's history and never acts on their account. No order placement,
no amendment, no cancellation, no withdrawal, no transfers. This is what lets a trader
connect a key with trading rights switched off.

How that is enforced — and why "read-only" is not the same rule as "no POST", given that
Kraken's private *reads* are POST-only by design — is [`decisions.md`](./decisions.md)
§2. It is not restated here.

## Persistence

Adapters do not write. The engine writes, through the `Repo` port in `repo/port.ts`,
implemented once in `repo/db.ts`. `Repo.scoped(userId)` binds every query to a trader
and is the only handle the request path gets; `Repo.service(reason)` bypasses RLS for
the queue worker and takes a reason so that the bypass is visible in a review. Table
names and conflict keys live in `repo/tables.ts`.

For why the `provider_*` tables sit beside the legacy `broker_*` schema rather than
replacing it, and how the old one retires, see [`decisions.md`](./decisions.md) §1.

## File map

| Path | Owns |
| --- | --- |
| `core/adapter.ts` | `ProviderAdapter`, `AdapterContext`, the transport port, `CAPABILITY_METHOD` |
| `core/http.ts` | Timeout, request-level retry, `Retry-After`, response parsing |
| `core/types.ts` | The normalised vocabulary: `Execution`, `Order`, `Position`, `Transaction`, … |
| `core/capabilities.ts` | The `Capability` union, `ProviderDescriptor`, the public projection |
| `core/errors.ts` | `IntegrationError`, the kinds, redaction |
| `core/crypto.ts` | Sealing and opening credentials, key rotation |
| `providers/index.ts` | The registry, and validation of every descriptor against its adapter |
| `sync/` | The queue, leases, job-level retry, the rate limiter, the ports |
| `repo/` | The persistence port and its one implementation |
| `config.ts` | Environment, the keyring, the one real `fetch` |
| `index.ts` | Routing, JWT identity, CORS, error shaping |



