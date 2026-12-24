# Runbook: account export and deletion

**Self-service deletion is paused.** Nothing on this page is live: migrations 0029, 0031, 0032, 0033 and 0034 are
not applied to production, `account-data` is not deployed and the app's switch is off. Until the owner
approves turning it on, a person who asks to be deleted goes through "Delete an account by hand".

| Switch                                        | Where           | What it does                                                                           |
| --------------------------------------------- | --------------- | -------------------------------------------------------------------------------------- |
| `ACCOUNT_DELETION_ENABLED`, exactly `true`    | Function secret | Without it the function refuses every request and reads nothing                        |
| `DELETION_RECORD_STORES`                      | Function secret | Two places outside this project for deletion records. Not chosen yet                   |
| `ACCOUNT_DELETION_SIGN_IN_SECONDS`, 60 to 900 | Function secret | How recent the sign-in must be. **No default: without it every request is refused**    |
| `ACCOUNT_DELETION_HOLD_HOURS`, 1 to 168       | Function secret | The wait after a password, email or phone change. **No default either**                |
| `DELETION_WITNESS`                            | Function secret | One more place, apart from the stores, with the custodian's public key. Not chosen yet |
| `DELETION_CHECKPOINT_MAX_AGE_HOURS`, 1 to 744 | Function secret | How old the newest signed checkpoint may be (proposed: 168). **No default either**     |
| `scripts/ops/gate-arm.sql`                    | Database, once  | From then on a restored copy closes itself. Without it every deletion is refused       |
| `VITE_ACCOUNT_DATA_UI_ENABLED=true`           | Vercel          | Shows the export and the delete button                                                 |

Turn deletion on only by going through `deletion-activation-checklist.md`, line by line. Setting the switch alone turns nothing on: with
any of the others missing, every request is refused.

## Who may delete

Having a session is not enough: it can be old, on a shared computer, or stolen. The function asks for all of these, and reads
nothing about the person's data before they are met:

- a token that Supabase Auth accepts, from a sign-in **in the last few minutes** (proposed: 5). Renewing a session does not make it recent.
  Only a password or a provider such as Google counts, not an emailed link or code;
- no change of password, email, phone, Google account, passkey or second factor, **removing one included, in the last hours** (proposed: 24). Otherwise somebody with a stolen session
  could set a password of their own and sign in with it. It also holds up a person who has just reset a forgotten password; they wait, or go by hand;
- the second factor as well, if the person has set one up. The app asks for the code of an authenticator app. It cannot ask for another
  kind, and a recovery code does not count: those people go by hand;
- the account's own email address, typed again.

The sign-in is used up by the request, also when the deletion is refused, so a captured request cannot be sent again. Just before the
first thing is removed, every session of the person is ended. A computer that is still signed in can read for up to an hour
until its token runs out, but only until the account is gone, and it cannot renew. Uploads for that person are refused from then on, and for
2 hours and 10 minutes if the deletion stops halfway, because upload links made before last 2 hours.

If Supabase Auth does not answer, or answers with an error, the request is refused with "try again". It is never taken for a yes.

With a password, the app asks for it in the dialog. Without one, the dialog has "Sign in with Google again", which comes back to the same dialog. Coming back
deletes nothing: the email address still has to be typed and the button pressed. If another Google account comes back, the app says so and nothing is deleted.

**What Google does not tell us:** whether the password was typed. On a computer that is still signed in to Google, one click is enough. Google gives an ordinary app no way to
demand more. So for these accounts, whoever sits at such a computer and knows the email address can delete the account (DD-20).
**5 minutes and 24 hours are proposals, not approved numbers** (DD-4 and DD-5 in `deletion-decision-register.md`).

An operator who deletes by hand (below) skips all this, so step 1 there is what protects the person.

## How a deletion works

1. **Look everywhere.** `account_data_audit` reads every table in every schema and searches whole rows
   for the person's id, email and phone, whatever the columns are called. It stops, with nothing deleted, if:
   - a schema, table, bucket or database is not in `personal_data_registry` (`coverage_unknown`);
   - it may not read one, or one is locked (`coverage_unknown`);
   - a copy or a stray file holds the person and deleting the account would leave it (`copies_remain`).
2. **Compare the history** with every place outside. If any place knows a deletion that the database does not, or another one under the same number,
   or has lost one that it had confirmed, stop (`records_conflict`). One place is enough to stop it, also if two others agree.
   Ask the witness the same, and for a recent checkpoint signed by the custodian. If there is none, or it is too old, or the gate is not armed, stop (`history_unproven`).
   Then **save a record** in at least two places that the deletion is starting. If fewer than two confirm, stop.
3. End every session. Delete files, close the connections, delete the login (every linked table follows), erase sign-in history that
   names the person, then delete files again.
4. **Look everywhere again,** and save the result outside. Only an empty answer with the result saved in two places is `completed`. The
   database refuses any other `completed`.

No file can be added to the folder of an account that is gone, whatever session or upload link is used.

A row in **another** person's account that mentions this one, such as a note, is theirs. It stays, does not stop the
deletion, and is counted in the receipt under `mentioned`.

## The export

It runs in the person's browser under their own permissions and stops at any failed read. The server lists what it
holds (`my_data_coverage`). Anything not in the file and not listed as left out makes the file, its README and the
page say it is **incomplete**. Rows from a registered copy such as `backup_20261213` are in the `copies` folder. An unknown
table is counted but not opened: its rows could belong to anyone. If a person gets an incomplete file, run `check`
(below), find their rows by hand and send them the rest.

## Delete an account by hand

Needs 0029, 0031, 0032, 0033 and 0034 on that database, the gate armed, and a first signed checkpoint. **Production has none of them yet.** If a request arrives first, record
the date, tell the person it was received, and ask the owner to approve the migrations. Do not improvise with SQL:
nothing would check the result.

You need: the owner's approval for this person, a trusted computer, this repository at the approved commit, and
two folders on **different disks**, outside any repository, that the two custodians hold. Also the witness: a third folder on another disk, or the place in `DELETION_WITNESS`.

1. **Confirm who is asking.** They must write from the account's own email address, or sign in. Find their id in
   Supabase, Authentication, Users. Offer the export first.
2. **Look.** This changes nothing:

   ```bash
   export SUPABASE_URL=https://mviixxdgkwjbkqnsozkr.supabase.co
   read -rs SUPABASE_SERVICE_ROLE_KEY && export SUPABASE_SERVICE_ROLE_KEY   # type or paste; not shown
   bun scripts/ops/account-deletion.ts check --project mviixxdgkwjbkqnsozkr.supabase.co --user <id>
   ```

3. **Deal with every disconnected copy it lists.**
   - `blockers`: a place nobody has classified. Find out what it is. Either it is removed, with the owner's approval, or a
     migration adds it to `personal_data_registry`. Never classify something as `none` to get past this.
   - `manual`: rows of this person in a known copy. The owner approves the removal. Then one person runs it and another reads
     it first, one table at a time:

     ```sql
     begin;
     delete from <schema>.<table> where <id column> = '<id>';   -- must report the number `check` gave
     commit;                                                    -- any other number: rollback
     ```

     `backup_20261213` is not to be changed at all yet, not even for one person (`release-runbook.md`, its section on that copy).

   - Other companies. FortaFlow cannot delete there. Tell the person to ask them: Anthropic (what was sent to the AI
     features), and the broker or exchange they connected (Binance, Bybit, Coinbase, cTrader, Kraken, OKX). Yahoo and
     Binance also supply prices; no account detail is sent for that. Supabase and Vercel keep request logs, which can contain
     the person's random id, for as long as their plans say.
   - Copies this cannot see: downloads, spreadsheets, support messages, other computers. Ask each person with
     access, and note their answers.

4. **Delete.** Run `check` again until it says OK, then:

   ```bash
   bun scripts/ops/account-deletion.ts delete --project mviixxdgkwjbkqnsozkr.supabase.co --user <id> \
     --records /path/to/first --records /path/to/second \
     --witness /path/to/witness --key "<public key>" --max-age <approved hours>
   ```

   **Write down the number and code it prints** (`--known-last`), where nobody who can change a record can change it.

5. **Verify.** It is finished only if the tool printed `COMPLETED` and exited with 0. Anything else: see the next table.
6. **Record** the date, receipt number, both people's names and the copies handled. No name, email or id of the person
   deleted. Then tell the person, including that encrypted backups still hold them until those expire.
7. `unset SUPABASE_SERVICE_ROLE_KEY SUPABASE_DB_URL`.

## When it does not finish

Running it again is always safe, also after the login has gone.

| Receipt                                | Meaning                                                                    | Do                                                                                          |
| -------------------------------------- | -------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| `blocked`, `coverage_unknown`          | Nothing was deleted. `blockers` names the places                           | Step 3                                                                                      |
| `blocked`, `copies_remain`             | Nothing was deleted. `residual` names the copies                           | Step 3                                                                                      |
| `blocked`, `record_failed`             | Nothing was deleted. Fewer than two record stores confirmed                | Fix the store, try again                                                                    |
| `blocked`, `records_conflict`          | Nothing was deleted. A place outside contradicts the database              | **Stop all deletions.** Do not try again. "When the records do not agree" below             |
| `blocked`, `history_unproven`          | Nothing was deleted. No recent signed checkpoint, or the gate is not armed | A new checkpoint, signed and published (below). `verify` first                              |
| `blocked`, `sessions_failed`           | Nothing was deleted. The person could not be signed out everywhere         | Try again                                                                                   |
| `blocked`, `remote_cleanup_failed`     | Nothing was deleted; there is an old MetaTrader row                        | The person may go on (`--without-third-party`), and should change their MetaTrader password |
| `blocked`, `storage_failed`            | The login still exists; some files may be gone                             | Check Storage, then try again                                                               |
| `incomplete`, `auth_delete_failed`     | Files are gone, the login is not                                           | Try again                                                                                   |
| `incomplete`, `residual_found`         | The login is gone, something is left                                       | `residual` names the tables. Remove those rows as in step 3, then run it again              |
| `incomplete`, `coverage_unknown`       | The login is gone; a place appeared that nobody classified                 | Step 3, then run it again                                                                   |
| `incomplete`, `audit_failed`           | The login is gone; the last look did not work                              | Run it again                                                                                |
| `incomplete`, `record_failed`          | Everything is gone, but fewer than two stores have the result              | `save` (below) completes the receipt                                                        |
| `started`, more than a few minutes old | It stopped midway. With `deleting_at` set, data may be gone already        | Run it again                                                                                |

After the login has gone, a new run knows only the person's id. A copy that holds nothing but an email address is then found
only because its table is unclassified. So settle every blocker **before** step 4.

An old MetaTrader row means the retired bridge may still hold a copy of the login. The client that could
delete it was removed (F-3), so the owner has to delete that account at the bridge. Production had no such
rows on 23 December 2026.

A receipt has no name, email or user id. Given a user id, find it with
`subject_digest = public.account_subject_digest('<id>')`. A finished receipt cannot be changed; each run makes a new one.

## Deletion records outside the database

If the database is lost, its receipts are lost, and a restored backup brings deleted people back. So each record is also kept
in at least two separate places. **Two must confirm before anything is deleted, and two before it is "completed".** With exactly
two places, either one being down holds deletions up. Set up a third to avoid that.

A record holds: a receipt number, the SHA-256 of the person's random id, dates, the result, and names and counts of
tables. It also has a running number, a link to the one before (next section), so a record missing from every place leaves a gap, and a checksum that shows damage
(it does not prove who wrote it). It has no name, email or id. It is still about a person, to somebody who also has a backup, so the custodians keep it.

- **By hand:** the two folders. Except on the local stack, the tool refuses two folders on one disk. After every deletion, and before every backup, run:

  ```bash
  bun scripts/ops/account-deletion.ts save --project <host> --records /path/to/first --records /path/to/second
  ```

- **Self-service:** two HTTPS stores under different domains, neither in this Supabase project. The code cannot know who
  owns a domain, so choose two companies and two accounts. Each must accept `PUT <url>/<name>` with a bearer token, return
  the same text on `GET`, and answer 404 for a name it does not have. It should refuse to replace or delete. Whoever can write to
  both can make a replay delete an account, so guard the keys like the service key. Which services, and who holds their keys, is the owner's
  decision. Nothing has been set up.
  Each store also has to say its `provider`, its `administrator` (a role will do) and its `location`. No two may share any of
  these, a domain or a token; tokens have at least 32 characters. Then run
  `bun scripts/ops/check-record-stores.ts` with the same settings: it tries to read and write with the wrong key, and to change and remove
  a record. Run it again after any change to a store.
- **What no check can confirm.** The three labels are only what we typed. People must find out, and write down: whether the two
  companies are really separate (resellers, or one cloud under both); whether the accounts, sign-in emails, second factors, recovery and
  payment are separate; whether one person or one password manager can change both; whether an administrator can replace or remove a
  record, and whether that is logged; and what happens to records when a bill is not paid. For two folders, the tool sees two
  disks, but not whether they are two parts of one disk, or in one bag.
- **How long:** until every backup made before the deletion has expired, plus a margin. Proposed: 30 days after that.
  **Not approved; needs legal review.** Nothing deletes records automatically.

A place is anything that can save a text under a name once, and give it back: the interface is `RecordStore` in `records.ts`. There is one for HTTPS and
one for a folder. Another kind has to pass `tests/functions/account-data/store-contract.ts` first. Each place has its own key and its own time limit, and one that fails does
not stop the others from being asked.

To read back all that the function's stores have, into one folder for each, in the same order:

```bash
bun scripts/ops/account-deletion.ts collect --project <host> --records /path/to/first --records /path/to/second
```

It counts up through the numbers, because a store has no list. After a gap of more than 30 it needs `--up-to <the last number you know>`. A store
that is down is `FAILED`, never "empty".

## How the records are linked

Each deletion's **code** is a SHA-256 of its number, receipt number, person's digest, start time and the code before it. So the last code covers all the
deletions before it. Each place also keeps a small file with every number and its code (`no-<number>.json`).

What this shows, and what it does not:

| Somebody...                                                                                 | Shown by                                                                                                                        |
| ------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| puts the database back to an older state                                                    | The next deletion is refused; `verify`; any one place that is up is enough                                                      |
| removes or changes a record in one place, or in the database                                | `verify`; for the latest five, also the next deletion                                                                           |
| removes one in the middle, everywhere                                                       | A gap in the numbers                                                                                                            |
| changes one everywhere, with its checksum                                                   | The link after it does not fit                                                                                                  |
| removes the latest everywhere, and in the database                                          | The witness, at the next deletion. If that was changed too: a signed checkpoint, or the last number and code that a person kept |
| writes the whole history again, everywhere                                                  | The signed checkpoint, at the next deletion                                                                                     |
| changes how a deletion ended ("blocked" for "completed"), everywhere                        | **Only** a checkpoint. The code covers who and when, not the end                                                                |
| controls every place **and** the witness, and hides deletions made since the last signature | **Nothing**, until the kept number and code are compared. The most that can be hidden is `DELETION_CHECKPOINT_MAX_AGE_HOURS`    |
| has the custodian's private key and passphrase                                              | **Nothing** in the software                                                                                                     |

There is no secret in a code. Anybody can work one out, so it shows a change but not who made it, and it is not a signature. The time in a record is the
database's clock, not a proof of when.

To compare the database, every place and, if given, a proof, without changing anything:

```bash
bun scripts/ops/account-deletion.ts verify --project <host> --stores --known-last "<number>: <code>"
```

Add `--witness DIR --key PUBLIC --max-age HOURS` for a witness that is a folder. With `--stores` it asks the one in `DELETION_WITNESS`.

**When:** weekly, before every backup, and whenever a deletion says `records_conflict`. Supabase's log line of each deletion also has the number and code, for as long as
the plan keeps logs. That helps an investigation. It is not a proof, because the same account can reach both.

## When the records do not agree

**Stop if any of these is true:** `records_conflict`; the custodian's tool says "Do not sign"; `verify` says PROBLEM; a fingerprint or a code does not match; a place answers but has less than before.

1. Set `ACCOUNT_DELETION_ENABLED` to anything but `true`. Tell the owner. Do not repair, `save`, `recover` or restore anything yet.
2. Keep the evidence: `collect` into new folders (or copy the folders), the output of `verify`, and the SHA-256 of every file. Write down the time and who did it.
3. Find out which it is:
   - **The database went back** (somebody restored it): every place has more than the database. Treat it as a restore, "After a restore" below. The people deleted since are back.
   - **One place went back or lost files:** the others and the database agree, and match the kept code. Replace that place's key, ask its
     administrator what happened, then `save --stores` fills it again. If it has a **different** record under a name, it cannot be filled: use a new place.
   - **The witness disagrees and the stores and the database agree:** either the witness was changed or put back, or all the others were. The custodian's own copies of the
     signed checkpoints decide. A number that the witness has and nobody else is accepted only by two people (`--accept-history`), and it goes on blocking self-service deletion.
   - **Several places agree with each other and not with the kept code or checkpoint:** assume that somebody has the keys. Replace every key and the service
     key. The checkpoint is what counts.
4. Go on only when `verify` prints OK **with a proof**, and two people have signed the note: what happened, the evidence, which records were accepted and why.

If nobody can explain it, deletions stay off and a restored database stays closed.

## Checkpoints

Two stores protect against losing one. They do not protect against somebody who can write to both, or against both going back to an
older state: every record still looks right. A checkpoint shows it. It is one file with every record, and a **fingerprint** of
64 characters.

```bash
bun scripts/ops/account-deletion.ts checkpoint --project <host> --records /path/to/first --records /path/to/second \
  --out /path/to/third --checkpoint <the last file> --fingerprint "<as written down>"      # the very first time: --first
```

- It saves all records first, compares them with the last checkpoint, and refuses if one is gone, changed, missing a number, or not in the
  database.
- **Write the fingerprint, the date and the last number down where nobody who can write to a store can change it**: on paper, held by
  somebody who is not a custodian of either store. Without that, a checkpoint proves nothing.
- Keep the file apart from both stores. It has no name, email or id either, and falls under the same retention.
- **Lost the checkpoint, but have the last number and code?** `--known-last` takes its place in `checkpoint`, `verify` and `replay`. It does not cover how deletions
  ended, so make a new checkpoint afterwards.
- **When:** after every deletion by hand; daily once self-service is on; and before every backup. Whatever was deleted since the last one
  is protected only by the two stores.

| What happened                                       | How it shows                                           | What to do                                                                                               |
| --------------------------------------------------- | ------------------------------------------------------ | -------------------------------------------------------------------------------------------------------- |
| The latest records are gone from both               | `missing`. Without a checkpoint this **does not show** | Keep both stores as evidence. `recover` into two new folders, then find the deletions made since (below) |
| Both were changed in the same way                   | `changed`                                              | The same. Assume the keys are known to somebody: replace them                                            |
| A record was made up, which would delete a customer | "records are not in the checkpoint"                    | Do not accept the number before both custodians agree on it                                              |
| Both were put back to an older state                | `missing`                                              | As the first row                                                                                         |
| The checkpoint itself was replaced                  | It does not match the fingerprint                      | Use the file that does. If there is none, treat it as if no checkpoint existed                           |
| Both stores are lost, and the database is well      | `save` fails                                           | `save` into two new stores, then `checkpoint` against the last one                                       |
| Both stores **and** the database are lost           |                                                        | `recover` into two new folders, then the restore below                                                   |
| All that and the checkpoint too                     |                                                        | Nothing can show who was deleted. **Do not open the database.** The owner and a lawyer decide            |

**Deletions made after the last checkpoint.** Nothing here can list them if both stores and the database are gone. Count them
from what is left: the operator's own notes, the `account-data` lines with `ok` in Supabase's logs, and emails from people who asked. If
the count does not match, do not open the database.

`recover` writes only into empty folders:

```bash
bun scripts/ops/account-deletion.ts recover --project <host> --checkpoint <file> --fingerprint "<as written down>" \
  --records /path/to/new-first --records /path/to/new-second
```

Not done, for the owner to decide: signing each record with a key that neither store has. That would show a made-up record at once,
also between checkpoints. It needs a key that a machine has, and it would still not show that the latest are missing.

## The witness and signed checkpoints

A checkpoint in a drawer shows a change only when somebody looks. So a person signs it, it is put in a place that the function asks before
**every** deletion, and without a recent one nothing is deleted.

| Part                 | Holds                                                                                     | Must be apart from                                                     |
| -------------------- | ----------------------------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| Operator             | The service key and the checkpoint files                                                  | The private key                                                        |
| Custodian of the key | The private key, its passphrase, and a copy of each checkpoint and its signature          | The database, the stores, the witness and the operator                 |
| Witness              | The signatures (`seal-<number>.json`) and one small file for each deletion. Nobody's name | Every store and this project: another company, administrator and token |

Who they are is not decided (DD-3, DD-17, DD-18). Nothing has been set up. The software sees that addresses, labels and tokens differ. **It cannot see that people do.**

**Once,** the custodian, on a computer of their own with this repository and no FortaFlow keys:

```bash
read -rs DELETION_SEAL_PASSPHRASE && export DELETION_SEAL_PASSPHRASE    # 16 characters or more; not shown
bun scripts/ops/deletion-seal.ts key --out /path/to/deletion-seal.pem
```

It prints the public key, which is not secret. Keep the private key and the passphrase in different places. Read the public key to the operator by telephone, too.

**Each time** (well before the limit in `DELETION_CHECKPOINT_MAX_AGE_HOURS` runs out: with the proposed 168 hours, twice a week):

1. Operator: `checkpoint` as above. Send the file to the custodian. Say the fingerprint **another way**, by telephone for example.
2. Custodian: compare it with the last one that they signed themselves, and sign.

   ```bash
   bun scripts/ops/deletion-seal.ts sign --private /path/to/deletion-seal.pem --checkpoint <new file> --fingerprint "<as told>" \
     --last-checkpoint <my last file> --last-seal <my last seal> --out /path/to/mine      # the very first time: --first
   ```

   It refuses if anything that was signed before is gone or changed, if the links do not fit, or if a number is missing. **Never sign around a refusal.** Before signing, also compare
   the number of deletions with the operator's notes: the tool cannot know of a deletion that nobody recorded.

3. Custodian: keep the checkpoint and the seal. Send the seal back.
4. Operator: publish it. Publishing is in order and never replaces one.

   ```bash
   bun scripts/ops/account-deletion.ts publish --project <host> --stores --seal seal-<number>.json
   # a witness that is a folder: --witness /path/to/witness --key "<public key>" --max-age <approved hours>
   ```

5. Run `verify`. Write down the date, the number, who made it and who signed it.

To check a seal without any key of ours: `bun scripts/ops/deletion-seal.ts check --key "<public key>" --seal <file> --checkpoint <file>`.

**What it proves.** Everything up to the last signed deletion was there when it was signed, and has not changed since. Later deletions rest on the witness's small files, which whoever
administers the witness could change. The database remembers the newest signature that it has seen, so putting the witness back shows as well; a **restored** database has forgotten
that, so there the custodian says which number is the newest.

| Lost or changed                                                | What stops                         | What to do                                                                                                                                                                                                                                        |
| -------------------------------------------------------------- | ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The signature is too old, or none was ever published           | Deletions, `history_unproven`      | Steps 1 to 5                                                                                                                                                                                                                                      |
| The witness is down                                            | Deletions, "try again"             | Wait. Never take it out of the settings to go on                                                                                                                                                                                                  |
| The witness is lost, the database and stores are well          | Deletions                          | A new place. `save` with the witness options writes the small files again; the custodian's copies of **all** seals are published in order; one signed with an earlier key needs that key in the operator's own copy of the setting. Then `verify` |
| The witness was changed or put back                            | Deletions, `records_conflict`      | "When the records do not agree" above, then as the row before, in a new place                                                                                                                                                                     |
| One store is lost                                              | Nothing, if two still answer       | `save` into a new one, `check-record-stores.ts`, `verify`                                                                                                                                                                                         |
| Every store **and** the witness are lost, the database is well | Deletions                          | Two people compare the database with the custodian's last checkpoint (`checkpoint`), then new places and `save`                                                                                                                                   |
| Every store, the witness **and** the database are lost         | Everything                         | `recover` from the custodian's checkpoint into new folders, with `--witness` for a new witness folder, then "After a restore". Later deletions are not in it (below)                                                                              |
| The custodian's checkpoints are lost, the key is not           | Nothing yet                        | The operator still has them; their fingerprint is in each seal. Copy them back                                                                                                                                                                    |
| The private key or passphrase is lost                          | Deletions, when the limit runs out | A new key (below)                                                                                                                                                                                                                                 |
| The private key was seen by somebody else                      | **Stop deletions now**             | A new key, then compare the custodian's own copies with the witness. Signatures made since then prove nothing                                                                                                                                     |

**A new key.** Make it as above. The custodian signs the next checkpoint with the **new** key and gives the last seal of the old one (`--last-seal`); the numbers go on, and the tool warns once. Publish it with
the new `--key`, then change `key` in `DELETION_WITNESS`. Until then deletions are refused. The approval, date and reason are written down.

There is no option to delete without the witness, and none should be added.

## After a restore

**A restored database must not serve anyone until this says OK.** Do it before pointing the app at it.

**The gate.** `scripts/ops/gate-arm.sql`, run once, makes the database remember which one it is. Before every request the API asks whether this is still that database. In a restored copy the
answer is no, and it refuses everybody, our own functions included, without anybody having to do something. Auth begins and renews no session there, and Storage takes no file.

| It closes by itself                                                                                                         | It does **not**                                                  |
| --------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------- |
| A dump restored into another database of the same project, or into a new project **where the setting below was made first** | A backup from before the gate was armed. It knows nothing of it  |
| A restore to a point in time, which starts a new timeline (tried on a local Postgres, **not** on Supabase's hosted service) | A copy of the disk started as it was. Nothing in it is different |

**In a new project, do this before `pg_restore`,** if the backup was made after the gate was armed: `alter role authenticator set pgrst.db_pre_request = 'public.request_gate';`. A dump
does not carry it (it is in `roles.sql`). Without it, sign-in and uploads are still refused, but **the new project's API does not ask the gate** until step 1 is done. After step 7 run
`gate-arm.sql`, always, and check that `select public.database_gate_state()` says `open`.

So step 1 is never left out. The gate covers the time until then. The whole order, with an acceptance report, is in [`recovery-certification.md`](recovery-certification.md).

**Supabase itself may move the project** (an upgrade, or their own restore). The gate then closes the running app: every request answers 503 "closed after a restore". That is on purpose, because nobody
can tell the two apart from inside. Find out what happened from Supabase first. Then go through the steps below; there is no shorter way (DD-19).

1. Straight after `pg_restore`, run `scripts/ops/restore-close.sql` as `postgres`, also if the gate already closed it. **It is closed when the last line says `CLOSED`, and not before.** It takes the
   permissions away inside the database and ends the connections that are open, so a request or upload that had already begun ends as well. People, visitors and our own functions get nothing,
   though they have the service key. A deleted person's old password may be right, but nobody can sign in.
   - It works on any backup, however old. If the backup is older than 0034, apply the migrations as `postgres`, then run it **again**.
   - Leave the app and the sync schedule pointing away from it, as before. Stop each function that you do not need.
   - After closing or opening, Auth finds that its connections are gone. Its first calls, up to about ten, may answer with an error 500. Try again.
   - It does **not** stop whoever has the database password, or reads and removals in Auth and Storage with the service key. Links to download a file that were given out before work until they expire, one hour at most.
2. Collect every record from every place into its own folder (`collect --stores`, with `--witness /path/to/witness-copy`). If the old database can still be read, run `save` there first. Ask the custodian for
   the last checkpoint, its seal and **its number**, and compare that with the newest seal collected.
3. Load them and look. A closed database gives the API nothing, so the tool needs its own connection. The certificate is in Supabase, Database settings, SSL. Without records it refuses to go on:

   ```bash
   read -rs SUPABASE_DB_URL && export SUPABASE_DB_URL             # postgresql://postgres...; not shown
   export PGSSLROOTCERT=/path/to/prod-ca-2021.crt
   bun scripts/ops/account-deletion.ts replay --project <new host> --records /path/to/first --records /path/to/second \
     --witness /path/to/witness-copy --key "<public key>" \
     --checkpoint <the last file> --seal <its seal>                 # or --fingerprint "<as written down>"
   ```

   Records made after the checkpoint make it stop and give their number. Each can delete an account, so the custodians confirm the
   number before you add `--accept-newer <number>`. A checkpoint belongs to one project: in a **new** Supabase project add
   `--from-project <old host>`, also for the first `checkpoint` there. With a kept number and code, use `--known-last` instead of, or beside, the checkpoint.
   `--no-checkpoint` is only for when there is neither, and `--no-witness` only for when the witness is lost; the database then stays closed until two people decide (step 7).

4. Read the answer.
   - `due`: people whose deletion had finished and who are back, in any table of any schema, even without a login.
   - `undecided`: a deletion that started and whose end is unknown, or that was refused after it had started. Two people decide. Delete the account by hand, or, if the
     person is still a customer, repeat the command with `--keep <receipt>` and write down why.
   - `problems`: unclassified or unreadable places. A backup from before `backup_20261213` was removed brings that back too.
   - `record_missing`: a deletion with that number was made and nobody has its record. Look for it. If it is explained, add
     `--accept-missing <number>`. One missing after the last known number leaves no gap, so also ask the custodians how many
     there are.
   - Records found in only one place: find out why before adding `--accept-single`.
5. Add `--delete`. Each person is deleted again by the same code, with a new receipt.
6. Repeat until it prints OK and exits with 0. Put the uploaded files back; files of deleted people are refused. Remove the old
   database: beside the new one, it is a copy of everyone.
7. Run `scripts/ops/restore-open.sql` as `postgres`. It looks again, and opens the database only if nobody is left, a replay has **finished since it was closed**,
   with a proof (a checkpoint or kept code, and the witness), and no receipt was added or changed since that replay. If there is no proof, it refuses until somebody sets
   `fortaflow.no_outside_proof`. Two people decide that, in writing: it means that deleted people may be back and nobody can tell.
8. Unset `SUPABASE_DB_URL`. Run `verify` against every place, then make, sign and publish a new checkpoint. Only then may deletions be switched on again.

**Going back to an even older backup, or undoing a restore,** is another restore: step 1 again. Two databases must never both be open: if both take deletions, their numbers fork and
`verify` says so.

**Interrupted?** Every step can be run again. It stays closed until step 7 succeeds. **Restored again?** Start at step 1: an earlier replay does not count.
**Keep:** both custodians' names, the backup's SHA-256, the output of `collect`, each `replay` and `restore-open.sql`, the proof used, and the reason for every `--accept-` option.

`scripts/ops/replay-drill.ts` rehearses this in CI: it restores a real dump under the running local services, shows that
deleted people's logins work again but reach nothing, and that the replay removes them and nobody else. It repeats that with the
same backup (where it also shows that a deletion is refused on a database that went back), with a later one, with missing and damaged records, after a replay that stopped halfway, and with two at once.
It also signs real checkpoints and repeats the replay with the signature missing, changed, made with another key and put back to an older one, and keeps sending requests with five kinds of key
while the restored database is put in place: none may get an answer.

## When a migration adds a table, schema or bucket

Add its row to `public.personal_data_registry` in the same migration. `tests/sql/deletion_coverage.sql` fails until you do.

| Class     | Use it when                                                                                                       |
| --------- | ----------------------------------------------------------------------------------------------------------------- |
| `account` | Rows belong to a person and go with the login, by a key with `on delete cascade`                                  |
| `none`    | It holds nobody. It is still searched, and a match stops the deletion                                             |
| `copy`    | A disconnected copy exists and cannot be avoided. Name the column with the person's id. A person in it is blocked |

If Supabase adds a table of its own, deletions stop until a migration classifies it. That is intended.

## Limits

- The gate and the close work inside the database. Whoever has its password can open it. The rules above are then only rules.
- An upload link given out before a deletion is refused by the database for that person, for as long as it could be used: 2 hours and 10 minutes from the deletion's start, in a table that no
  function or app may write, and for good once the account is gone. A database administrator could still change it.
- It sees one database project. Downloads, other computers, providers' own copies and logs are outside it (step 3).
- It finds ids, email addresses and phone numbers. It does not find a name alone, or text that is encoded, compressed or
  encrypted. Unknown tables are refused whatever they contain; a **known** table holding encoded text is not noticed.
- A file whose **name** holds someone else's id or email stops that person's deletion, because it cannot be told from a
  stray copy. An operator looks at it (step 3). Nothing is lost, but it can delay a deletion.
- A classified table whose rows outlive accounts stops deletions if it holds binary or encrypted content, or gains a column whose
  name sounds like a person's data. Neither can be trusted to be empty.
- The last look is one moment. Someone with database access could make a copy a second later. The next deletion would find it.
- Postgres keeps removed rows in its files until it cleans up, and Supabase's own infrastructure copies follow its schedule.

Disconnecting a single provider account is separate and deletes its stored credentials at once. The
app cannot revoke access at a cTrader broker or an exchange; the person must do that there. Disconnecting MetaTrader 5
stops anything new being stored at once; it cannot close the program on the computer (`connection-disconnect-runbook.md`).
