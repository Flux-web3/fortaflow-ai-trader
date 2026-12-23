# SPR-09: MVP hardening, beta and release gate

Status words are used exactly: Not started, In progress, Blocked, Implemented, Tested, Merged,
Deployed. **Nothing here is merged or deployed. Migrations 0026–0030 are not applied to any
hosted database. Every SPR-09 switch is off.** The evidence is local and CI only.

## Summary

| Task                               | Build status                       | Every acceptance criterion met? | What stands in the way                                              |
| ---------------------------------- | ---------------------------------- | ------------------------------- | ------------------------------------------------------------------- |
| FFB-021 product measurement        | Tested, off                        | No                              | Privacy review                                                      |
| FFB-022 privacy and AI data        | Tested                             | No                              | Legal and privacy review; retention periods                         |
| FFB-023 backtest limits            | Tested; the attempt record is off  | No                              | Runtime thresholds need approval                                    |
| FFB-024 release and recovery       | Tested locally; production Blocked | No                              | Backup, staging, alert owners, risk decisions                       |
| FFB-046 monitoring                 | Tested in part; alerting Blocked   | No                              | Nobody receives alerts; sign-in and import failures are not counted |
| FFB-047 responsive, accessible use | Tested in part                     | No                              | Screen-reader and user testing                                      |
| FFB-048 export and deletion        | Tested, off                        | No                              | Approval of the retention rules; provider-side revocation           |

**No task is complete against its specification**, because each has at least one criterion that
code alone cannot close. The canonical pages also require evidence from staging, which does not exist.

## Completed work, by criterion

"Met" means proved by an automated test on the local stack or in CI. It does not mean live.

| Task    | Criterion                                           | Result                         | Evidence                                                                                                            |
| ------- | --------------------------------------------------- | ------------------------------ | ------------------------------------------------------------------------------------------------------------------- |
| FFB-021 | Event definitions and denominators documented       | Met                            | `docs/product/product-measurement.md`, `tests/sql/product_events.sql`                                               |
| FFB-021 | North Star counts only reproducible evaluations     | Met                            | `tests/sql/product_events.sql`                                                                                      |
| FFB-021 | Activation funnel measurable                        | Met on test data               | `tests/sql/product_events.sql`                                                                                      |
| FFB-021 | 30% stays a hypothesis                              | Met                            | `docs/product/product-measurement.md`                                                                               |
| FFB-021 | Privacy review passes                               | **Not met**                    | Owner                                                                                                               |
| FFB-022 | Notice matches the real data flows                  | Met by code review             | `src/routes/privacy.tsx`, data inventory below; not a legal opinion                                                 |
| FFB-022 | Unnecessary details not sent to models              | Met                            | `tests/privacy/coach-payload.test.ts`, `tests/functions/strategyInterpret.test.ts`; a chart image is sent as chosen |
| FFB-022 | Export, deletion and disconnect tested              | Met                            | `tests/db/account-data.local.test.ts`, `tests/actions/disconnect.test.ts`, `tests/sql/account_deletion.sql`         |
| FFB-022 | Logs redact personal data and secrets               | Met                            | `tests/functions/log.test.ts`                                                                                       |
| FFB-022 | Legal and privacy review recorded                   | **Not met**                    | Owner                                                                                                               |
| FFB-023 | Slow and failing runs have explicit states          | Met                            | `tests/db/backtest-run.local.test.ts`, `scripts/e2e/operations.mjs`                                                 |
| FFB-023 | Requests are bounded; retries are safe              | Met                            | `tests/backtest/runControl.test.ts`, `tests/db/backtest-run.local.test.ts`                                          |
| FFB-023 | Provider and engine failures measurable             | Met only when 0028 is on       | `tests/sql/backtest_attempts_ops.sql`                                                                               |
| FFB-023 | Thresholds set from measured baselines              | **Not met**                    | Baseline measured below; the owner has to approve limits                                                            |
| FFB-024 | Restore drill succeeds                              | Met locally, never on hosted   | `scripts/ops/restore-drill.sh`                                                                                      |
| FFB-024 | Rollback and migration plan tested                  | Met locally                    | `tests/sql/spr09_rollback_parity.sql`, from 0027, 0026 and 0024                                                     |
| FFB-024 | Critical alerts have owners and runbooks            | **Not met**: runbooks only     | `monitoring-runbook.md`; no owner                                                                                   |
| FFB-024 | Smoke tests: auth, versions, runs, journal, tenancy | Met locally                    | `strategy-builder`, `cross-browser-smoke`, `operations` and `journal-attribution` in `scripts/e2e`                  |
| FFB-024 | Critical risks dispositioned                        | **Not met**                    | Listed below; each needs the owner's decision                                                                       |
| FFB-024 | Dependency and advisory review (NAC-002.5)          | Reviewed; upgrades not started | "Dependency review" below                                                                                           |
| FFB-046 | Logs and metrics have actionable states             | Met in part                    | `ops_health_snapshot()`. Sign-in failures and browser file-import failures are **not** counted                      |
| FFB-046 | Stale sources and backlogs trigger alerts           | **Not met**                    | They are detected, but nothing runs the check or sends an alert                                                     |
| FFB-046 | Idempotent retries, redaction, linked runbooks      | Met                            | `tests/sql/backtest_attempts_ops.sql`, `tests/functions/log.test.ts`                                                |
| FFB-047 | Golden path at three widths, no critical overflow   | Met                            | `scripts/e2e/operations.mjs`: 375, 768 and 1440 px                                                                  |
| FFB-047 | Keyboard use                                        | Met for run, export and delete | `scripts/e2e/operations.mjs`                                                                                        |
| FFB-047 | Screen-reader use                                   | **Not tested**                 | Automated axe checks are not a substitute                                                                           |
| FFB-047 | Actionable errors; caveats stay visible             | Met for the journeys tested    | `operations.mjs`, `research-workspace.mjs`, `stored-run-report.mjs`                                                 |
| FFB-048 | Export complete and usable                          | Met                            | `tests/account/export.test.ts`, `tests/db/account-data.local.test.ts`                                               |
| FFB-048 | Disconnect revokes credentials                      | Met for our copy only          | The app cannot revoke access at a cTrader broker or an exchange                                                     |
| FFB-048 | Deletion follows documented retention rules         | Built; rules not approved      | Receipts are kept indefinitely until the owner decides                                                              |
| FFB-048 | No orphaned file or token; evidence recorded        | Met                            | `tests/db/account-data.local.test.ts`, receipts in 0029                                                             |

## Release blockers

These stop a production release of SPR-09 as a whole. None can be closed in code.

1. Production has no backup that has been taken and restored.
2. No staging project, so the canonical staging evidence cannot be produced.
3. No one is named to receive alerts, and no channel exists.
4. No approved recovery targets or service thresholds.
5. No legal or privacy review of the notice, the consent model or the retention periods.

Nothing here has been approved on the owner's behalf.

## Dependency review

`bun audit` on 2026-12-23: 28 distinct advisories, **the same 28 as on `main`**. SPR-09 adds none
(its one new package, `axe-core`, is used only by tests). Two are rated critical: `vite` (its
development server, if exposed to a network) and `cross-spawn` (on Windows). A search of the
built app found none of the affected packages in it: they are build, lint and test tools. The
deployed site itself was not examined. Upgrading them is a separate change: they build the whole app, so it needs its own test run.
Until then, do not expose the development server to a network.

## Owner decisions

The build did not resolve these. Each has a safe default in the code.

1. **Sprint name.** The request says "Strategy Validation Hardening"; the canonical sprint page
   says "MVP hardening, beta & release gate". The seven item numbers match, so the items were built.
2. **"No analytics" against measurement.** The published notice promises none, while FFB-021 and
   FFB-023 require records. Default: off, and the notice changes only in a build that turns one on.
3. **Funnel order.** The canonical funnel puts "rules confirmed" before "version saved". The
   product confirms a version that is already saved (0022). The funnel query follows the product.
4. **Event names.** The canonical taxonomy has no name for rule confirmation or for viewing planned
   against actual, which AC-017.1 requires. `strategy_rules_confirmed` and
   `planned_vs_actual_viewed` are marked `canonical = false`.
5. **North Star.** It counts only runs that can be reproduced from approved, retrievable data. No
   source has approved rights, so the honest value today is **0**.
6. **"Queued" runs.** Backtests run in the browser. There is no queue, so that state does not apply.
7. **Provider-side access.** The app cannot revoke cTrader or exchange access at the provider. It
   deletes our copy and tells the person to revoke theirs. If the MetaTrader bridge does not
   confirm deletion, account deletion stops unless the person chooses to go on.
8. **Revoking consent** stops new records and does not remove earlier ones. Whether it should is a
   legal decision.

## Risks

| Risk                                                         | Rating   | State                                                                          |
| ------------------------------------------------------------ | -------- | ------------------------------------------------------------------------------ |
| Production has no managed backup                             | Critical | Open. The manual backup in `backup-restore-runbook.md` is the only protection. |
| No staging: releases are first tried on production           | High     | Open. Local and CI rebuild the production schema (0024) and test against it.   |
| Nobody is alerted when something breaks                      | High     | Open until an owner and a channel are named.                                   |
| Uploaded images are not in a database backup                 | High     | Open. The runbook has a separate step.                                         |
| Known advisories in build and test packages                  | Medium   | Open, and already on `main`. See "Dependency review".                          |
| No published privacy contact                                 | High     | Open. The notice says so.                                                      |
| A restore drops the trigger that turns RLS on for new tables | Medium   | Found by the drill; `scripts/ops/after-restore.sql` puts it back.              |

No recovery-time or recovery-point objective is stated anywhere, because none has been approved.

## Release order (each step needs its own approval)

1. **Merge.** Vercel then deploys the app. All switches are off, but these change for everyone:
   the corrected **privacy notice**, run cancellation and limits, truthful failure messages, and
   the header, link and dialog-focus fixes. Read the notice first and set its date.
2. **Edge Functions** are not deployed by a merge. Deploy `broker`, `coach`, `chart-vision`,
   `market-data` and `strategy-interpret` for the new logs and safer error text.
3. **Backup**, then **migrations** in order, using the stages in `journal-attribution-runbook.md`
   (never `supabase db push`). 0028, 0029 and 0030 do not need 0026 or 0027 (tested on a database at 0024). 0030 needs 0028.
4. **Deletion:** deploy `account-data`, set its `ALLOWED_ORIGINS`, then set
   `VITE_ACCOUNT_DATA_UI_ENABLED=true` for Production and redeploy.
5. **Attempt record:** `VITE_BACKTEST_ATTEMPTS_ENABLED=true` and redeploy.
6. **Measurement:** only after decisions 2, 4 and 8. `VITE_PRODUCT_MEASUREMENT_ENABLED=true`, then
   the database switch in `docs/product/product-measurement.md`.

A switch must never be on where its migration is absent. **To undo:** unset the switch and
redeploy first; then, if needed, run `supabase/rollback/00NN_rollback.sql`, newest first. 0029 and
0030 refuse to discard receipts or consents unless told to.

### Smoke test after each step

Sign in; open a strategy and its versions; run a short backtest and cancel one; log a trade; open
Settings and Privacy; sign in as a second account and confirm the first one's data is not visible.
Record: commit, deployment id, previous deployment id, database migration, who approved, result.

## Data inventory

| Data                                       | Where                       | Leaves us                                                      | Export                   | Deletion                                      |
| ------------------------------------------ | --------------------------- | -------------------------------------------------------------- | ------------------------ | --------------------------------------------- |
| Profile, strategies, runs, journal, alerts | Postgres, RLS per person    | To Anthropic, only what an AI feature sends (notice section 6) | Yes                      | With the account                              |
| Journal images                             | Private Storage bucket      | To Anthropic only if used for chart reading                    | Yes                      | Files deleted before the login, then checked  |
| Provider and broker secrets                | Postgres, no browser access | To that provider                                               | No, declared in the file | With the account; bridge copy requested first |
| Imported price files                       | The person's browser        | No                                                             | No, declared in the file | This browser on deletion; others by hand      |
| Deletion receipts                          | Postgres, service role      | No                                                             | No                       | Kept. One-way code, counts and dates only     |
| Attempts and events                        | Postgres, off by default    | No                                                             | Yes                      | With the account                              |

`tests/db/account-data.local.test.ts` fails when a new personal table is in neither the export nor
the declared exclusions.

## Measured baseline

`bun scripts/bench/backtest-baseline.ts` on one development container (Xeon 2.30 GHz, bun 1.4.4),
synthetic bars, replay only. Measurements, not targets.

|    Bars | Runs |    p50 |    p95 |
| ------: | ---: | -----: | -----: |
|   1,000 |   40 |   2 ms |   7 ms |
|  10,000 |   20 |  18 ms |  30 ms |
|  50,000 |    7 |  63 ms |  69 ms |
| 200,000 |    3 | 287 ms | 365 ms |

Three runs cannot give a meaningful p95; the last row is the slowest of three. Whole-run times,
including the price provider, come from `ops_backtest_outcomes(from, to)` once 0028 is live.
