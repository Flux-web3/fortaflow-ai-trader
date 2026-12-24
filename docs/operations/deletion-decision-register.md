# Account deletion: decisions still open

Self-service deletion stays off until every row in the first table is decided. **Nothing here has been approved.** Values marked
"proposed" are ours. Write a decision in the last column with its date and who made it; do not fill in a name for somebody else.

## Needed before deletion can be switched on

| #     | Decision                                                                                                                                                                        | Who decides         | Proposed                                                                       | Until then                                                                         | Decided |
| ----- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------- | ------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------- | ------- |
| DD-1  | Two or three places for deletion records, and for each the company, account owner, cost                                                                                         | Owner               | Three, so that one may be down. No company proposed                            | `DELETION_RECORD_STORES` is empty and every deletion is refused                    | Open    |
| DD-2  | Who administers each place. No two the same person, sign-in email, recovery or payer                                                                                            | Owner               | One person each                                                                | As above                                                                           | Open    |
| DD-3  | Who keeps the signing key, the signed checkpoints, and the last number and code                                                                                                 | Owner               | Somebody who administers none of the places and is not the operator            | No checkpoint can be signed, so every deletion is refused                          | Open    |
| DD-4  | How recent the sign-in must be (`ACCOUNT_DELETION_SIGN_IN_SECONDS`)                                                                                                             | Owner               | 300 (5 minutes)                                                                | Not set, so every deletion is refused                                              | Open    |
| DD-5  | How long to wait after a password, email or phone change (`ACCOUNT_DELETION_HOLD_HOURS`)                                                                                        | Owner               | 24 hours. It delays a person who has just reset a forgotten password           | Not set, so every deletion is refused                                              | Open    |
| DD-6  | How long deletion records and checkpoints are kept                                                                                                                              | Owner, legal review | Until the last backup made before the deletion has expired, plus 30 days       | Nothing deletes them                                                               | Open    |
| DD-7  | How long backups are kept                                                                                                                                                       | Owner, legal review | Encrypted 30 days; exceptional copies in production 7 days                     | Proposed limits only                                                               | Open    |
| DD-8  | Sign-in history: erased with the account, or kept for a time for security                                                                                                       | Owner, legal review | Erased with the account, as the code does now                                  | Deletion is off                                                                    | Open    |
| DD-9  | Wording of the privacy notice: records, places outside, backups, sign-in history                                                                                                | Owner, legal review | None. Say nothing is erased from backups before they expire                    | The notice is not published                                                        | Open    |
| DD-10 | Approval and a named operator for removing `backup_20261213`                                                                                                                    | Owner               | After a verified backup and restore                                            | Anyone in it cannot be deleted                                                     | Open    |
| DD-17 | The witness: which company or folder, its cost, and who administers it. Nobody and nothing from DD-1 to DD-3                                                                    | Owner               | None                                                                           | `DELETION_WITNESS` is empty and every deletion is refused                          | Open    |
| DD-18 | How old the newest signed checkpoint may be (`DELETION_CHECKPOINT_MAX_AGE_HOURS`), and who stands in for the custodian                                                          | Owner               | 168 (one week), signed twice a week                                            | Not set, so every deletion is refused                                              | Open    |
| DD-19 | Arming the gate in production (`gate-arm.sql`). If Supabase moves or restores the project itself, **the whole app closes** until an operator has gone through the restore steps | Owner               | Yes, but first ask Supabase what its maintenance and point-in-time restores do | Not armed: every deletion is refused, and a restored copy has to be closed by hand | Open    |
| DD-20 | Whether people who use only Google may delete by themselves. Google does not show that the password was typed again                                                             | Owner               | Yes, with the wait of DD-5. The other choice is by hand                        | Deletion is off                                                                    | Open    |
| DD-11 | When to lift the pause                                                                                                                                                          | Owner               | After all of the above, the migrations, and a restore rehearsal                | Paused                                                                             | Open    |

## Needed for backups

| #     | Decision                                                                        | Who decides | Proposed                                  | Until then                    | Decided |
| ----- | ------------------------------------------------------------------------------- | ----------- | ----------------------------------------- | ----------------------------- | ------- |
| DD-12 | The two backup custodians                                                       | Owner       | None. Not the only holder of DD-3 as well | The backup gate stays blocked | Open    |
| DD-13 | Where the encrypted backups are kept, and where the passphrases are, separately | Owner       | None                                      | The backup gate stays blocked | Open    |

## Can wait

| #     | Decision                                                             | What it would add                                                                                                    | Decided |
| ----- | -------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- | ------- |
| DD-14 | Sign every single record, not only checkpoints                       | Shows at once that a record was made up. A machine would hold the key; it would not show that the latest are missing | Open    |
| DD-15 | Second factors other than an authenticator app, and recovery codes   | People with one could delete by themselves. Until then an operator does it. Nobody in production has one             | Open    |
| DD-16 | Supabase's own setting that a password change needs a recent sign-in | A second barrier before DD-5. A production setting: not looked at or changed                                         | Open    |

`approval-register.md` lists these with every other open approval. `deletion-activation-checklist.md` has the order of the work, with a place for each approval.

## What to ask of a place for records (DD-1)

- It accepts `PUT` and `GET` with a key of its own, answers 404 for a name it does not have, and does not replace a file. If it cannot
  do that itself, somebody has to run a small service in front of it, which then belongs to that place.
- It can keep a file from being deleted for the period in DD-6, also by its administrator, and logs who tried.
- It is a different company **underneath** too, with another payer. Different web addresses do not show that; nor does our check.
- It says where the files are, for the legal review.
- Its price, and what happens to the files when a bill is not paid.

These extend D8, D10 and D16 in `spr-09-owner-decisions.md`.
