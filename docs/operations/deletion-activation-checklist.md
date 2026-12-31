# Checklist: switching account deletion on

**Not started, and nothing is approved.** These are the lines behind gates 6 and 7 of `production-release.md`. Work from the top. Every line needs its own approval by the owner, in writing; approving one does not
approve the next. Leave a line empty until it is true. Nobody fills in a name for somebody else. The DD numbers are in
`deletion-decision-register.md`.

A line that cannot be ticked stops the list. There is no way around one, and "we will do it later" is not a tick. The software refuses by itself where the
last column says so; the other lines depend on people only.

## 1. Decisions

| #   | Decided                                                                                | By (owner, date) | If skipped                         |
| --- | -------------------------------------------------------------------------------------- | ---------------- | ---------------------------------- |
| 1.1 | DD-1, DD-2: the record stores, their owners and their cost                             |                  | Refuses                            |
| 1.2 | DD-17: the witness, its owner and its cost                                             |                  | Refuses                            |
| 1.3 | DD-3, DD-18: who keeps the signing key, who stands in, and how old a checkpoint may be |                  | Refuses                            |
| 1.4 | DD-4: how recent the sign-in must be                                                   |                  | Refuses                            |
| 1.5 | DD-5: the wait after a change of password, email, phone or way to sign in              |                  | Refuses                            |
| 1.6 | DD-20: people who use only Google                                                      |                  | **People only**                    |
| 1.7 | DD-19: arming the gate, with Supabase's answer about its own maintenance and restores  |                  | Refuses                            |
| 1.8 | DD-12, DD-13: the two backup custodians, where backups are, where the passphrases are  |                  | **People only**                    |
| 1.9 | DD-10: removing `backup_20261213`, and the named operator who does it                  |                  | Refuses for everybody who is in it |

## 2. Legal review

| #   | Reviewed                                                                             | By (reviewer, date) | Accepted by (owner, date) |
| --- | ------------------------------------------------------------------------------------ | ------------------- | ------------------------- |
| 2.1 | DD-6: how long deletion records and checkpoints are kept                             |                     |                           |
| 2.2 | DD-7: how long backups are kept (30 and 7 days are proposals)                        |                     |                           |
| 2.3 | DD-8: sign-in history                                                                |                     |                           |
| 2.4 | DD-9: the privacy notice, with the places outside, backups and what cannot be erased |                     |                           |

The software checks none of these.

## 3. Preparation, one approval each

| #    | Done                                                                                                                                                        | Approved by, date | Done by, date | Evidence |
| ---- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------- | ------------- | -------- |
| 3.1  | A verified production backup, and a successful restore of it (`production-release.md`, gate 1)                                                              |                   |               |          |
| 3.2  | All seven migrations of the release applied, in its order (`production-release.md`, gate 2)                                                                 |                   |               |          |
| 3.3  | `backup_20261213` removed by the operator of 1.9                                                                                                            |                   |               |          |
| 3.4  | `select * from public.personal_data_places() where problem is not null` returns nothing                                                                     |                   |               |          |
| 3.5  | `gate-arm.sql` run; `select public.database_gate_state()` says `open`; the app still works                                                                  |                   |               |          |
| 3.6  | Record stores and witness set up by **different** people; `check-record-stores.ts` passes for the stores; the questions "no check can confirm" are answered |                   |               |          |
| 3.7  | Signing key made by its custodian, on their own computer. Private key and passphrase are apart                                                              |                   |               |          |
| 3.8  | First checkpoint made, signed and published. `verify` says OK                                                                                               |                   |               |          |
| 3.9  | A new backup, because the ones from before 3.5 do not close themselves                                                                                      |                   |               |          |
| 3.10 | A restore of 3.9 into an empty database: it was closed before anybody did anything, and the report in `recovery-certification.md` is complete               |                   |               |          |
| 3.11 | Two people, not the author of the code, have each gone through the lost-witness and lost-store tables with test folders                                     |                   |               |          |

## 4. Switching on

| #   | Done                                                                                                                                                                                                                | Approved by, date | Done by, date |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------- | ------------- |
| 4.1 | `account-data`, `broker` and `integrations` deployed from the approved commit, `ACCOUNT_DELETION_ENABLED` not set. A deletion is refused                                                                            |                   |               |
| 4.2 | `ALLOWED_ORIGINS`, `DELETION_RECORD_STORES`, `DELETION_WITNESS` and the three numbers of 1.3, 1.4 and 1.5 set as approved                                                                                           |                   |               |
| 4.3 | DD-11: the owner lifts the pause, in writing, with sections 1 to 3 complete                                                                                                                                         |                   |               |
| 4.4 | `ACCOUNT_DELETION_ENABLED` is `true`. Test accounts deleted: with a password, with Google, with a second factor, and one with a paired computer and an open upload link. Each receipt says `completed`, `verify` OK |                   |               |
| 4.5 | The privacy notice of 2.4 is published, then `VITE_ACCOUNT_DATA_UI_ENABLED`                                                                                                                                         |                   |               |
| 4.6 | The next three signing dates are in the calendars of the custodian and the stand-in                                                                                                                                 |                   |               |

**To switch it off again,** at any time and by anybody who can: `ACCOUNT_DELETION_ENABLED` to anything but `true`. Nothing else has to be undone.
