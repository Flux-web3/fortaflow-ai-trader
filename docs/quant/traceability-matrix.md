# SPR-06 / SPR-07 requirement → test → evidence matrix

**Evidence levels**

- **U** — unit or integration test (`bun test`).
- **B** — real-auth browser journey against the local Supabase stack, in Chromium.
- **CI** — the same journeys in GitHub Actions; Firefox and WebKit run only there.

**Status**

- **Met** — implemented and evidenced.
- **Partial** — part is implemented; the gap is stated.
- **Not met** — not implemented.

## FFR-007 — Instrument metadata and currency-correct sizing (FFB-009)

| AC            | Implementation                                                                                                                         | Tests / evidence                                                                                           | Status                                                                                                                                                                                                                                                                                                                                          |
| ------------- | -------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 007.1         | Versioned registry ir-1: contract, tick/pip, step, min/max, quote, calendar. Conversion as below.                                      | U `instruments.test.ts` "registry contents"                                                                | Met for the 12 FX pairs and 2 crypto spot pairs in the FFB-009 IR-1 registry. This PR does not add metals, indices or equities to that generic registry. **This does not exclude MAVI from FortaFlow MVP:** the separately approved read-only MAVI MVP requires EURUSD, XAUUSD and XAGUSD under its own source-aware contract (FFB-105 onward). |
| 007.2         | `sizePosition`: stop × contract × conversion                                                                                           | U "worked sizing examples"                                                                                 | Met                                                                                                                                                                                                                                                                                                                                             |
| 007.3         | EURUSD, USDJPY, EURGBP (GBP and USD accounts), BTCUSDT fixtures                                                                        | U                                                                                                          | Met                                                                                                                                                                                                                                                                                                                                             |
| 007.4         | Hand-worked pip-value examples; rounding always down                                                                                   | U                                                                                                          | **Partial:** not reconciled against a live broker or exchange calculator (none reachable or authorised).                                                                                                                                                                                                                                        |
| 007.5 / 007.7 | No name inference; unknown or unavailable → risk-normalised and labelled indicative; unknown instrument without stated costs → refused | U "no specification is inferred", "unknown instrument", "AC-007.7"; B 23 (ETHUSDT indicative → USDT exact) | Met                                                                                                                                                                                                                                                                                                                                             |
| 007.6         | Account currency on every money value; conversion kind, rate, source, `asOf` and pair persisted                                        | U; B stored-run "USD (your choice)"; report money labels                                                   | Met. Inverse-price conversion is timestamped "at each fill"; a fixed rate is dated on the day it was entered.                                                                                                                                                                                                                                   |

## FFR-008 — User-configurable costs (FFB-010)

| AC    | Implementation                                             | Tests / evidence                                           | Status                                                                                                                                                            |
| ----- | ---------------------------------------------------------- | ---------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 008.1 | Spread, slippage and commission on the run form            | B 24a                                                      | **Partial:** swap and funding are not modelled, and this is stated everywhere. Personal runs have no cost inputs yet (they use the defaults, which are recorded). |
| 008.2 | Units, sign, bounds, live and schema validation            | U `costs.test.ts`, `backtestConfig.test.ts`; B 24a         | Met                                                                                                                                                               |
| 008.3 | cm-1 record: value, unit, source, currency, version        | U round-trip through the row mappers and JSON              | Met                                                                                                                                                               |
| 008.4 | The engine uses the same record the report displays        | U; B stored-run panel                                      | Met                                                                                                                                                               |
| 008.5 | The comparison lists cost differences separately           | U "two runs differing only in costs"; B stored-run compare | Met                                                                                                                                                               |
| 008.6 | Form → schema → service → engine → jsonb → reopened report | U round-trip; B 24a and the stored-run report              | Met. The live service path needs the market-data function, which is not available locally.                                                                        |

## FFR-009 — Fill model (FFB-011)

| AC    | Tests / evidence                                                                                             | Status                                                                                 |
| ----- | ------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------- |
| 009.1 | fm-1 rules include bid/ask basis, costs, gaps, precedence, partial fills and sessions; U `fillModel.test.ts` | Met                                                                                    |
| 009.2 | U "determinism"                                                                                              | Met                                                                                    |
| 009.3 | U "same-bar-ambiguity"; exit reason `stop-same-bar-as-target`                                                | Met                                                                                    |
| 009.4 | U "entry-timing", "no lookahead"; the existing MTF and workflow lookahead suites                             | Met                                                                                    |
| 009.5 | `tradeDetails` (exit reason, size, costs); trade log columns; U "trade-level output"                         | Met. Stored in diagnostics; there are no new `backtest_trades` columns (no migration). |

## FFR-006 — Reproducible input and provenance (FFB-007)

| AC    | Implementation                                                                                                                | Tests / evidence                                                          | Status                                                                                                                       |
| ----- | ----------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| 006.1 | Manifest rm-1                                                                                                                 | U `costs.test.ts`, `dataQualityRecord.test.ts`, `runVerification.test.ts` | Met                                                                                                                          |
| 006.2 | Personal runs: the dataset is retained on device and replayable. Server runs: "not retained", disclosed, fingerprint-checked. | U; B 21a "Reproduced exactly"                                             | **Partial:** server runs have no retrievable immutable dataset (no provider retention right). This is disclosed, not hidden. |
| 006.3 | U determinism; `verifyResearchRun`; stress baseline reproduction                                                              | Met                                                                       |
| 006.4 | Stored results never change. The chart says when a re-fetch differs.                                                          | U `inputFingerprint.test.ts`                                              | Met                                                                                                                          |
| 006.5 | Existing 0021 lifecycle (running → complete or failed)                                                                        | Existing SQL suites                                                       | Met (unchanged)                                                                                                              |
| 006.6 | Disclosure in the manifest, report, summary, personal runs and stress page                                                    | B stored-run                                                              | Met                                                                                                                          |
| 006.7 | Chart fingerprint verification (identical, changed or unverifiable)                                                           | U; B (unavailable path)                                                   | **Partial:** the "identical" and "changed" chart states are unit-tested only (no local market-data function).                |

## FFB-008 — Data quality

| Item                                             | Tests / evidence                                                 | Status |
| ------------------------------------------------ | ---------------------------------------------------------------- | ------ |
| Closure vs missing vs flat vs no volume vs fatal | U `dataQualityRecord.test.ts`; B 9 (FX closures vs genuine gaps) | Met    |
| Propagation into the engine, manifest and report | U "propagation"; B stored-run panel "Data quality"               | Met    |

## FFR-010 — Metrics (FFB-012)

| AC    | Tests / evidence                                              | Status                                                                                          |
| ----- | ------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| 010.1 | Existing metrics                                              | Met (unchanged)                                                                                 |
| 010.2 | `metrics-methodology.md`; U `metricAudit.test.ts`             | Met                                                                                             |
| 010.3 | U "no NaN, Infinity…" (8 scenarios); B stored-run "n/a" tiles | Met                                                                                             |
| 010.4 | All numbers come from deterministic code; no model was called | Met                                                                                             |
| 010.5 | Assumptions panel                                             | Met                                                                                             |
| 010.6 | —                                                             | **Not met:** session breakdowns lack a minimum-sample policy (pre-existing; out of this scope). |

## FFR-011 — Stress (FFB-013)

| AC    | Tests / evidence                                                                                                                   | Status |
| ----- | ---------------------------------------------------------------------------------------------------------------------------------- | ------ |
| 011.1 | Spread ×2, slippage ×2, missed every 10th, one bar late; halves with an explicit formula; U `stress/scenarios.test.ts`             | Met    |
| 011.2 | The same engine, bars (fingerprint), saved version, costs and account; the changed parameter is recorded in the fill-model variant | Met    |
| 011.3 | U "deterministic"; deltas shown                                                                                                    | Met    |
| 011.4 | The page disclosure; no pass/fail                                                                                                  | Met    |
| 011.5 | Low-sample flag; composite score and band withdrawn; U "no composite score"; B stored-run stress                                   | Met    |

## Browser coverage

| Journey                                                            | Chromium (local) | CI, green checkpoints 8cc289e, 8450a66 and 44baddd |
| ------------------------------------------------------------------ | ---------------- | -------------------------------------------------- |
| research-workspace (34, incl. 21a, 23, 24a)                        | 34/34            | 34/34 (Chromium only)                              |
| stored-run-report (7; synthetic stored runs, no external provider) | 7/7              | 7/7 on each of Chromium, Firefox and WebKit        |
| strategy-builder (13)                                              | 13/13            | 13/13 (Chromium)                                   |
| cross-browser smoke (6 per engine)                                 | 6/6              | 12/12 (Firefox + WebKit)                           |
| personal-data (mocked, 19)                                         | 19/19            | 19/19                                              |

Unit tests in CI: 2,368 pass, 22 skip, 0 fail. Locally, with the Supabase environment loaded, 2,386 pass, because environment-dependent tests run there. See `spr-06-07-record.md` for the full evidence ledger.

## CI checkpoint and product-scope note — 30 November 2026

PR #31's last completed green documentation-only checkpoint was `44badddcce043b47936532b8086b888adfaab6c2`, CI run `45993733215`: 2,368 unit/integration tests pass, 22 skip, 0 fail; local Auth/RLS 20/20; real-auth research E2E 34/34; Strategy Builder E2E 13/13; Firefox/WebKit smoke 12/12; stored-run report/compare/stress 7/7 on each browser; mocked regression 19/19; and rollback parity 4/4. The later docs-only head ceef3138 was checked in run 46419160522. Unit, typecheck, Edge check and build passed, but the quality gate failed on Prettier differences in four Markdown files. The local-Supabase job was still running at the last check. The run is not green. Do not infer a green result for a later docs-only head until its own CI completes. SQL caveats remain explicit: the reserved-role event-trigger check is skipped and the superuser-only `ensure_rls` section 3 is not run (sections 1–2 pass).

This matrix covers FFB-007–013 and the FFB-009 IR-1 registry, not the complete FortaFlow MVP instrument universe. MAVI remains approved MVP scope for EURUSD, XAUUSD and XAGUSD; gold and silver are mandatory first-release instruments. MAVI uses its separate source-aware requirements and delivery gates (FFB-105–115, FFB-125–129 and FFB-133).
