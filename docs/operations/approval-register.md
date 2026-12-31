# Approval register

**Nothing here is approved.** Only the owner fills in the last column, with "approved" or "decided", the date, and where the written approval is. Nobody does it for somebody else.
Use roles, not names: this file is in Git. An empty cell or "Open" means **no**.

## 1. Approvals for each gate

The gates are in [`production-release.md`](production-release.md).

| #   | What it allows, and nothing more                                                                                  | Needs first                                         | Approved |
| --- | ----------------------------------------------------------------------------------------------------------------- | --------------------------------------------------- | -------- |
| G1  | Reading production once to make a backup, and restoring it on a trusted computer                                  | DD-12, DD-13                                        | Open     |
| G2a | Migration 0031 on production                                                                                      | G1 done, under 24 hours old                         | Open     |
| G2b | Migrations 0028, 0029, 0030, 0032, 0033, 0034 on production                                                       | G2a done, R-1                                       | Open     |
| G3a | Deploying `connector` and `integrations`                                                                          | G2a done                                            | Open     |
| G3b | Deploying `broker`, `coach`, `chart-vision`, `market-data`, `strategy-interpret`, and `account-data` switched off | G2b and gate 5 done                                 | Open     |
| G4  | Two test accounts on production, and the hosted checks                                                            | G3a done                                            | Open     |
| G5  | The Windows test with a demo account                                                                              | Gate 4 passed                                       | Open     |
| G8  | Merging the stack into `main`, which publishes the app and the privacy notice                                     | Gate 5 passed, D1, D2, D3, D5                       | Open     |
| G6a | Removing `backup_20261213`, by a named operator who is not the approver                                           | G1 done, DD-10                                      | Open     |
| G6b | Setting up the record stores and the witness, with their cost                                                     | DD-1, DD-2, DD-3, DD-17                             | Open     |
| G6c | Arming the restore gate in production                                                                             | G2b done, DD-19                                     | Open     |
| G7  | Switching account deletion on                                                                                     | All others, every DD in section 2, the legal review | Open     |

## 2. Account deletion and backups

What each one means, and what we propose, is in [`deletion-decision-register.md`](deletion-decision-register.md). **Every number is a proposal, pending approval.**

| #     | Decision                                                       | Pending proposal                     | Blocks     | Decided |
| ----- | -------------------------------------------------------------- | ------------------------------------ | ---------- | ------- |
| DD-1  | Places for deletion records, and their cost                    | Three                                | Gate 6     | Open    |
| DD-2  | Who administers each                                           | One person each                      | Gate 6     | Open    |
| DD-3  | Custodian of the signing key and checkpoints                   | None                                 | Gate 6     | Open    |
| DD-4  | How recent the sign-in must be                                 | 5 minutes                            | Gate 7     | Open    |
| DD-5  | Wait after a password, email or phone change                   | 24 hours                             | Gate 7     | Open    |
| DD-6  | How long deletion records are kept. Legal review               | Last older backup, plus 30 days      | Gate 7     | Open    |
| DD-7  | How long backups are kept. Legal review                        | 30 days; copies in production 7 days | Gate 7     | Open    |
| DD-8  | Sign-in history. Legal review                                  | Erased with the account              | Gate 7     | Open    |
| DD-9  | Wording of the notice about deletion. Legal review             | None                                 | Gate 7     | Open    |
| DD-10 | Removing `backup_20261213`, and by whom                        | After a verified backup              | Gate 6     | Open    |
| DD-11 | When to lift the pause                                         | Last                                 | Gate 7     | Open    |
| DD-12 | The two backup custodians                                      | None                                 | **Gate 1** | Open    |
| DD-13 | Where backups and passphrases are kept                         | None                                 | **Gate 1** | Open    |
| DD-14 | Sign every record                                              | Can wait                             | Nothing    | Open    |
| DD-15 | Other second factors                                           | Can wait                             | Nothing    | Open    |
| DD-16 | Supabase's setting for password changes                        | Can wait                             | Nothing    | Open    |
| DD-17 | The witness, its cost and administrator                        | None                                 | Gate 6     | Open    |
| DD-18 | Oldest checkpoint allowed, and the custodian's stand-in        | 168 hours                            | Gate 6     | Open    |
| DD-19 | Arming the gate, with Supabase's answer about its own restores | Yes, after the answer                | Gate 6     | Open    |
| DD-20 | People who use only Google                                     | Yes, with the wait of DD-5           | Gate 7     | Open    |

## 3. Privacy, legal and product

Details in [`spr-09-owner-decisions.md`](spr-09-owner-decisions.md).

| #   | Decision                                                             | Blocks                                                                             | Decided |
| --- | -------------------------------------------------------------------- | ---------------------------------------------------------------------------------- | ------- |
| D1  | Publish the corrected privacy notice                                 | Gate 8                                                                             | Open    |
| D2  | Publish the bundled fonts                                            | Gate 8                                                                             | Open    |
| D3  | Release the `broker` without MetaApi                                 | Gate 8                                                                             | Open    |
| D4  | Contact address, legal entity, countries                             | Gate 7. For gate 8 the owner may accept a notice that says there is no address yet | Open    |
| D5  | Legal and privacy review                                             | Gate 8, unless the owner records an exception (D1, choice b)                       | Open    |
| D6  | AI: consent, or a disclosed core feature                             | The notice                                                                         | Open    |
| D7  | Measurement                                                          | `VITE_PRODUCT_MEASUREMENT_ENABLED`                                                 | Open    |
| D8  | Retention periods                                                    | Gate 7                                                                             | Open    |
| D9  | Earlier events when consent is withdrawn                             | `VITE_PRODUCT_MEASUREMENT_ENABLED`                                                 | Open    |
| D10 | How account deletion behaves                                         | Gate 7                                                                             | Open    |
| D11 | What "disconnect revokes credentials" means                          | The notice                                                                         | Open    |
| D12 | Funnel order                                                         | Measurement                                                                        | Open    |
| D13 | Event names                                                          | Measurement                                                                        | Open    |
| D14 | First-session window                                                 | Measurement                                                                        | Open    |
| D15 | North Star, data rights, stored inputs                               | Measurement                                                                        | Open    |
| D16 | Backups and recovery targets                                         | Certified recovery                                                                 | Open    |
| D17 | Where staging evidence comes from                                    | Closing SPR-09                                                                     | Open    |
| D18 | Who receives alerts and runs incidents                               | Gate 7                                                                             | Open    |
| D19 | Failures that are not counted                                        | Closing SPR-09                                                                     | Open    |
| D20 | Service limits                                                       | Closing SPR-09                                                                     | Open    |
| D21 | Accessibility standard and testers                                   | Closing SPR-09                                                                     | Open    |
| D22 | Known package advisories                                             | Closing SPR-09                                                                     | Open    |
| D23 | Unfinished MetaApi steps: account, token, secret, telling the person | Nothing here, **but treat the token as valid**                                     | Open    |
| D24 | Sprint scope and closure                                             | Closing SPR-09                                                                     | Open    |

## 4. Decisions from this release

| #   | Decision                                                                          | Why it matters                                                                                                                                      | Decided |
| --- | --------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- | ------- |
| R-1 | Will 0027 (journal attribution) ever be applied? If yes, before 0030              | After 0030, its CSV imports would silently not be counted. A small new migration could repair that later                                            | Open    |
| R-2 | Will 0026 (volume alerts) be applied?                                             | It can come at any time, in its own release                                                                                                         | Open    |
| R-3 | A new Supabase project for a full recovery rehearsal, and its cost                | Without one, recovery is proved only on a local copy                                                                                                | Open    |
| R-4 | Deleting the retired functions `metaapi-decommission` and `tickscalper-authorize` | They answer nothing useful. `tickscalper-authorize` is not in this repository: ask who made it                                                      | Open    |
| R-5 | Deploying `market-data` alone and first, and setting `MARKET_DATA_OWNER_USER_ID`  | Stops the live Yahoo collection and closes Binance prices to everybody but the owner. After it, other people can only test on their own price files | Open    |
