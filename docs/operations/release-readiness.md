# SPR-09: MVP hardening, beta and release gate

Status words are used exactly: Not started, In progress, Blocked, Implemented, Tested, Merged,
Deployed. **Nothing here is merged or deployed. Migrations 0026–0030 are not applied to any
hosted database. Every SPR-09 switch is off.** The evidence is local and CI only.

**Decisions, the acceptance matrix, the privacy data-flow check and the production check are in
[`spr-09-owner-decisions.md`](spr-09-owner-decisions.md).** References D1 to D24 below point there.

**D1 to D3 are prepared, tested and unmerged.** #40 removes MetaApi, #41 serves the fonts from our own domain, and #42 corrects
the notice (stacked on #41). This branch combines them with SPR-09 and with #44, the MetaTrader 5 disconnect. The owner asked for
them to be prepared; that is not approval to merge, deploy or publish them.

## Summary

| Task                               | Build status                       | Every acceptance criterion met? | What stands in the way                                                |
| ---------------------------------- | ---------------------------------- | ------------------------------- | --------------------------------------------------------------------- |
| FFB-021 product measurement        | Tested, off                        | No                              | Privacy review                                                        |
| FFB-022 privacy and AI data        | Tested                             | No                              | Legal and privacy review; contact and legal entity; retention periods |
| FFB-023 backtest limits            | Tested; the attempt record is off  | No                              | Runtime thresholds need approval                                      |
| FFB-024 release and recovery       | Tested locally; production Blocked | No                              | Backup, staging, alert owners, risk decisions                         |
| FFB-046 monitoring                 | Tested in part; alerting Blocked   | No                              | Nobody receives alerts; sign-in and import failures are not counted   |
| FFB-047 responsive, accessible use | Tested in part                     | No                              | Screen-reader and user testing                                        |
| FFB-048 export and deletion        | Tested, off                        | No                              | Approval of the retention rules; provider-side revocation             |

**No task is complete against its specification**, because each has at least one criterion that
code alone cannot close. The canonical pages also require evidence from staging, which does not exist.

## Completed work, by criterion

"Met" means proved by an automated test on the local stack or in CI. It does not mean live.

| Task    | Criterion                                           | Result                                                       | Evidence                                                                                                                                                                                         |
| ------- | --------------------------------------------------- | ------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| FFB-021 | Event definitions and denominators documented       | Met                                                          | `docs/product/product-measurement.md`, `tests/sql/product_events.sql`                                                                                                                            |
| FFB-021 | North Star counts only reproducible evaluations     | Met                                                          | `tests/sql/product_events.sql`                                                                                                                                                                   |
| FFB-021 | Activation funnel measurable                        | Met on test data                                             | `tests/sql/product_events.sql`                                                                                                                                                                   |
| FFB-021 | 30% stays a hypothesis                              | Met                                                          | `docs/product/product-measurement.md`                                                                                                                                                            |
| FFB-021 | Privacy review passes                               | **Not met**                                                  | Owner                                                                                                                                                                                            |
| FFB-022 | Notice matches the real data flows                  | **Not met.** Implemented and tested on this branch, not live | `tests/privacy/privacy-notice.test.ts`, `scripts/e2e/external-requests.mjs`. Contact and legal details are still blank (D4)                                                                      |
| FFB-022 | Unnecessary details not sent to models              | Met                                                          | `tests/privacy/coach-payload.test.ts`, `tests/functions/strategyInterpret.test.ts`; a chart image is sent as chosen                                                                              |
| FFB-022 | Export, deletion and disconnect tested              | Met                                                          | `tests/db/account-data.local.test.ts`, `tests/actions/disconnect.test.ts`, `tests/sql/account_deletion.sql`                                                                                      |
| FFB-022 | Logs redact personal data and secrets               | Met                                                          | `tests/functions/log.test.ts`                                                                                                                                                                    |
| FFB-022 | Legal and privacy review recorded                   | **Not met**                                                  | Owner                                                                                                                                                                                            |
| FFB-023 | Slow and failing runs have explicit states          | Met                                                          | `tests/db/backtest-run.local.test.ts`, `scripts/e2e/operations.mjs`                                                                                                                              |
| FFB-023 | Requests are bounded; retries are safe              | Met                                                          | `tests/backtest/runControl.test.ts`, `tests/db/backtest-run.local.test.ts`                                                                                                                       |
| FFB-023 | Provider and engine failures measurable             | Met only when 0028 is on                                     | `tests/sql/backtest_attempts_ops.sql`                                                                                                                                                            |
| FFB-023 | Thresholds set from measured baselines              | **Not met**                                                  | Baseline measured below; the owner has to approve limits                                                                                                                                         |
| FFB-024 | Restore drill succeeds                              | Met locally, never on hosted                                 | `scripts/ops/restore-drill.sh`                                                                                                                                                                   |
| FFB-024 | Rollback and migration plan tested                  | Met locally                                                  | `tests/sql/spr09_rollback_parity.sql`, from 0027, 0026 and 0024                                                                                                                                  |
| FFB-024 | Critical alerts have owners and runbooks            | **Not met**: runbooks only                                   | `monitoring-runbook.md`; no owner                                                                                                                                                                |
| FFB-024 | Smoke tests: auth, versions, runs, journal, tenancy | Met locally                                                  | `strategy-builder`, `cross-browser-smoke`, `operations` and `journal-attribution` in `scripts/e2e`                                                                                               |
| FFB-024 | Critical risks dispositioned                        | **Not met**                                                  | Listed below; each needs the owner's decision                                                                                                                                                    |
| FFB-024 | Dependency and advisory review (NAC-002.5)          | Reviewed; upgrades not started                               | "Dependency review" below                                                                                                                                                                        |
| FFB-046 | Logs and metrics have actionable states             | Met in part                                                  | `ops_health_snapshot()`. Sign-in failures and browser file-import failures are **not** counted                                                                                                   |
| FFB-046 | Stale sources and backlogs trigger alerts           | **Not met**                                                  | They are detected, but nothing runs the check or sends an alert                                                                                                                                  |
| FFB-046 | Idempotent retries, redaction, linked runbooks      | Met                                                          | `tests/sql/backtest_attempts_ops.sql`, `tests/functions/log.test.ts`                                                                                                                             |
| FFB-047 | Golden path at three widths, no critical overflow   | Met                                                          | `scripts/e2e/operations.mjs`: 375, 768 and 1440 px                                                                                                                                               |
| FFB-047 | Keyboard use                                        | Met for run, export and delete                               | `scripts/e2e/operations.mjs`                                                                                                                                                                     |
| FFB-047 | Screen-reader use                                   | **Not tested**                                               | Automated axe checks are not a substitute                                                                                                                                                        |
| FFB-047 | Actionable errors; caveats stay visible             | Met for the journeys tested                                  | `operations.mjs`, `research-workspace.mjs`, `stored-run-report.mjs`                                                                                                                              |
| FFB-048 | Export complete and usable                          | Met; says so when it is not complete (0032)                  | `tests/account/export.test.ts`, `tests/db/account-data.local.test.ts`, `tests/db/deletion-coverage.local.test.ts`                                                                                |
| FFB-048 | Disconnect revokes credentials                      | Met in code and tests; not live                              | `tests/db/connection-disconnect.local.test.ts`, `scripts/e2e/mt5-disconnect.mjs`. Not yet tried with a real MetaTrader terminal. The app cannot revoke access at a cTrader broker or an exchange |
| FFB-048 | Deletion follows documented retention rules         | Built; rules not approved                                    | Receipts are kept indefinitely until the owner decides                                                                                                                                           |
| FFB-048 | No orphaned file or token; evidence recorded        | Met                                                          | `tests/db/deletion-coverage.local.test.ts`, `scripts/ops/replay-drill.ts`, receipts in 0029 and 0032                                                                                             |

## Release blockers

These stop a production release of SPR-09 as a whole.

| #   | Blocker                                                                                                            | Closed by                                                                                                                                                                                  | Decision     |
| --- | ------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------ |
| 1   | The live privacy notice is wrong, including about Google Fonts. The correction is not merged or reviewed           | #41 and #42, then counsel                                                                                                                                                                  | D1, D2       |
| 2   | `main` still holds the MetaApi client that production removed. Deploying `broker` from `main` restores it          | #40                                                                                                                                                                                        | D3           |
| 3   | No working contact for privacy requests, no legal entity                                                           | Owner                                                                                                                                                                                      | D4           |
| 4   | No legal or privacy review; retention periods not approved                                                         | Counsel and owner                                                                                                                                                                          | D5, D8       |
| 5   | No production backup exists: the one attempt was blocked (`release-runbook.md`). No recovery targets               | Owner, then operator                                                                                                                                                                       | D16          |
| 6   | No staging project, so the canonical staging evidence cannot be produced                                           | Paid project or written waiver                                                                                                                                                             | D17          |
| 7   | No one is named to receive alerts or run an incident, and no channel exists                                        | Owner                                                                                                                                                                                      | D18          |
| 8   | No approved service limits                                                                                         | Owner, after measuring                                                                                                                                                                     | D20          |
| 9   | No screen-reader or user testing; no accessibility standard adopted                                                | Owner, then testers                                                                                                                                                                        | D21          |
| 10  | Critical and high package advisories neither fixed nor formally accepted                                           | Separate change or sign-off                                                                                                                                                                | D22          |
| 11  | Production schema `backup_20261213` holds a copy of 5 people's data. Obsolete by the owner's decision; not removed | A verified backup and restore, then the owner's approval and a named operator (`release-runbook.md`)                                                                                       | D16          |
| 12  | Account deletion is paused. 0032 closes the gap in code and tests; it is not applied or deployed                   | Two separate record stores chosen and checked, a holder for the checkpoint fingerprint, the 5-minute sign-in rule approved, blocker 11, retention approved, then the owner lifts the pause | D8, D10, D16 |
| 13  | The two backup custodians are not named                                                                            | Owner                                                                                                                                                                                      | D16          |

Nothing here has been approved on the owner's behalf.

## Dependency review

`bun audit` on 2026-12-23: 28 distinct advisories, **the same 28 as on `main`**. SPR-09 adds none
(its one new package, `axe-core`, is used only by tests). Two are rated critical: `vite` (its
development server, if exposed to a network) and `cross-spawn` (on Windows). A search of the
built app found none of the affected packages in it: they are build, lint and test tools. The
deployed site itself was not examined. Upgrading them is a separate change: they build the whole app, so it needs its own test run.
Until then, do not expose the development server to a network.

## Owner decisions

All 24 are in [`spr-09-owner-decisions.md`](spr-09-owner-decisions.md), each with the specification, what
the code does now, the choices and a recommended default. None has been taken.

One point needs no decision: backtests run in the browser, so there is no queue and the "queued" state in
NAC-003.1 does not apply.

## Risks

| Risk                                                                       | Rating   | State                                                                                                          |
| -------------------------------------------------------------------------- | -------- | -------------------------------------------------------------------------------------------------------------- |
| Production has no managed backup                                           | Critical | Open. No manual backup exists either. `scripts/ops/backup-gate/` is ready but has only run on test data.       |
| No staging: releases are first tried on production                         | High     | Open. Local and CI rebuild the production schema (0024) and test against it.                                   |
| Nobody is alerted when something breaks                                    | High     | Open until an owner and a channel are named.                                                                   |
| Uploaded images are not in a database backup                               | High     | Open. The runbook has a separate step.                                                                         |
| Known advisories in build and test packages                                | Medium   | Open, and already on `main`. See "Dependency review".                                                          |
| Deploying `broker` from `main` before #40 brings MetaApi back              | Critical | Open until #40 is merged. This branch no longer contains it.                                                   |
| In production, disconnecting MetaTrader 5 does not stop a paired connector | High     | Open until 0031, `connector` and `integrations` are live. Fixed in this branch. Production has no connections. |
| No published privacy contact                                               | High     | Open. The notice says so.                                                                                      |
| A restore drops the trigger that turns RLS on for new tables               | Medium   | Found by the drill; `scripts/ops/after-restore.sql` puts it back.                                              |

No recovery-time or recovery-point objective is stated anywhere, because none has been approved.

## Release order

The order, commands, gates and undo steps for everything in this branch are in
[`release-runbook.md`](release-runbook.md), which replaces the list that was here. For SPR-09's own switches, after its step 10:

1. **Deletion:** paused. What has to happen first, and the switches, are in `account-data-runbook.md` and step 11 of
   `release-runbook.md`.
2. **Attempt record:** `VITE_BACKTEST_ATTEMPTS_ENABLED=true` and redeploy.
3. **Measurement:** only after D5, D7, D8, D9, D12, D13 and D14. `VITE_PRODUCT_MEASUREMENT_ENABLED=true`, then the database
   switch in `docs/product/product-measurement.md`.

A switch must never be on where its migration is absent. **To undo:** unset the switch and redeploy first; then, if needed, run
`supabase/rollback/00NN_rollback.sql`, newest first. 0029, 0030 and 0032 refuse to discard receipts or consents unless told to.

### Smoke test after each step

Sign in; open a strategy and its versions; run a short backtest and cancel one; log a trade; open
Settings and Privacy; sign in as a second account and confirm the first one's data is not visible.
Record: commit, deployment id, previous deployment id, database migration, who approved, result.

## Data inventory

| Data                                       | Where                       | Leaves us                                                      | Export                   | Deletion                                                                                                  |
| ------------------------------------------ | --------------------------- | -------------------------------------------------------------- | ------------------------ | --------------------------------------------------------------------------------------------------------- |
| Profile, strategies, runs, journal, alerts | Postgres, RLS per person    | To Anthropic, only what an AI feature sends (notice section 6) | Yes                      | With the account                                                                                          |
| Journal images                             | Private Storage bucket      | To Anthropic only if used for chart reading                    | Yes                      | Files deleted before the login, then checked                                                              |
| Provider and broker secrets                | Postgres, no browser access | To that provider                                               | No, declared in the file | With the account. An old MetaTrader bridge copy cannot be removed from here, so the person is asked first |
| Imported price files                       | The person's browser        | No                                                             | No, declared in the file | This browser on deletion; others by hand                                                                  |
| Deletion receipts                          | Postgres, service role      | No                                                             | No                       | Kept. One-way code, counts and dates only                                                                 |
| Attempts and events                        | Postgres, off by default    | No                                                             | Yes                      | With the account                                                                                          |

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
