# SPR-09: MVP hardening, beta and release gate

Status words are used exactly: Not started, In progress, Blocked, Implemented, Tested, Merged,
Deployed. **Nothing here is merged or deployed. Migrations 0026–0030 are not applied to any
hosted database. Every SPR-09 switch is off.** The evidence is local and CI only.

## Acceptance map

| Item                         | Built and tested here                                                                                                                 | Status                | What the owner still has to do                                                                                          |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- | --------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| FFB-021 product measurement  | Event list, consent, funnel, North Star and return-use queries (0030). `docs/product/product-measurement.md`.                         | Tested, switched off  | Approve the event names, the consent model, retention and the privacy review. The 30% target stays a hypothesis.        |
| FFB-022 privacy              | Notice corrected to match the real data flows. Logs carry fixed fields only. Data inventory below.                                    | Tested                | Legal review of the notice; the contact address, legal entity, regions and retention periods it still marks as missing. |
| FFB-023 backtest reliability | Bar limit, deadline, cancel, safe retry, named failures (`src/lib/backtest/runControl.ts`), attempt record (0028), measured baseline. | Tested                | Approve thresholds. None is invented: `ops_thresholds` is empty.                                                        |
| FFB-024 release and recovery | Restore drill, rollbacks tested at each earlier state, smoke journeys, runbooks, risk list below.                                     | Partly Blocked        | No staging project exists, and the free plan has no managed backup. Both need a decision.                               |
| FFB-046 monitoring           | `ops_health_snapshot()`, one structured log line per request, runbooks.                                                               | Tested, not scheduled | Name an owner and a channel. Nothing sends an alert today.                                                              |
| FFB-047 usability            | 15 screens at 3 widths, light and dark, no serious or critical axe finding; keyboard journeys.                                        | Tested in part        | Choose the accessibility standard; screen-reader and user testing. No conformance is claimed.                           |
| FFB-048 export and deletion  | Complete export; deletion proved on rows, files, sessions and tokens; receipts (0029).                                                | Tested, switched off  | Approve retention of receipts and the wording in Settings.                                                              |

## Decisions and conflicts to resolve

These were not resolved by the build. Each has a safe default in the code.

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
