# SPR-06 / SPR-07 — Quantitative reliability and reproducible backtesting

**Scope:** FFB-007 to FFB-013.
**Branch:** `ccr-3406d4c6-7ca5we-quant-reliability`. It is stacked on PR #30 (`ccr-3406d4c6-7ca5we-strategy-builder-v1`).
**Status:** implemented; verified locally and in CI. Vercel builds an automatic **Preview** of each pushed head (see the evidence ledger). There is **no Staging or Production deployment** of this work, no hosted migration, and no Staging or Production acceptance. This branch adds no migrations.

## What changed

| Item    | Summary                                                                                                                                                     | Method doc                       |
| ------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------- |
| FFB-009 | Explicit instrument registry ir-1; currency-correct contract sizing sz-1; indicative labelling when that is not possible; no name inference for money       | `instrument-contracts.md`        |
| FFB-010 | User cost overrides end to end; cost model cm-1 with units, sources and bounds; financing stated as not modelled; the comparison separates cost differences | `costs-and-fill-model.md`        |
| FFB-011 | Fill model fm-1, every rule asserted on crafted bars; exit reason, size and costs per trade                                                                 | `costs-and-fill-model.md`        |
| FFB-007 | Run manifest rm-1, input fingerprint cf-1, retention stated per run; "Verify reproducibility" for personal runs; chart fingerprint check for server runs    | `provenance-and-data-quality.md` |
| FFB-008 | Data-quality record dq-1 (closure vs missing vs flat vs no volume), propagated to the manifest and report                                                   | `provenance-and-data-quality.md` |
| FFB-012 | Metric audit ma-1; every view renders through it; no stand-in numbers, NaN or Infinity shown; no profitability claims                                       | `metrics-methodology.md`         |
| FFB-013 | Stress suite st-1 as engine re-runs on the exact evaluated bars; the composite robustness score was withdrawn                                               | `stress-methodology.md`          |

**Engine 1.5.0.** A run with no account and no stress variant produces exactly the trades and metrics that 1.4.0 did; only `diagnostics` gained fields. Two engine behaviours did change:

- an instrument with no cost defaults is now refused unless the trader states its spread and slippage;
- the notes now say when money is indicative.

**Architecture.**

- There is one TypeScript Quant Engine.
- No new provider, paid service or migration was added.
- No AI calculation was added.
- There is no order-writing capability.

## Decisions

1. **Diagnostics jsonb rather than a migration.** Every new record fits the existing `backtests.diagnostics` column. The per-trade details sit there too, rather than in new `backtest_trades` columns. This keeps the branch free of hosted-migration dependencies.
2. **Default account currency is USD, recorded as `default`.** An unknowable account is not guessed silently; the source is shown everywhere.
3. **USDT ≠ USD.** Crypto on a USD account is indicative until the trader picks USDT or supplies a rate.
4. **Server bars are not retained.** No retention or redistribution right is established. The fingerprint detects provider revisions, and the UI never presents a re-fetch as the evaluated input.
5. **Stress requires exact reproduction.** If the bars or the baseline do not reproduce, the scenarios are unavailable rather than computed against something else.

## Verification — evidence ledger (reconciled 30 Nov 2026)

Each row names exactly where the evidence comes from. Local results and CI results are not mixed.

### CI (GitHub Actions; counts copied from the job logs)

| Head     | Run         | Result     | Notes                                                                                                                                                |
| -------- | ----------- | ---------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| a8046f8  | 45879922715 | **failed** | WebKit stored-run check 4/7. This exposed the sign-in double-navigation bug (below).                                                                 |
| 2a15369  | 45881500810 | green      | First green head after the fix.                                                                                                                      |
| 8cc289e  | 45882579490 | green      | Docs-only head. Unit tests: 2,368 pass, 22 skip, 0 fail (2,390 tests in 111 files).                                                                  |
| 8450a66  | 45992003121 | green      | PR #30 code integrated into this branch's history; PR #30 itself remains open/Draft/unmerged.                                                        |
| 44baddd  | 45993733215 | green      | Last completed green documentation-only checkpoint; same code/test results.                                                                          |
| ceef3138 | 46419160522 | not green  | Unit, type, edge and build steps passed; quality gate failed on Prettier in four Markdown files. Local-Supabase job was still running at last check. |
| bf7d044  | 46418143831 | cancelled  | Documentation-only head; run cancelled after supersession by a newer docs-only commit.                                                               |

The green code heads 8cc289e and 8450a66 plus the last completed green documentation-only checkpoint 44baddd show the same per-check results. The subsequent docs-only head ceef3138 was tested in run 46419160522: the unit/type/edge/build steps passed, but the quality gate failed because Prettier found formatting differences in `instrument-contracts.md`, `proposed-notion-updates.md`, `spr-06-07-record.md` and `traceability-matrix.md`. The local-Supabase job was still running at the last check. Do not infer a green result for ceef3138. This note is a dated checkpoint; use the live PR #31 page for any later head/run status:

| Check                                 | Result                                                                           |
| ------------------------------------- | -------------------------------------------------------------------------------- |
| Unit and integration tests            | 2,368 pass, 22 skip, 0 fail                                                      |
| Quality gate                          | ESLint 274/274; check:tests 51/51                                                |
| Real Auth and two-user RLS tests      | 20 pass, 0 fail                                                                  |
| Rollback parity                       | 4/4 PASS (confirmation at 0021, evidence at 0020, lineage at 0022, spec at 0023) |
| Chromium research workspace           | 34/34                                                                            |
| Chromium strategy builder             | 13/13                                                                            |
| Firefox + WebKit smoke                | 12/12                                                                            |
| Stored-run report, compare and stress | 7/7 in each of Chromium, Firefox and WebKit                                      |
| Mocked personal data                  | 19/19                                                                            |

**SQL suites in CI are recorded as they ran:**

- Passed: `evidence_immutability`, `fk_indexes`, `function_privileges`, `parent_ownership`, `rls`, `rls_core`, `strategy_spec`, `version_confirmation`, `version_lineage`.
- Known environment differences, **not passes**:
  - `advisor_hardening`: §3D's event trigger is skipped for the reserved role `authenticated`.
  - `ensure_rls`: §3 is not run because local Postgres is not a superuser; §1–§2 passed.
- `parent_ownership_migration` is **not run**: it needs a database at migration 0015.
- The four rollback-parity suites are not run in the main pass and do run in the parity step (4/4 PASS).

### Local only (this workstation; not CI)

- `bun test tests` with the local Supabase environment loaded: 2,386 pass, 0 fail. Environment-dependent tests skip in CI and run locally, so this count is higher than CI's 2,368 and is not comparable to it.
- 109 new tests across 8 new files: instruments 29, costs 9, fill model 23, data quality 7, fingerprint 6, metric audit 17, run verification 5, stress 13.
- Real Auth/RLS 20/20 on a freshly seeded stack. A first run failed 2 tests because earlier journeys had left extra strategies behind; this is order-dependent local state, not a code defect.
- Chromium:
  - research workspace 34/34;
  - stored-run report 7/7;
  - strategy builder 13/13;
  - smoke 6/6;
  - mocked personal data 19/19.

### What the browser tests do and do not prove

- **The stored-run checks use synthetic runs.** `seed-stored-runs.ts` replays the saved version on **synthetic EUR/USD bars** and stores the result through user A's own token. No external market-data provider was called; the local stack has no market-data function.
- The chart's "matches the evaluated input" and "changed" states, and the stress suite on real provider data, are **unit-tested only**. In the browser, only their unavailable paths were exercised.

### Deployments (Vercel)

| Deployment                         | Target     | State | Recorded source                                                    |
| ---------------------------------- | ---------- | ----- | ------------------------------------------------------------------ |
| `dpl_7ArsHLGGRcd22Jh5PVw24C4S86JN` | Preview    | READY | `ccr-3406d4c6-7ca5we-quant-reliability` @ 8cc289e                  |
| `dpl_GLNQFPrbWL27qwaJ2RDjb9NmAVQ9` | Preview    | READY | same branch @ 8450a66 (current head)                               |
| `dpl_ESLLkErotrNjRUFUNsqYeR9mVGcS` | Preview    | READY | PR #30 branch @ 86c1a91                                            |
| Latest Production                  | production | READY | `main` @ ce6fd36 (merge of PR #11); **does not contain this work** |

The SHAs are the ones Vercel records as each deployment's Git source. The Preview's runtime configuration (which Supabase project it points at) was not inspected, so no hosted-behaviour claim is made. **No Staging deployment, Production deployment or hosted migration of this work exists.**

### Defect found by CI and fixed

On the first head (a8046f8), WebKit's stored-run check failed 4/7: a second navigation to /dashboard after sign-in interrupted the next page load. The cause was in the product, not the test:

1. The SIGNED_IN listener can deliver the user before `signInWithPassword` resolves.
2. Both the effect and the submit handler then navigated.

`leaveOnce()` (`src/lib/auth/authRedirect.ts`, unit-tested) makes every exit from the sign-in screen once-only.

**Present on PR #30** at head 86c1a911335f61d71e13920606260a0c1823f6f9, and inherited by PR #31. CI on #30 (run 45991982048) passed: unit 2,253 pass / 22 skip, Auth/RLS 20/20, research workspace 34/34, Strategy Builder 13/13, Firefox/WebKit smoke 12/12, rollback parity 4/4 and mocked regression 19/19. The #30 code head was integrated into the #31 branch's commit history at 8450a66; this does **not** mean the GitHub PR #30 was merged. PR #30 remains open/Draft/unmerged. `leaveOnce()` is already present on its current branch; no port remains outstanding.

## Limitations

- **FFB-009 registry boundary.** The IR-1 allow-list delivered here contains 12 FX pairs plus BTCUSDT and ETHUSDT spot. It does not add metals, indices, equities or perpetuals to that generic backtest registry, and its conventions were not reconciled against a live broker or exchange calculator. This is a boundary of FFB-009/SPR-06/07 only, not a product-scope exclusion: approved MAVI MVP still requires EURUSD, XAUUSD and XAGUSD, with gold and silver mandatory first-release instruments. MAVI has a separate source-aware instrument/typed-measure contract under FFB-105 onward.
- **Swap and funding are not modelled.** Personal runs have no cost inputs yet.
- **Server runs keep no evaluated bars.** Their reproducibility depends on the provider; a mismatch is detected and disclosed.
- **No local market-data function.** The chart's "identical" and "changed" states, the server stress suite on real data and the live service path are unit-tested only. In the browser, only the unavailable paths were exercised.
- **The DNA consistency /100 score remains** (outside this scope); a review is proposed. Session breakdowns have no minimum-sample policy (AC-010.6).
- **IndexedDB is not encrypted.** Personal datasets are protected only by the app's owner filter on the device.

## Release dependencies

- The 0016–0024 migration stack from the parent branches must reach an environment before this code does.
- This branch adds no migration.
