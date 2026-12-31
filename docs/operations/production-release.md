# Production release: the one procedure

**Nothing here has been done. No gate is approved, no production backup exists, and account deletion is off.**
Each gate needs its own written approval by the owner ([`approval-register.md`](approval-register.md)). Approving one does not approve the next.

This page replaces the sequence in `release-runbook.md`. It covers pull requests #39 to #48 and the release tools on top of them.

## 1. What is released

|                  | Production, read 24 December 2026                                                                                         | After this release                                                     |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| App              | `c33cd094cdfb0ea17b8960c4eb8fce65b06af757` (`main`)                                                                       | The approved commit, every new switch off                              |
| Database         | 0000 to 0024, 25 rows in the ledger                                                                                       | The same and the seven migrations below                                |
| Functions        | `connector` v5, `integrations` v7, `broker` v10, `coach` v7, `chart-vision` v3, `market-data` v9, `strategy-interpret` v1 | New versions of the same, and `account-data`, which refuses everything |
| Account deletion | Does not exist                                                                                                            | Installed, and **off**                                                 |

**One tree, not ten merges.** #46 contains #45, which contains #39 to #44; #47 and #48 are stacked on it. The approved commit is the head of the last pull request in that stack.

### Migrations: this order and no other

| Order | Migration                      | Needs | Why here                                                                     |
| ----- | ------------------------------ | ----- | ---------------------------------------------------------------------------- |
| 1     | 0031 connection disconnect     | 0024  | The new `connector` and `integrations` fail without it                       |
| 2     | 0028 backtest attempts, health | 0024  |                                                                              |
| 3     | 0029 account deletion          | 0024  |                                                                              |
| 4     | 0030 product events            | 0028  | Has to come **after 0027, if 0027 will ever be applied**: decide first (R-1) |
| 5     | 0032 deletion coverage         | 0029  |                                                                              |
| 6     | 0033 deletion history          | 0032  |                                                                              |
| 7     | 0034 restore gate              | 0033  | Installed, not armed. Arming is part of gate 6                               |

The machine-readable order, with the SHA-256 of every file, is `scripts/ops/release/order.txt`. `migrate.sh` follows it and refuses anything else.

**Not in this release:** 0025 (belongs to #34, not on `main`), 0026 (volume alerts) and 0027 (journal attribution). So **never run `supabase db push`**: it would apply 0026 and 0027 as well.
The request for this work named 0027 to 0032. The real range is 0028 to 0034.

### Functions: this order

| Order | Function                | `verify_jwt` | Needs              | Secrets it reads (names only)                                                                                                                                                                                       |
| ----- | ----------------------- | ------------ | ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1     | `connector`             | **false**    | 0031               | none of ours                                                                                                                                                                                                        |
| 2     | `integrations`          | true         | 0031               | `INTEGRATIONS_ENCRYPTION_KEY`, `INTEGRATIONS_ALLOWED_ORIGINS`; optional `INTEGRATIONS_ENCRYPTION_KEY_PREVIOUS`, `RUN_JOBS_SECRET`, `INTEGRATIONS_BUDGET_MS`, `INTEGRATIONS_MAX_ATTEMPTS`, `INTEGRATIONS_TIMEOUT_MS` |
| 3     | `broker`                | true         | nothing            | `CTRADER_CLIENT_ID`, `CTRADER_CLIENT_SECRET`                                                                                                                                                                        |
| 4     | `coach`, `chart-vision` | true         | nothing            | `ANTHROPIC_API_KEY`, `ANTHROPIC_MODEL`                                                                                                                                                                              |
| 4     | `market-data`           | true         | nothing            | `MARKET_DATA_OWNER_USER_ID`: the owner's FortaFlow account id. Not set: nobody gets prices                                                                                                                          |
| 5     | `strategy-interpret`    | true         | nothing            | the same two, and `ALLOWED_ORIGINS`                                                                                                                                                                                 |
| 6     | `account-data`          | true         | 0029, 0031 to 0034 | `ALLOWED_ORIGINS` and the six settings in gate 7. **Leave those six unset**                                                                                                                                         |

Supabase sets `SUPABASE_URL`, `SUPABASE_ANON_KEY` and `SUPABASE_SERVICE_ROLE_KEY` itself. **Never change `INTEGRATIONS_ENCRYPTION_KEY`:** every stored exchange key becomes unreadable.
**`market-data` may go first, on its own, with approval R-5.** It needs no migration, and until then the live version asks Yahoo for any signed-in user.
Never deploy `vie-alerts` here, and never run `functions deploy` without a name.

### Switches in the app

All are off unless the value is exactly `true`. None is set in Vercel today, and this release sets none before gate 7.
They only show or hide screens. They grant nothing, and **none of them can turn deletion on**: `scripts/e2e/flag-matrix.mjs` tries all 32 combinations.

| Switch                                | Needs                              | When                                             |
| ------------------------------------- | ---------------------------------- | ------------------------------------------------ |
| `VITE_ACCOUNT_DATA_UI_ENABLED`        | 0029, 0031 to 0034, `account-data` | Gate 7                                           |
| `VITE_BACKTEST_ATTEMPTS_ENABLED`      | 0028                               | Later, own approval (changes the privacy notice) |
| `VITE_PRODUCT_MEASUREMENT_ENABLED`    | 0030                               | Later, own approval (D7, D9)                     |
| `VITE_JOURNAL_ATTRIBUTION_UI_ENABLED` | 0027                               | Not in this release                              |
| `VITE_VIE_ALERTS_UI_ENABLED`          | 0026                               | Not in this release                              |

## 2. How to go through the gates

The gates run in this order: **1, 2, 3, 4, 5, 8, then 6, 7 and 8 again.** The app goes live in the first gate 8. Deletion can wait for months; nothing else depends on it.

- Gates 2 to 5 belong in one sitting. Stopping after any of them is safe, with one exception: new functions without 0031.
- Two people: one types, one reads this page aloud and writes the evidence.
- **Evidence** goes in a dated folder outside Git, with no password, token, name, email address or customer row in it. Use roles ("operator", "custodian 1").
- **A stop condition stops everything.** Nobody decides alone to go on. There is no "later".
- Work from a clean checkout of the approved commit:

```bash
git fetch origin && git switch --detach <approved commit> && git status --porcelain   # prints nothing
bun install --frozen-lockfile
```

## Gate 1. Backup, and a restore that was checked

|                           |                                                                                                                                                                                                                                                                                |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **Needs**                 | Approval G1. DD-12 and DD-13: two named custodians, a place for the file, another for the passphrase. A trusted computer with an encrypted disk, Docker, Node.js, openssl, curl and git. The database password. If nobody has it, stop: resetting it is a change to production |
| **Changes in production** | Nothing                                                                                                                                                                                                                                                                        |

```bash
bash scripts/ops/backup-gate/backup-gate.sh --preflight     # looks only: project, connection, permissions, objects
bash scripts/ops/backup-gate/backup-gate.sh --production    # backs up, restores twice on this computer, checks, encrypts
```

Without the repository on that computer: `scripts/ops/release/package.sh <new folder>` makes a folder with everything and a list of checksums. Older packages (`fortaflow-backup-gate.zip`, `-v2.zip`) are out of date. Do not use them.

|              |                                                                                                                                                                                                                              |
| ------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Expected** | Preflight: no line starts with `STOP`. Then `RESULT: RESTORED AND VERIFIED ON THIS COMPUTER`. The script also applied this whole release to the restored copy, rolled it back to an identical database, and applied it again |
| **Record**   | `evidence.txt`, the SHA-256 of the encrypted file, where it is (role and place), and the log line in `backup-restore-runbook.md`                                                                                             |
| **Stop if**  | Any `STOP`; the ledger is not 0000 to 0024; **uploaded files exist** (copy them first, the backup does not hold them); the backup is 24 hours old before gate 2 is finished                                                  |
| **Undo**     | Nothing to undo. Delete a failed or unused file and log it                                                                                                                                                                   |

This proves that the data restores on a local copy. It is **not** a certified recovery: see [`recovery-certification.md`](recovery-certification.md).

## Gate 2. Migrations

|                           |                                                                                                                                                      |
| ------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Needs**                 | Gate 1, less than 24 hours old. Approvals **G2a** for 0031 and **G2b** for the other six, separately. R-1 decided: is 0027 ever going to be applied? |
| **Changes in production** | The database. Today's app and functions go on working with all seven applied                                                                         |

```bash
bash scripts/ops/release/migrate.sh status production                                  # what is applied, and the audit before
bash scripts/ops/release/migrate.sh apply  production 0031 <folder>/evidence.txt        # asks for the password; it is never shown
bash scripts/ops/release/migrate.sh status production                                  # the audit after
# G2b: the same command for 0028, 0029, 0030, 0032, 0033, 0034, one at a time, in this order
```

|              |                                                                                                                                                                                                                                                                                                                                                               |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Expected** | `DONE  apply <version>` with `1 of 7` up to `7 of 7`. Audit before: any "owner differs" row is 0. Audit after 0031: every `problem` row is 0. After 0034, `select public.database_gate_state()` says `unarmed`                                                                                                                                                |
| **Record**   | Every `DONE` line, both audits, and `select version from supabase_migrations.schema_migrations order by 1`                                                                                                                                                                                                                                                    |
| **Stop if**  | `STOP`: nothing changed; find out why. `UNKNOWN`: the connection broke at the end; look at the ledger before anything else. An "owner differs" row that is not 0: a security incident. A lock timeout twice in a row: somebody is using the database                                                                                                          |
| **Undo**     | `migrate.sh rollback production <version>`, newest first. **Functions first, if gate 3 was started.** 0029, 0030, 0032 and 0033 refuse while they hold receipts or consents, and 0034 while the database is closed or a deletion began in the last 2 h 10 min. Do not force them: fix forward. Undoing 0031 loses which computers confirmed that they stopped |

## Gate 3. Edge Functions

|                           |                                                                                                                                                                                                                                            |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **Needs**                 | Gate 2. Approval **G3a** for `connector` and `integrations`, **G3b** for the rest. The Supabase CLI signed in. The names in `secrets list` include `INTEGRATIONS_ENCRYPTION_KEY` and `INTEGRATIONS_ALLOWED_ORIGINS` with the app's address |
| **Changes in production** | The functions                                                                                                                                                                                                                              |

```bash
R=mviixxdgkwjbkqnsozkr
bunx supabase functions list --project-ref $R            # before: versions and verify_jwt
bunx supabase secrets list  --project-ref $R             # names and digests only
# Keep what is live now, for each function, in a folder of its own outside the repository:
(cd <folder>/before && bunx supabase functions download connector --project-ref $R)
# G3a, in this order. Name each function: a bare "deploy" deploys all of them.
bunx supabase functions deploy connector    --project-ref $R
bunx supabase functions deploy integrations --project-ref $R
```

**Go through gates 4 and 5 now.** Then G3b, one at a time: `broker`, `coach`, `chart-vision`, `market-data`, `strategy-interpret`, and `account-data` last.

|              |                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| ------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Expected** | Each is ACTIVE with a higher version. **`connector` has `verify_jwt` false, every other one true**                                                                                                                                                                                                                                                                                                                                                                          |
| **Record**   | Both lists, before and after, and the commit                                                                                                                                                                                                                                                                                                                                                                                                                                |
| **Stop if**  | `connector` shows `verify_jwt` true: **every paired computer is locked out.** Deploy it again from the repository root, where `supabase/config.toml` is read. Any of the six deletion settings exists already                                                                                                                                                                                                                                                               |
| **Undo**     | `integrations` and `connector`: deploy from `c33cd09`, **before** undoing 0031. `broker`: deploy from #40's head `a21ee3ec911a427b3be9fd66e50a8299d75f9b76`, **never from `c33cd09`, which would bring MetaApi back**. `market-data`: **never from the copy or from `c33cd09`, which would bring Yahoo back for every user**; delete the owner setting instead, and it refuses everybody. Others: from the copy kept above. `account-data`: leave it; it refuses everything |

## Gate 4. The hosted functions really work

The tests ran this source under Bun. Supabase runs it under Deno behind its own gateway. **Needs** G4 and two test accounts, never a customer's.

| #   | Check                                                                     | Pass                                                                                  |
| --- | ------------------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| B1  | `functions list`                                                          | `connector` above v5, `integrations` above v7, both ACTIVE                            |
| B2  | `verify_jwt`                                                              | `connector` false, `integrations` true                                                |
| B3  | Download the deployed source and compare it with the approved commit      | Identical                                                                             |
| B4  | `POST` to `connector` without a token, then with a made-up one            | 401 with the function's own message, not the gateway's "Missing authorization header" |
| B5  | `POST` to `integrations` without a token                                  | 401                                                                                   |
| B6  | Test account: connect MetaTrader 5, disconnect, disconnect again          | 200 each time; `outcome` is `disconnected`, then `already_disconnected`               |
| B7  | Second test account disconnects the first one's connection                | The same answer as for an id that does not exist. The first connection is unchanged   |
| B8  | `scripts/ops/connection-audit.sql`                                        | Every `problem` row is 0                                                              |
| B9  | Function logs for the last hour                                           | No unexpected error. `ZD001` is the write fence working                               |
| B10 | After G3b: `broker` with a MetaTrader sign-in; then its list of providers | 410; `mt` is false, and cTrader is as before                                          |
| B11 | After G3b: `account-data` with a signed-in test account                   | 503 "Account deletion is paused. Nothing was deleted." The account still works        |
| B12 | After G3b: `market-data` with a test account, then `EUR/USD` as the owner | 403 (503 while the setting is missing); then 400, no licensed source                  |

|              |                                                                                                                                                       |
| ------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Commands** | `curl -si -X POST https://mviixxdgkwjbkqnsozkr.supabase.co/functions/v1/connector` and the same for `integrations`; the rest in the app or as written |
| **Record**   | One line for each row: time, status code, pass or fail. No tokens                                                                                     |
| **Stop if**  | Any row fails. B7 failing is a security incident                                                                                                      |
| **Undo**     | Gate 3, then gate 2                                                                                                                                   |

**cTrader:** production had no cTrader connection when it was last looked at. B10 shows that the function answers, not that a real cTrader account syncs. That needs somebody with one.

## Gate 5. A real Windows computer with MetaTrader 5

Everything so far used a stand-in for the terminal. **Needs** G5, a Windows computer, a **demo** account and a FortaFlow account made for the test.

**Before the first gate 8 the live app is the old one,** which does not show "Confirmed". Look with this instead; it returns no name and no account number:

```sql
select c.status, d.revoked_at is not null as access_removed, d.refused_at is not null as refused, d.unpaired_at is not null as unpaired
  from public.connector_devices d join public.provider_connections c on c.id = d.connection_id where c.id = '<id of the test connection>';
```

| #   | Do                                                    | Pass                                                                              |
| --- | ----------------------------------------------------- | --------------------------------------------------------------------------------- |
| A1  | Install connector 0.2.0, `pair`, `run`                | The computer is online, with the demo account's real trades                       |
| A2  | Disconnect in the app while `run` is active           | `run` stops by itself with exit code 2; `refused` is true. No new trade is stored |
| A3  | Start `run` again, then try the old pairing code      | Both are refused                                                                  |
| A4  | Connect again as a new connection and pair            | Works, and the old history is untouched (count it before and after)               |
| A5  | `unpair` with the network on                          | `%LOCALAPPDATA%\FortaFlow\connector\device.json` is gone; `unpaired` is true      |
| A6  | Pair again, turn the network off, `unpair`            | The file is gone, exit code 1, and the message says to use Retire                 |
| A7  | Disconnect while the computer is asleep, then wake it | Both false until it wakes, then `refused` is true                                 |
| A8  | Repeat A1 and A2 with connector 0.1.0                 | It stops when refused                                                             |
| A9  | Close MetaTrader while `run` is active, then open it  | The page says the terminal is offline, then it recovers                           |
| A10 | Look at the demo account in MetaTrader                | No order was placed or changed                                                    |

|              |                                                                                                                      |
| ------------ | -------------------------------------------------------------------------------------------------------------------- |
| **Commands** | On Windows: `python -m fortaflow_connector pair`, `run`, `unpair`                                                    |
| **Record**   | Windows version, MetaTrader build, Python version, connector commit, date, the tester's role, the result of each row |
| **Stop if**  | Any row fails, above all A2, A3 or A10                                                                               |
| **Undo**     | Gate 3, then gate 2                                                                                                  |

After the first gate 8, repeat A2 and A7 and read "Not confirmed yet" and "Confirmed" on the page itself.

**A disconnect here says nothing about MetaApi.** No record shows that the last MetaApi account was deleted, the token revoked, the `METAAPI_TOKEN` secret removed, or the affected person told. Treat the token as valid. The five steps are in `f3-broker-function-metaapi.md` (D23), and only the owner can do them.

## Gate 6. Record stores, witness, checkpoint, and arming the gate

**Needs** approval G6 for each line below, and DD-1 to DD-3, DD-10, DD-17 to DD-19 decided. Follow section 3 of [`deletion-activation-checklist.md`](deletion-activation-checklist.md) line by line. In short:

| Step                                                                                        | Command                                                                                                            | Expected                                                                                              |
| ------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------- |
| 6.1 Remove `backup_20261213`: G6a, by a named operator who is not the approver              | Conditions in `release-runbook.md`, then `drop schema backup_20261213 cascade;`                                    | `select place, problem from public.personal_data_places() where problem is not null;` returns nothing |
| 6.2 Set up the stores and the witness: G6b. **May cost money. No provider has been chosen** | `bun scripts/ops/check-record-stores.ts`                                                                           | Passes, and people have answered "What no check can confirm"                                          |
| 6.3 The custodian makes the signing key on their own computer                               | `bun scripts/ops/deletion-seal.ts key --out <file>`                                                                | Prints a public key. The private key and the passphrase are kept apart                                |
| 6.4 Arm the gate: G6c, after Supabase has said what its own maintenance and restores do     | Paste `scripts/ops/gate-arm.sql` into the dashboard's SQL editor, as `postgres`                                    | `select public.database_gate_state()` says `open`, and the app works                                  |
| 6.5 First checkpoint, signed and published                                                  | `account-deletion.ts checkpoint --first`, `deletion-seal.ts sign --first`, `account-deletion.ts publish`, `verify` | `verify` says OK                                                                                      |
| 6.6 New backup and restore: **gate 1 again**                                                | As gate 1                                                                                                          | "the copy closed itself"                                                                              |
| 6.7 A full recovery rehearsal                                                               | [`recovery-certification.md`](recovery-certification.md)                                                           | Its report is complete and signed                                                                     |

|             |                                                                                                                                                                                                                                                               |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Record**  | The output of each command, the public key, the checkpoint number and fingerprint. Never a token, private key or passphrase                                                                                                                                   |
| **Stop if** | One person or one password manager can change two of the places; the state after 6.4 is not `open`; the app answers 503; `verify` is not OK                                                                                                                   |
| **Undo**    | 6.4, with deletion off and the state `open`: `alter role authenticator reset pgrst.db_pre_request; notify pgrst, 'reload config';`. The state is then `unarmed`. 6.1 cannot be undone, except from the backup. 6.2: keep the stores if any record was written |

**Once armed, the app closes itself if Supabase moves or restores the project.** It stays closed until somebody has gone through the recovery steps. There is no way around that (DD-19).

## Gate 7. Switching account deletion on

**Needs** gates 1 to 6 and 8, **every** DD in the first table of the register decided, the legal review of DD-6 to DD-9, and approval G7. Then section 4 of the checklist.

All of these are function settings. **None has a default, and if one is missing every deletion is refused:**

| Setting                                      | Value               | State                                  |
| -------------------------------------------- | ------------------- | -------------------------------------- |
| `DELETION_RECORD_STORES`, `DELETION_WITNESS` | From 6.2 and 6.3    | Not chosen                             |
| `ACCOUNT_DELETION_SIGN_IN_SECONDS`           | 300                 | **Proposed, pending approval** (DD-4)  |
| `ACCOUNT_DELETION_HOLD_HOURS`                | 24                  | **Proposed, pending approval** (DD-5)  |
| `DELETION_CHECKPOINT_MAX_AGE_HOURS`          | 168                 | **Proposed, pending approval** (DD-18) |
| `ACCOUNT_DELETION_ENABLED`                   | `true`, last of all | **Not approved** (DD-11)               |

```bash
bunx supabase secrets set --project-ref mviixxdgkwjbkqnsozkr --env-file <file on an encrypted disk, deleted afterwards>   # all but the last
bunx supabase secrets set --project-ref mviixxdgkwjbkqnsozkr ACCOUNT_DELETION_ENABLED=true                               # only when the rest is done
```

|              |                                                                                                                                                                                                                                               |
| ------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Expected** | Before the last setting: a deletion still answers "paused". After it: the four test accounts of checklist line 4.4 are deleted with a receipt that says `completed`, and `verify` is OK. Then the notice, then `VITE_ACCOUNT_DATA_UI_ENABLED` |
| **Record**   | Receipt numbers, `verify`, the new checkpoint, date and role of the approver                                                                                                                                                                  |
| **Stop if**  | Any answer other than those; `history_unproven` or `records_conflict`; anything is missing in the checklist                                                                                                                                   |
| **Undo**     | `bunx supabase secrets unset --project-ref mviixxdgkwjbkqnsozkr ACCOUNT_DELETION_ENABLED`. It works at once, and nothing else has to be undone. A completed deletion cannot be undone                                                         |

## Gate 8. The app, smoke tests and being able to go back

Runs twice: after gate 5 to publish the app, and after gate 7. **Needs** G8, and the first time also D1 with D5: **the merge publishes the new privacy notice.**

**Merging deploys.** Use merge commits, never squash or rebase, from the top of the stack down: each pull request into the branch below it, and #46 into `main` last. Only that last merge changes production.
Vercel's free plan allows 100 deployments a day over all branches; check that there is room. #39 to #45 are then contained in `main`; close by hand those that stay open.

```bash
git fetch origin && git diff --exit-code <approved commit> origin/main     # after the last merge: prints nothing
```

| #   | Smoke test, with test accounts                                        | Pass                                                                                                             |
| --- | --------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| S1  | Vercel                                                                | Production serves the merge commit. The id of the previous deployment is written down                            |
| S2  | Sign up, sign in, sign out                                            | Works                                                                                                            |
| S3  | Open a strategy and its versions; run a short backtest and cancel one | Works                                                                                                            |
| S4  | Add a trade with an image; see earlier imported trades                | Works, and the count is as before                                                                                |
| S5  | Sign in as a second account                                           | Nothing of the first is visible                                                                                  |
| S6  | Settings and Privacy                                                  | No export, deletion or measurement panel. The notice has the approved text and date                              |
| S7  | Connected accounts                                                    | The test connection shows "Confirmed"; cTrader is offered as before                                              |
| S8  | `connection-audit.sql`; function logs                                 | `problem` rows are 0; no new errors                                                                              |
| S9  | Preflight of gate 1 again                                             | No `STOP`                                                                                                        |
| S10 | Going back                                                            | Somebody other than the operator has found the previous deployment and the rollback commands, and could run them |

|             |                                                                                                              |
| ----------- | ------------------------------------------------------------------------------------------------------------ |
| **Record**  | Commit, both deployment ids, the last migration, the result of S1 to S10                                     |
| **Stop if** | Production serves another commit (wait, do not go on); S5 fails (security incident); any other row fails     |
| **Undo**    | Promote the previous Vercel deployment. The database and the functions can stay: the old app works with them |

**Going back in general:** app first, then functions, then database. Never an older database under newer functions. If gate 6 armed the gate, a restored backup starts closed.

## 3. How this was checked

Only on local and CI databases with test data. **Production was read, never written.**

| What                                                                                                                                                                                                                                             | Where                                                                                 |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------- |
| From 0024 with production's extra schema and ledger columns: every step forwards, every wrong order refused, every step back to an identical database, a broken connection, a lock, three operators at once, a changed file, receipts that block | `scripts/ops/release/rehearse-release.ts`                                             |
| Backup and restore before, during and after the release, also armed                                                                                                                                                                              | The same                                                                              |
| The acceptance report notices 15 kinds of damage                                                                                                                                                                                                 | The same                                                                              |
| Repeating deletions after a restore, with missing, changed and forged records, stopped halfway, and two at once                                                                                                                                  | `scripts/ops/replay-drill.ts`                                                         |
| All 32 combinations of the app's switches; all 64 of the server's settings                                                                                                                                                                       | `scripts/e2e/flag-matrix.mjs`, `tests/functions/account-data/settings.test.ts`        |
| Today's live app (`c33cd09`) on the database after gate 2                                                                                                                                                                                        | Once, by hand, on 24 December 2026: its database, research and strategy suites passed |
| This page and the tools agree; nothing is marked approved; no credentials                                                                                                                                                                        | `tests/operations/releasePackage.test.ts`                                             |
