# Sprint 03 — local browser acceptance (FFB-005 / FFB-053 / FFR-002 / FFR-038)

**This is local acceptance. It is not Staging acceptance and it is not Supabase.** It proves
the browser flows against the real schema (migrations 0001–0022), real RLS, the real
`confirm_strategy_version` RPC and the real 0022 backtest gate, served by a real
PostgREST 12.2.3. Everything else is a labelled local mock:

| Piece                                              | What runs                                                                                                                                                          | Real or mock                          |
| -------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------- |
| `/rest/v1/*`                                       | PostgREST 12.2.3 → local Postgres 17 with all migrations                                                                                                           | **Real** (schema, RLS, triggers, RPC) |
| `/auth/v1/*`                                       | `stack.mjs`: password sign-in for users in `auth.users`, HS256 JWTs                                                                                                | **Mock** (no GoTrue)                  |
| `/functions/v1/market-data`                        | deterministic synthetic candles, `sourceLabel` "LOCAL MOCK …"                                                                                                      | **Mock**                              |
| `/functions/v1/strategy-interpret`, `chart-vision` | canned _model tool output_, then the **real** `asInterpretation` / `asDraft` narrowing from `supabase/functions/*/shared.ts`; model named `LOCAL-MOCK-interpreter` | **Mock model**, real narrowing        |
| `auth.users`, `storage.*` platform objects         | `supabase_shim.sql`                                                                                                                                                | Shim                                  |

No model API was called and no hosted service was touched. A pass here is **not** evidence
that the deployed Edge Functions, hosted Auth or Staging behave the same.

## Journeys

| Script         | Covers                                                                                                                                                                                                                                                                                                                                                     |
| -------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `journeyA.cjs` | Describe your strategy (interpreter unconfigured → keyword parser, labelled "not AI"); targeted questions with reasons; "I don't know" with its consequence; review; dispositions; attestation; durable confirmation (hash of stored definition); original text and provenance stored; backtest of the confirmed version carries the confirmed limitations |
| `journeyB.cjs` | Build with blocks: six steps, AND/OR groups, mode switch loses nothing, exits/risk stored; backtest risk precedence (strategy → typed override kept across strategy switch → reset)                                                                                                                                                                        |
| `journeyC.cjs` | Model-assisted reading (mock) with attachments: byte-sniffed allowlist (PDF renamed .png refused), chart/text conflict asked, model-supplied number surfaced for acceptance, nothing confirmed by the model; chart-first start                                                                                                                             |
| `journeyD.cjs` | Onboarding at 390px: injected preferences-save failure is shown in place, nothing marked complete, retry completes with exactly the answers; starting balance stays unset; builder usable without a broker                                                                                                                                                 |
| `journeyE.cjs` | Settings preferences: strict read with retry, interest ≠ support, unset balance, dirty state, save failure + retry; backtest form under a delayed profile read never overwrites a typed value                                                                                                                                                              |
| `journeyF.cjs` | No bypass: direct route blocked; forged insert with the trader's JWT refused by the 0022 gate (with a control that the identical request succeeds once confirmed); stale review, bad disposition, direct table write, cross-tenant RPC/insert all refused                                                                                                  |
| `journeyG.cjs` | 390px layouts without horizontal overflow; keyboard reachability and `aria-current`                                                                                                                                                                                                                                                                        |
| `journeyH.cjs` | FFB-053 remaining checks: explicit page-reload persistence of markets/styles/risk; preferences user-scoped (another tenant can neither read nor change them); market interest enables no instrument; CSV import regression (exact rows, this user only, file values; duplicate re-import detected and left out)                                            |

Each journey writes `evidence/<journey>.json` and screenshots (git-ignored).

## Running

See `run.sh`. Prerequisites: a local Postgres superuser connection (`PGHOST`/`PGPORT`/`PGUSER`),
a PostgREST 12.2.x binary, Node 22+, and Playwright with Chromium resolvable through
`NODE_PATH`. The JWT secret in `postgrest.conf` / `stack.mjs` is a fixed local value and is
not a secret of any environment.
