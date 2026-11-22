# Sprint 04: immutable strategy versions and lineage (FFB-006)

Status: **In progress, tests present. Local only.** Nothing in this sprint has been applied to Staging or Production. A Draft PR, a local Postgres result or a Preview deployment is not hosted acceptance.

|                 |                                                                                                       |
| --------------- | ----------------------------------------------------------------------------------------------------- |
| Branch          | `feat/spr-04-version-lineage`, stacked on `feat/sprint-03-strategy-confirmation-preferences` (PR #18) |
| Migration       | `supabase/migrations/0023_strategy_version_lineage.sql`                                               |
| Rollback        | `supabase/rollback/0023_rollback.sql`                                                                 |
| Read-only check | `supabase/checks/0023_strategy_version_lineage_check.sql` (8 checks)                                  |
| Depends on      | 0020, 0021 and 0022 being on the target first. Staging was last confirmed at 0019.                    |

## 1. What was wrong

These gaps were found by reading the code and the 0009/0021/0022 schema before writing anything.

| Gap    | Defect                                                                                                                  | Consequence                                                                                                                                                                    |
| ------ | ----------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **G1** | `backtestService.run` found the confirmed version row, but handed the engine the **live** `strategies` row.             | A run recorded as "v1.0" could test different rules, for example after a concurrent edit or on a legacy row whose live columns had drifted. **This was the most serious gap.** |
| G2     | The rule columns of `strategies` could be written directly by the owner.                                                | The live row could drift from its latest snapshot with no version recording the change.                                                                                        |
| G3     | No ancestry was recorded.                                                                                               | Nothing said which version a new one was edited from.                                                                                                                          |
| G4     | A save started from an old version silently overwrote newer work.                                                       | Lost updates between tabs or devices.                                                                                                                                          |
| G5     | A retried submit minted a second, identical version.                                                                    | Duplicate history and a duplicate strategy on a retried create.                                                                                                                |
| G6     | Create and duplicate wrote the strategy and its first version as two requests.                                          | A failure between the two left a strategy with no version on file.                                                                                                             |
| G7     | API roles could INSERT version rows directly, with any label, any definition and `definition_source = 'reconstructed'`. | Forged history.                                                                                                                                                                |
| G8     | The version row carried no hash.                                                                                        | Confirmations had nothing on the row to bind to.                                                                                                                               |

## 2. Design

0023 adds only what 0021 and 0022 do not already do. 0021 already makes snapshots immutable and protects the evidence; 0022 already handles confirmations and the backtest gate. 0023 rebuilds neither.

- **Lineage.**
  - New columns: `parent_version_id`, `lineage` (`root`, `child`, or NULL for rows written before 0023), and `request_id`.
  - `definition_md5` is a generated stored column.
  - A composite FK `(parent_version_id, strategy_id)` → `(id, strategy_id)` keeps a parent inside the same strategy.
  - A shape constraint ties `lineage` to `parent_version_id`.
  - Rows written before 0023 keep `lineage` NULL. Their ancestry is **not guessed** from row order, and the UI says "Ancestry not recorded (saved before lineage tracking)".
- **One write path.**
  - `create_strategy(p_strategy, p_change_summary, p_authoring, p_request_id)` writes the strategy and its root v1.0 in one transaction.
  - `save_strategy_version(p_strategy_id, p_patch, p_change_summary, p_expected_version_id, p_request_id, p_authoring)` does the following, in this order:
    1. locks the strategy;
    2. replays a known request id;
    3. compares the current version with the one the trader edited from;
    4. refuses a stale save;
    5. checks the patch against a whitelist;
    6. refuses a no-op;
    7. bumps the version;
    8. writes a child of the current version.
  - Both functions are SECURITY INVOKER, so RLS still applies, and only `authenticated` can execute them.
  - The 0009 three-argument save still exists, but it raises `0A000`.
- **Write guards.** Two BEFORE triggers stop API roles (anon and authenticated) from inserting versions directly and from changing a strategy's rule columns or version outside the RPCs.
  - The RPCs mark their own writes with a transaction-local setting, `fortaflow.version_write = 'rpc'`.
  - `status`, `tags` and `stats` stay directly writable. Filing a strategy is not a new version.
- **Stale conflict = `PT409`, never `40001`.**
  - PostgREST retries a transaction that fails with `40001` (serialization failure) or `40P01` (deadlock).
  - A stale save fails the same way every time, so with `40001` the request never returned and the database backend looped.
  - Journey I found this; the psql-level tests could not, because they bypass PostgREST.
  - `PT409` is answered at once as HTTP 409, and the client maps it to `StaleVersionError`.
  - A catalog check (version_lineage.sql, section K) fails if any 0023 function raises a retried SQLSTATE. As a negative control, it fails against the earlier body.
- **Exact replay.**
  - `backtestService.run` resolves the version row once, by `(strategy_id, version)`.
  - It requires a confirmation and a stored definition, then runs `rulesOfVersion(definition)`.
  - The run is recorded against that same row. Recorded and replayed can therefore no longer differ, not even mid-run.
- **Client.**
  - `strategyService.create` and `duplicate` call `create_strategy`. Duplicate creates a root: the copy does not inherit the source's ancestry, and its summary names the source.
  - `saveVersion` sends the edited-from version id and a request id.
  - The builder keeps one request id per draft content, so a retried "Save" replays.
  - The strategy page shows a conflict panel with two explicit choices: "Re-apply my edit to vN" (re-bases on the current version) or "Discard my edit". Nothing is merged automatically.
  - The version history shows lineage.

## 3. Acceptance criteria → evidence (all local)

| FFB-006 criterion                                                  | Evidence                                                                                                                                                                                                       | Kind                              |
| ------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------- |
| A save creates a new immutable snapshot; earlier ones never change | version_lineage.sql A; journey I9 (v1.0 md5 unchanged after two edits)                                                                                                                                         | SQL behaviour, browser            |
| `definition_md5` always equals md5(definition)                     | version_lineage.sql A; check 0023                                                                                                                                                                              | SQL, catalog                      |
| Lineage root → child → child, exact parent                         | version_lineage.sql B; journey I1, I7, I8                                                                                                                                                                      | SQL, browser                      |
| Parent within the same strategy                                    | version_lineage.sql B (FK refusal)                                                                                                                                                                             | SQL negative                      |
| Exact attribution: a run keeps its version after later edits       | version_lineage.sql C; journey I4, I9                                                                                                                                                                          | SQL, browser                      |
| **A run replays the confirmed snapshot, not the live row**         | journey I15 (live row has no entry rules; the run produced 1,086 trades from the snapshot and names the snapshot); `tests/architecture/version-attribution.test.ts`; `tests/lib/backtest/versionRules.test.ts` | browser, architecture, unit       |
| Atomic create                                                      | version_lineage.sql D/A; journey I1                                                                                                                                                                            | SQL, browser                      |
| Retry-safe save and create                                         | version_lineage.sql D; concurrency cases 2 and 3; journey I2, I11                                                                                                                                              | SQL, concurrent sessions, browser |
| Concurrent edits: no lost update, no merge                         | concurrency case 1; version_lineage.sql E; journey I5, I6, I12                                                                                                                                                 | concurrent sessions, browser      |
| Explicit re-base after a conflict                                  | journey I7 (v1.2's parent is v1.1, the version re-based on)                                                                                                                                                    | browser                           |
| No-op save refused                                                 | version_lineage.sql E                                                                                                                                                                                          | SQL negative                      |
| A new version is unconfirmed and not backtestable                  | version_lineage.sql F; journey I10                                                                                                                                                                             | SQL, browser                      |
| Ownership / tenancy                                                | version_lineage.sql H; journey F (Sprint 03, cross-tenant)                                                                                                                                                     | SQL negative, browser             |
| Direct writes refused; status still writable                       | version_lineage.sql G; journey I13                                                                                                                                                                             | SQL negative, browser (real JWT)  |
| Legacy rows labelled, never guessed                                | version_lineage.sql I; journey I14                                                                                                                                                                             | SQL, browser                      |
| Backtest racing an uncommitted confirmation is refused             | concurrency case 4                                                                                                                                                                                             | concurrent sessions               |
| Privileges                                                         | version_lineage.sql K; function_privileges.sql                                                                                                                                                                 | catalog                           |
| Rollback restores the exact pre-0023 catalogue                     | lineage_rollback_parity.sql (at 0022: apply, rollback, compare; 0023 changed 5 items)                                                                                                                          | rollback parity                   |
| No retried SQLSTATE in any RPC                                     | version_lineage.sql K (+ negative control)                                                                                                                                                                     | catalog regression                |

### Results (2026-11-22, local)

| Gate                                                                                                                                                                                          | Result                                                                                                           |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| Fresh database 0001 → 0023 (PG 17)                                                                                                                                                            | builds                                                                                                           |
| SQL suites at 0023: rls, rls_core, ensure_rls, fk_indexes, advisor_hardening, function_privileges, parent_ownership, evidence_immutability, version_confirmation, version_lineage (43 checks) | all exit 0, no failed checks                                                                                     |
| 0023 check                                                                                                                                                                                    | 8/8 at 0023; 0/8 at 0022 (as designed)                                                                           |
| Concurrency (real parallel sessions)                                                                                                                                                          | 9/9                                                                                                              |
| Rollback parity (at 0022)                                                                                                                                                                     | pass                                                                                                             |
| Suites still passing at 0022: version_confirmation, evidence_immutability, function_privileges                                                                                                | pass                                                                                                             |
| Browser, real PostgREST 12.2.3 at 0023                                                                                                                                                        | journeys A–H 104/104; journey I 15/15                                                                            |
| `bun test tests`                                                                                                                                                                              | 1,900 pass, 0 fail                                                                                               |
| `tsc --noEmit`, `check:edge`, `vite build`                                                                                                                                                    | pass                                                                                                             |
| `eslint .` and `check:tests`                                                                                                                                                                  | no new findings compared with the Sprint 03 base (that base carries inherited debt which PR #14 fixes at source) |

What is real and what is mocked in the browser runs is listed in `tests/browser/sprint03/README.md`: Auth, market data and the model are mocked; PostgREST, Postgres, RLS, triggers and RPCs are real.

## 4. Deploy order and rollback

1. Staging must first be at 0022, through the owner runner `scripts/staging/apply-0020-0022.sh`.
2. Apply **0023 and the app code together**. Neither is safe without the other:
   - **App before 0023.** The new client calls `create_strategy` and the six-argument save, which don't exist yet, so saves fail.
   - **0023 before the app.** The old client's direct version insert and its three-argument save are refused (`42501` / `0A000`), so saves fail.
   - **Either way, nothing is corrupted.** Saves fail closed until both are deployed. Plan a short window and deploy the app immediately after 0023.
3. Verify with the 0023 check (8/8), then run journey I's flows by hand on Staging.
   - Confirm that a stale save returns **HTTP 409 at once** on the hosted PostgREST. This was verified only on PostgREST 12.2.3 locally.
4. **Rollback.**
   - `supabase/rollback/0023_rollback.sql` drops 0023's objects and restores 0009's save body verbatim. Parity has been proven locally.
   - The app must be rolled back with it, for the same reason as step 2.
   - Version rows written while 0023 was live keep their data. Only the lineage columns go.

## 5. Not done / not verified

- **Hosted.** Nothing has been applied or tested on Staging. It was last confirmed at 0019, and 0020–0022 are still pending the owner runner.
- **Lineage of duplicates.** A copy is a root, and its summary names the source. No cross-strategy "copied from" link is stored.
- **Rows written before 0023.** These stay without lineage. Backfilling it would mean guessing, which the brief forbids.
