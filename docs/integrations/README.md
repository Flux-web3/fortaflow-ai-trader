# Integration layer

How FortaFlow reads a trader's account history out of somebody else's system. The layer covers
MetaTrader 4 and 5 through a hosted bridge, and five centralised exchanges — Binance, Bybit, OKX,
Coinbase Advanced Trade and Kraken Spot. Every provider sits behind one adapter seam and is
selected from a registry, so the code that computes a trader's P&L has never heard of Binance:
adding a provider costs one directory and one line in `providers/index.ts` rather than a change to
core trading logic. It is read-only throughout, and that is enforced by the type system and by
tests rather than promised in a document.

These nine documents are the reference. This file is only the way in. Where this README and one of
the nine disagree, the specialised document wins.

## Start here

Four routes, depending on why you opened this directory. Each is an order, not a set.

**I am adding a new provider**

1. [`adding-a-provider.md`](./adding-a-provider.md) — the walkthrough, in the order the work
   actually happens: declare capabilities, signing, mappings, adapter, registration, tests.
2. [`architecture.md`](./architecture.md) — the seam you are writing against, and the rules about
   what may touch the runtime. Read this before you write the adapter, not after it fails a check.
3. [`exchanges.md`](./exchanges.md) if it is an exchange, or [`metatrader.md`](./metatrader.md) if
   it is a bridge. §2 of the exchanges document is the antidote to assuming five REST APIs are five
   spellings of the same integration.
4. [`testing.md`](./testing.md) — specifically the section on writing a test for a new adapter, and
   the rules enforced by test rather than by review.

A new provider id is written onto persisted rows and may never change afterwards, so check
[`schema.md`](./schema.md) on enumerated types and the frozen contract before you settle on one.

**I am debugging a sync that imported nothing**

Establish first that anything ran at all. Nothing schedules the queue in this deployment — the
2.5-second poll in `src/components/integrations/queries.ts` advances it, and only while a trader has
the page open — so a job abandoned when somebody closed the tab is still sitting at `queued`, and
"imported nothing" means "nothing ran" rather than a cursor or a mapping being wrong.

1. [`sync.md`](./sync.md) — how the cursor decides between incremental and backfill, the job lease,
   and the two retry layers. A sync that reports success and imports nothing is usually a cursor
   or a horizon, not a bug in a mapping.
2. [`schema.md`](./schema.md) — `provider_sync_jobs`, `provider_sync_cursors` and the queue's two
   SQL functions, so you can read the actual rows rather than reason about them.
3. [`testing.md`](./testing.md) — how to reproduce it deterministically against the in-memory
   repository instead of against a live venue.

If the hole is provider-specific, the history horizon sections in [`exchanges.md`](./exchanges.md)
and the failure modes section in [`metatrader.md`](./metatrader.md) are where a silent gap is
documented.

**I am reviewing this for security**

1. [`security.md`](./security.md) — the whole document. Access tiers, least privilege, envelope
   encryption, key rotation, tenant isolation, redaction, and an explicit section on what none of
   it protects against.
2. [`schema.md`](./schema.md) — the Row Level Security sections, including why every synced table
   is read-only to the browser and why `provider_credentials` carries no policy at all.
3. [`decisions.md`](./decisions.md) §2 — why read-only is enforced rather than intended, and why it
   is not the same rule as "no POST".
4. [`testing.md`](./testing.md) — the RLS test is SQL and is run by hand, not by `bun test`. Know
   that before you treat a green suite as proof that the policies exist.

**I am new to the codebase**

1. [`architecture.md`](./architecture.md) — the map, the one rule, and one sync followed end to end.
2. [`decisions.md`](./decisions.md) — the two cross-cutting decisions that explain why the tree
   looks like this, including why a second schema exists beside the legacy `broker_*` one.
3. [`schema.md`](./schema.md) — the tables everything else is written against.
4. [`metatrader.md`](./metatrader.md) — the most fully worked-through provider, so it is the
   most useful concrete example.

## The nine documents

| Document                                           | What it covers                                                                                                                                                                                                                                                                                                            | Mostly for                                                                                  |
| -------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| [`architecture.md`](./architecture.md)             | The map: the one rule that nothing above the adapter seam names a provider in a conditional, the layers, the seam itself, one sync end to end, the two retry layers, rate limiting, error shaping, which three files may touch the runtime, and a file map.                                                               | Everyone, first                                                                             |
| [`decisions.md`](./decisions.md)                   | The two decisions no single component owns: why the `provider_*` schema coexists with the legacy `broker_*` schema from migration 0006 and how that one retires, and read-only as an enforced property.                                                                                                                   | Reviewers, and anyone questioning a structural choice                                       |
| [`schema.md`](./schema.md)                         | Migration `0008_integrations.sql` in full: the frozen contract, the enums, the eleven `provider_*` tables, the money and timestamp conventions, `raw`, per-table RLS posture, indexes, the queue's two functions, and the `repo/db.ts` boundary.                                                                          | Anyone writing a query, a migration or an assertion                                         |
| [`security.md`](./security.md)                     | Credential and tenancy posture: three access tiers with only READ implemented, asking for less then checking what was granted, sealing credentials before Postgres sees them, `key_version` and rotation, RLS with no policy, what happens to a secret in the browser, redaction, and the residual risks.                 | Reviewers, and anyone touching crypto, errors, the migration or the credential form         |
| [`sync.md`](./sync.md)                             | The engine: two kinds of sync and how the cursor chooses, why running one twice cannot duplicate trades, the job lease and its fence invariant, job-level versus request-level retry, dead-lettering, reconciliation and its six findings, per-connection isolation, and the testability constraints that shape the code. | Anyone debugging an import or changing the queue                                            |
| [`mt-managed-gateway.md`](./mt-managed-gateway.md) | FFB-134: FortaFlow-managed MT5 sync, nothing installed by the customer. Architecture, Wine vs Windows, security, sync semantics, freemium limits, cost, and what is and is not proven.                                                                                                                                    | Anyone working on MetaTrader; supersedes the customer-installed connector for new customers |
| [`metatrader.md`](./metatrader.md)                 | Why there is no MetaTrader API and everything that follows: the hosted bridge chosen and the three options rejected, the credential model, the investor password, what is readable, MT4 versus MT5, provisioning states, per-account cost and CPU-credit budgets, and the failure modes a trader will actually hit.       | Anyone working on MetaTrader, or on cost                                                    |
| [`exchanges.md`](./exchanges.md)                   | The five exchanges: an honest per-provider status table, then a comparison of where they genuinely differ, then per venue the authentication scheme, what a read-only key needs in the venue's own words, segments, rate-limit model, pagination, history horizon and the quirks that made a mapping non-obvious.         | Anyone implementing or debugging an exchange adapter                                        |
| [`adding-a-provider.md`](./adding-a-provider.md)   | The six steps for the next provider, why the adapter factory must be synchronous and must not touch the network, what registration involves, the position already taken on OAuth, and a closing checklist.                                                                                                                | Anyone adding a provider                                                                    |
| [`testing.md`](./testing.md)                       | How the suite is split and why: `bun test tests` plus two separate type-checks, the SQL test that runs by hand, what each layer catches alone, how to test a new adapter, the rules enforced by test rather than review, and the known reds.                                                                              | Anyone writing or fixing a test                                                             |

## Code map

The layer is one Supabase Edge Function at `supabase/functions/integrations/`.

| Path         | What lives there                                                                                                                                                                                                 |
| ------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `index.ts`   | The entry point: routing, JWT identity, CORS, error shaping.                                                                                                                                                     |
| `runtime.ts` | The composition root. The one place a connection, its decrypted credential, a provider adapter and the repository are held at once, and the tenancy boundary every connection-addressed action resolves through. |
| `config.ts`  | Environment, the keyring, and the layer's single real `fetch`.                                                                                                                                                   |
| `core/`      | The seam. `adapter.ts`, the normalised vocabulary in `types.ts`, the capability union in `capabilities.ts`, `http.ts`, `errors.ts` and `crypto.ts`.                                                              |
| `providers/` | One directory per provider — `metatrader/`, `binance/`, `bybit/`, `okx/`, `coinbase/`, `kraken/` — plus `index.ts`, the registry, which validates every descriptor against its adapter.                          |
| `sync/`      | The engine, the job and queue model, leases, backoff, the rate limiter, cursors, reconciliation, and the ports that keep all of it loadable by the test runner.                                                  |
| `repo/`      | The persistence port and its one implementation, with table names and row shapes alongside.                                                                                                                      |
| `actions/`   | The handler behind each route, request-body validation, and the public projections the browser is allowed to receive.                                                                                            |

Only `index.ts`, `config.ts` and `repo/db.ts` may reference `Deno.*`, import `@supabase/supabase-js`
or call global `fetch`. That is enforced by `tests/architecture/testability.test.ts`, which also
enforces the mutation ban described below; [`architecture.md`](./architecture.md) has the reasoning.
The schema is `supabase/migrations/0008_integrations.sql` and the tests are under `tests/`.

## Status and scope

**The layer is read-only.** It places no orders, amends nothing, cancels nothing, and moves no
funds — no withdrawals and no transfers. Withdrawal permission is never requested from any venue:
the connect flow asks for the narrowest access that will work and then checks what was actually
granted. This is not a convention. `readOnly` is typed as the literal `true` rather than as a
boolean, so a provider claiming otherwise is a compile error, and a test reads the source text of
every file in the layer and fails the build where a mutating HTTP verb shares a line with an order,
transfer or withdrawal path. A trader can therefore connect a key with trading rights switched off
and lose nothing.

**Credentials are sealed before they reach Postgres.** Envelope encryption in `core/crypto.ts`,
with a `key_version` on every row so keys can be rotated without a migration. `provider_credentials`
has RLS enabled and no policy at all, so no browser role can read it under any circumstances, and no
code path returns a credential to the browser in any form — including in an error or a log, which
are redacted. [`security.md`](./security.md) is the authority on all of the above, including the
threats it does not address; do not treat the paragraphs here as the specification.

**No provider is live yet.** All seven registrations — MT5, MT4, Binance, Bybit, OKX, Coinbase and
Kraken — are written, listed in `providers/index.ts` and type-clean, so the sync engine can select
any of them. None has been exercised against a live venue account from this deployment. Migration
`0008_integrations.sql` **was applied to the live database on 2026-08-24**, together with `0009` and
`0010`, and the `integrations` function is deployed, so there is now somewhere to store a credential
and a sync cursor — but no end-to-end run against a real venue has been performed, because that needs
a live API key this deployment does not hold. MetaTrader
additionally depends on MetaApi, an external hosted bridge needing an account and a token this
deployment does not provision automatically; `METAAPI_TOKEN` **is** set as of 2026-08-24, so both
MetaTrader descriptors now report `configured: true` — which says a secret is present, not that
anything works, and no live account has been synced through them. Test coverage is uneven: unit
tests cover the MetaTrader and Binance mappers, and the Bybit, OKX, Coinbase and Kraken adapters
have none of their own yet.
[`exchanges.md`](./exchanges.md) §1 is the per-provider truth table and is kept deliberately blunt;
its closing sections list what closes each gap. Nothing in these documents should be read as a
capability claim on its own.

**Nothing schedules the sync queue.** There is no `pg_cron` migration, no `vercel.json` cron and no
workflow in this repository, and one cannot simply be added: `identify()` runs ahead of every action
in `supabase/functions/integrations/index.ts`, `run-jobs` included, and requires a bearer token that
`auth.getUser()` resolves to a real end user — which a service-role JWT is not, so a scheduled call
gets a 401 instead of a tick. The only thing that advances the queue is the poll in
`src/components/integrations/queries.ts`, every 2.5 seconds, while a job is live and the trader has
the page open. A trader's sync therefore stops the moment they close the tab, and jobs left queued or
released sit there indefinitely. §7f of `supabase/README.md` is the authority on this, including what
a fix would have to decide.
