# FFB-090 / R-60 — immutable strategy versions and saved backtest evidence

Status: **implemented and locally verified; not applied to any hosted database.** Staging
apply is the next step (after 0020). Production needs separate owner approval.

## 1. The defect

`strategy_versions`, `backtests` and `backtest_trades` each had one `own rows` policy
`FOR ALL` (0001). RLS decides _whose_ row it is, not _whether it may still change_. A
signed-in trader, using the publishable key and their own session against the Data API,
could:

| Action                                                   | Effect                                                        |
| -------------------------------------------------------- | ------------------------------------------------------------- |
| `UPDATE strategy_versions SET definition = …`            | a backtest's "rules it ran" become rules it never ran         |
| `DELETE FROM strategy_versions …`                        | every run's link to that version is nulled (0009 §2 SET NULL) |
| `UPDATE backtests SET metrics/equity_curve/ai_summary…`  | a finished result is rewritten                                |
| `INSERT/UPDATE/DELETE backtest_trades` of a finished run | trade list, DNA profile and stored metrics stop agreeing      |
| `INSERT backtests (status = 'complete', …)`              | a "finished" run with no trades and no version                |

All of these are confined to the caller's own data: 0009 and 0016 already stop
cross-tenant writes. The risk is integrity of evidence, not confidentiality.

## 2. Inventory of every read/write path (main `ce6fd36`)

| Path                                                                           | Table              | Operation                                   | After 0021        |
| ------------------------------------------------------------------------------ | ------------------ | ------------------------------------------- | ----------------- |
| `strategyService.create` / `duplicate`                                         | strategy_versions  | INSERT (first version)                      | allowed           |
| `strategyService.saveVersion` → RPC `save_strategy_version` (SECURITY INVOKER) | strategy_versions  | INSERT                                      | allowed           |
| `seedService` (starter strategies)                                             | strategy_versions  | INSERT                                      | allowed           |
| `strategyService.get/list`                                                     | strategy_versions  | SELECT (embedded)                           | allowed           |
| `backtestService.run`                                                          | strategy_versions  | SELECT the version row                      | allowed           |
| `backtestService.run`                                                          | backtests          | INSERT `running` with version id and label  | allowed           |
| `backtestService.run`                                                          | backtest_trades    | INSERT while `running`                      | allowed           |
| `backtestService.run`                                                          | backtests          | UPDATE `status` → `complete` / `failed`     | allowed           |
| `backtestService.list/get/compare`                                             | backtests + trades | SELECT                                      | allowed           |
| `strategyService.remove`                                                       | strategies         | DELETE → cascades to versions, runs, trades | allowed (cascade) |
| `coach` Edge Function                                                          | backtests          | `count` (read)                              | unaffected        |
| anything                                                                       | versions / trades  | UPDATE or DELETE                            | **none exist**    |
| anything                                                                       | backtests          | UPDATE of a column other than `status`      | **none exist**    |

One legitimate path changes: a run on a pre-0009 strategy whose backfill matched no
version row (version id `null`). The database now refuses that run. `backtestService.run`
says so before fetching any data and tells the trader to save the strategy once.

## 3. What 0021 enforces

The database is the authority, whatever client or key is used:

- **strategy_versions: append-only, cascade-only removal.** API roles keep SELECT and
  INSERT; UPDATE, DELETE and TRUNCATE are revoked. For every role, the owner and
  `service_role` included, triggers refuse UPDATE, refuse a DELETE while the version's
  strategy and user still exist, and refuse TRUNCATE. Rows go away only through the FK
  cascade from deleting the strategy or the user.
- **backtests: a lifecycle.**
  - API roles may UPDATE only `status` (a column grant).
  - The trigger allows only `running → complete | failed`.
  - A `complete` or `failed` run is **finalized**: no role may change any column. The one
    exception is the FK action that nulls `strategy_version_id` when its version row is
    deleted with the strategy. It is detected (nested trigger depth, only that column
    changed), not trusted.
  - A new API-role run must be `running` and must name its exact version row: same
    strategy, same label.
- **backtest_trades: written once, cascade-only removal.** API roles keep SELECT and
  INSERT; UPDATE, DELETE and TRUNCATE are revoked. For every role, triggers refuse UPDATE,
  refuse INSERT into a finalized run, refuse a DELETE while the trade's run and user still
  exist, and refuse TRUNCATE.
- **Operator-delete boundary (decided).** There is no privileged "delete one version" or
  "delete one trade" capability, not even for `service_role` or the owner. The
  cascade-only check is `SECURITY DEFINER`, so its parent lookup gives the same answer
  whichever role deletes. A repair that genuinely needs more is a reviewed migration that
  disables the trigger inside its own transaction and records why.
- **Retention.** The owner may DELETE a whole run, and its trades and stress tests go with
  it. That is an explicit user choice. Removing part of a run is not offered.

Lifecycle names from the backlog item, mapped to the schema:

| Backlog name | Stored as      | Notes                                                     |
| ------------ | -------------- | --------------------------------------------------------- |
| draft        | nothing stored | nothing is written until data and computation succeed     |
| running      | `running`      | trades may be added; only `status` may change             |
| finalized    | `complete`     | immutable                                                 |
| failed       | `failed`       | immutable                                                 |
| deleted      | row removed    | the owner deleted the run, its strategy, or their account |
| (legacy)     | `queued`       | never written by the app; refused for new API-role runs   |

## 4. What it does not do

- **Computation is still client-side.** The backtest engine runs in the browser, so the
  database cannot know that inserted metrics are the engine's real output. It can only
  stop them changing afterwards. A trader can still fabricate a run, visible only to
  themselves. Server-side computation is a separate item.
- **Operators are trusted at INSERT only.** `service_role` and the owner are held to every
  immutability and cascade-only rule, but not to the backtest INSERT lifecycle rules, so
  fixtures and repairs can seed rows in any state. They may also finish a stuck
  `running` run and delete a whole run.
- **Strategy create/duplicate are not atomic.** They still write the strategy and its
  first version in two client statements. Fixing that needs an RPC and an app change; it
  is a follow-up. Append-only history does not depend on it.
- **`stress_tests` is unchanged.** The app does not write it; stress results are derived
  on read.

## 5. Verification (local PostgreSQL 17.11, Supabase role shim, fresh databases)

Order: 0001–0019, then 0020, then 0021, all from this branch, which merges PR #15. 0021
MD5 `1eea094cfb6279c74aedb2d994c98690`, 21,729 bytes.

| Check                                                                                           | Result                                                                                                                 |
| ----------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| 0020 and 0021 applied twice each                                                                | idempotent                                                                                                             |
| `tests/sql/evidence_immutability.sql`                                                           | **75/75**, including the role-by-role delete/TRUNCATE boundary                                                         |
| `tests/sql/evidence_rollback_parity.sql` (at 0020)                                              | **0 differences** after rollback; 0021 changes 111 items                                                               |
| same, against a rollback without the TRUNCATE re-grants                                         | **9 differences**: it detects the original rollback defect                                                             |
| real rollback file, then effective + raw ACL diff vs 0020                                       | **0 differing lines** of 639; 0021 itself differs on 216                                                               |
| evidence suite after real rollback / after re-apply                                             | **44/75 fail** / 75/75                                                                                                 |
| `supabase/checks/0021_…_check.sql`                                                              | **7/7 ok** at 0021; 0/7 at 0020                                                                                        |
| `supabase/checks/0020_…_check.sql`; `0020_hosted_acceptance.sql`                                | 14/14; 7 pass, 0 fail, 1 skip (fail-closed is hosted-only)                                                             |
| fail-closed proof, simulated non-superuser definer                                              | pass with fail-closed body; FAIL with the old fail-open body; FAIL (not a false pass) when the probe role lacks CREATE |
| `parent_ownership.sql`                                                                          | 75/75                                                                                                                  |
| rls, rls_core (main and PR #12), function_privileges, fk_indexes, advisor_hardening, ensure_rls | all pass                                                                                                               |
| PR #12 two-tenant probe                                                                         | `pass=68 fail=0`                                                                                                       |
| bun test / typecheck / check:edge / build / connector                                           | 1781 pass / ok / ok / ok / 251 passed, 8 skipped                                                                       |

## 6. Rollout

1. **Staging (owner, one command).**
   `QA_ENV_FILE=… scripts/staging/apply-0020-0021.sh` on this branch, from a clean
   checkout equal to origin, with Supabase CLI 3.x. In order:
   - applies 0020 from PR #15's exact commit, after a dry-run that must list only 0020;
   - verifies 0020: 14/14 check facts, plus read-back, canary and fail-closed acceptance;
   - runs the rollback-parity test;
   - applies 0021, after a dry-run that must list only 0021;
   - verifies 0021: check 7/7, the evidence suite and the parent-ownership suite.

   Every push keeps the CLI's interactive confirmation; there is never a `--yes`. The
   script stops at the first mismatch.

2. **Production.** Not approved. It needs a separate owner decision after staging evidence,
   in order 0016 → 0021. No rollback script is ever run against production.
3. **Rollback (staging).**
   `psql --single-transaction -f supabase/rollback/0021_rollback.sql` restores the exact
   pre-0021 privileges. It reopens the holes, so use it only to unblock a broken app
   path.
