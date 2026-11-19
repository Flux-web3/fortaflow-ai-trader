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

- **strategy_versions: append-only.** API roles keep SELECT and INSERT; UPDATE and DELETE
  are revoked. A trigger refuses UPDATE for every role, the owner and `service_role`
  included. Rows are still removed with their strategy or user, by FK cascade.
- **backtests: a lifecycle.**
  - API roles may UPDATE only `status` (a column grant).
  - The trigger allows only `running → complete | failed`.
  - A `complete` or `failed` run is **finalized**: no role may change any column. The one
    exception is the FK action that nulls `strategy_version_id` when its version row is
    deleted with the strategy. It is detected (nested trigger depth, only that column
    changed), not trusted.
  - A new API-role run must be `running` and must name its exact version row: same
    strategy, same label.
- **backtest_trades: written once.** API roles keep SELECT and INSERT; UPDATE and DELETE
  are revoked. No role may update a trade, and no role may add a trade to a finalized
  run.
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
- **Operators are trusted at INSERT.** `service_role` and the owner are held to the
  immutability rules, but not to the INSERT lifecycle rules, so fixtures and repairs can
  seed rows in any state. This matches how they already bypass RLS.
- **Strategy create/duplicate are not atomic.** They still write the strategy and its
  first version in two client statements. Fixing that needs an RPC and an app change; it
  is a follow-up. Append-only history does not depend on it.
- **`stress_tests` is unchanged.** The app does not write it; stress results are derived
  on read.

## 5. Verification (local PostgreSQL 17.11, Supabase role shim)

Database built from 0001–0019, then 0020 (PR #15), then 0021, in staging order.

| Suite                                                                                       | Result                                                                                                                              |
| ------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| `tests/sql/evidence_immutability.sql` (new)                                                 | **57/57**: app lifecycle, refused creations, finalized and running rules, trades, versions, retention, operators, cascades, catalog |
| `supabase/checks/0021_…_check.sql` (new, read-only)                                         | **10/10 ok**                                                                                                                        |
| same, after `supabase/rollback/0021_rollback.sql`                                           | evidence **30/57 fail**; check **9/10 NOT OK** (proves the suite detects the holes)                                                 |
| same, after re-applying 0021                                                                | 57/57; 10/10                                                                                                                        |
| 0021 applied twice                                                                          | idempotent                                                                                                                          |
| `parent_ownership.sql` (3 assertions updated, +1 check)                                     | **75/75** on 0021. On 0019, exactly the 3 updated assertions fail, by design                                                        |
| rls, rls_core (both copies), function_privileges, fk_indexes, advisor_hardening, ensure_rls | all pass                                                                                                                            |
| PR #12 two-tenant probe                                                                     | `pass=68 fail=0`                                                                                                                    |
| `bun test` / typecheck / lint (touched files)                                               | 1781 pass / clean                                                                                                                   |

## 6. Rollout

1. **Staging (approval: the closeout milestone).**
   - Order: after 0020.
   - Apply through the same guarded, hash-checked, single-transaction route as 0020:
     ledger must be at 0020, the migration MD5 is checked, and the transaction is confirmed
     interactively, never with `--yes`.
   - Then run the check script and `evidence_immutability.sql` against staging. The suite
     rolls back.
2. **Production.** Not approved. Needs a separate owner decision after staging evidence,
   in order 0016 → 0021.
3. **Rollback.** `supabase/rollback/0021_rollback.sql` restores the pre-0021 grants and
   drops the triggers. It reopens the holes, so use it only to unblock a broken app path.
