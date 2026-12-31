# Release status

**Nothing is approved and nothing of this release is live.** The procedure is `docs/operations/production-release.md`. The approvals are in `docs/operations/approval-register.md`. This page only says where things stand.

|                      | Status                                                                                                                               |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| Release candidate    | **Tested**, not merged. #35. The commit to release is its head on the day of approval, with every check green on exactly that commit |
| Migrations           | **Tested** locally and in CI. None applied to production                                                                             |
| Functions            | **Tested** locally and in CI. None deployed                                                                                          |
| Backup of production | **Not started.** The tool is tested on test data                                                                                     |
| Recovery             | **Not certified** (`docs/operations/recovery-certification.md`). Only a real backup, restored and checked, can change that           |
| Real MetaTrader 5    | **Not started.** Tests R1 to R10 need a Windows computer and a demo account                                                          |
| Account deletion     | **Off**, and must stay off                                                                                                           |

`production-release.md` was written before #35 contained the whole stack. Where it says "the head of the last pull request in that stack", that is now #35.

## What the owner has to do, in order

1. Name two people who keep the backup, and decide where it and its passphrases are kept (DD-12, DD-13).
2. Approve G1: backup and test restore. **Nothing may change in production before that.**
3. Decide R-1: whether 0027 will ever be applied. It has to come before 0030.
4. Approve 0031 with `connector` and `integrations` (G2a, G3a), then the other migrations (G2b).
5. Hosted tests (G4), then the Windows test (G5), then the other functions (G3b).
6. Decide D1, D2, D3 and D5, then approve the merge of #35 (G8). That publishes the app and the corrected privacy notice.

## Order, in short

- Migrations: **0031, 0028, 0029, 0030, 0032, 0033, 0034.** Never `supabase db push`: it would also apply 0026 and 0027.
- Functions: `connector`, `integrations`, then `broker`, `coach`, `chart-vision`, `market-data`, `strategy-interpret`, and `account-data` last and off. **Never deploy `broker` from `main`:** that would bring MetaApi back.
- Never change `INTEGRATIONS_ENCRYPTION_KEY`: every saved exchange key would become unreadable.
- Going back: each migration has a rollback, the website goes back to the deployment before it in Vercel, a function to its source at `c33cd09` (`broker`: at `a21ee3e`).

**The three AI functions can go first.** `coach`, `chart-vision` and `strategy-interpret` need no migration and no other part of the release. They still need their own approval, and gate 4 row B12 checks them.
