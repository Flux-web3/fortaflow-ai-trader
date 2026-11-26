# SPR-06 / SPR-07 — Quantitative reliability and reproducible backtesting

**Scope:** FFB-007 to FFB-013.
**Branch:** `ccr-3406d4c6-7ca5we-quant-reliability`. It is stacked on PR #30 (`ccr-3406d4c6-7ca5we-strategy-builder-v1`).
**Status:** implemented and verified locally. **Not deployed.** There are no migrations, nothing hosted was changed, and there is no Staging or Production acceptance.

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

## Verification (local)

**Unit and integration tests**

- `bun test tests`: 2,366 pass, 0 fail, 22 skip.
- 109 new tests across 8 new files: instruments 29, costs 9, fill model 23, data quality 7, fingerprint 6, metric audit 17, run verification 5, stress 13.
- Config-schema tests updated.

**Static gates**

- `typecheck`, `check:edge` and `build` pass.
- Quality gate passes against the parent: ESLint 274/274, check:tests 51/51, changed files clean.

**Local Supabase**

- Real Auth and RLS tests pass 20/20 on a freshly seeded stack. A first run failed 2 tests because earlier journeys had added strategies; this is order-dependent state, not a defect.
- SQL suites: unchanged results, including the 2 documented environment differences. The parity suites do not apply (no migrations).

**Browser, Chromium, real auth, no interception**

| Journey                                            | Result |
| -------------------------------------------------- | ------ |
| research-workspace (including new 21a, 23 and 24a) | 34/34  |
| stored-run-report (new)                            | 7/7    |
| strategy-builder                                   | 13/13  |
| cross-browser smoke                                | 6/6    |
| personal-data (mocked)                             | 19/19  |

**CI** (GitHub Actions, head 2a15369, run 45881500810), all checks green, confirmed from the job log:

- tests, types, edge, build and quality gate;
- migrations, Auth/RLS 20/20, SQL suites and rollback parity;
- Chromium research workspace 34/34 and strategy builder 13/13;
- Firefox/WebKit smoke 12/12;
- stored-run report 7/7 in each of Chromium, Firefox and WebKit;
- mocked personal data 19/19.

**Defect found by CI and fixed.** On the first head (a8046f8), WebKit's stored-run check failed 4/7: a second navigation to /dashboard after sign-in interrupted the next page load. The cause was in the product, not the test. The SIGNED_IN listener can deliver the user before `signInWithPassword` resolves, so both the effect and the submit handler navigated. `leaveOnce()` (src/lib/auth/authRedirect.ts, unit-tested) makes every exit from the sign-in screen once-only. The same code is on PR #30's branch, so #30 has the same latent race; this fix should be carried there.

## Limitations

- **Contract specifications are conventions and published venue filters.** They were not reconciled against a live broker or exchange calculator. Metals, indices, equities, perpetuals and MAVI instruments are not in the registry.
- **Swap and funding are not modelled.** Personal runs have no cost inputs yet.
- **Server runs keep no evaluated bars.** Their reproducibility depends on the provider; a mismatch is detected and disclosed.
- **No local market-data function.** The chart's "identical" and "changed" states, the server stress suite on real data and the live service path are unit-tested only. In the browser, only the unavailable paths were exercised.
- **The DNA consistency /100 score remains** (outside this scope); a review is proposed. Session breakdowns have no minimum-sample policy (AC-010.6).
- **IndexedDB is not encrypted.** Personal datasets are protected only by the app's owner filter on the device.

## Release dependencies

- The 0016–0024 migration stack from the parent branches must reach an environment before this code does.
- This branch adds no migration.
