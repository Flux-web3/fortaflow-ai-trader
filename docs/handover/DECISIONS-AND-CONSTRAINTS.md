# Decisions and constraints

These are the owner's. Do not reopen them, and do not read an older document as permission to act against them.

## Never, without the owner's explicit approval for that one action

- Merge, close, rewrite or force-push a pull request or branch. Lovable syncs with this repository: **published history is never rewritten** (`AGENTS.md`).
- Deploy anything. Pushing to `main` deploys the website, so that counts.
- Run a migration, restore or any write on the production database. Change a secret, setting, plan, bill or the repository's visibility.
- Switch any product function on or off, restrict it or remove it, **not even as a precaution**. Write the risk down and prepare the fix instead.
- Enable account deletion. Delete or change the schema `backup_20261213`.
- Choose or pay for a provider, or accept a provider's terms.

A green test run or a working preview is **not** approval for production. An approval covers one step, not the next one.
Do not ask the owner again about something decided here.

## Product decisions in force

| Decision                                                                                                                                   | Where                                                             |
| ------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------- |
| **Yahoo and Binance prices stay exactly as they are.** On 31 December 2026 the owner had a restriction undone and said to leave both alone | Commit `f0a148c`. See the note below                              |
| No order is ever placed, changed or cancelled. No live strategy execution. The product only reads accounts                                 | `tests/security/no-order-write.test.ts`                           |
| MetaTrader 5 through our own connector on the trader's Windows computer. No MetaApi and no other paid bridge. No broker password           | `connector/README.md`, #40                                        |
| When stop and target are hit in the same bar: keep the cautious rule and say so in the report (A and E)                                    | `docs/quant/same-bar-decision-brief.md`                           |
| Strategy DNA: no invented recovery figures (F-1); the combined robustness score is gone (F-2)                                              | #35                                                               |
| Journal history is kept after an entry is deleted, until the account is deleted                                                            | `docs/journal/attribution.md`                                     |
| `VITE_JOURNAL_ATTRIBUTION_UI_ENABLED` and `VITE_VIE_ALERTS_UI_ENABLED` are off. Volume alerts are not to be switched on                    | `src/lib/journalAttribution/flag.ts`, `src/lib/vieAlerts/flag.ts` |
| There is no staging project. The original Supabase project is used as it is                                                                | The free plan's second place is used elsewhere                    |
| No paid hosting and no paid GitHub capacity                                                                                                |                                                                   |
| Account deletion stays off. Its time limits (5 minutes, 24 hours) are proposals                                                            | `docs/operations/deletion-decision-register.md`                   |
| `backup_20261213` is obsolete. It goes only after a verified backup and restore, with approval and a named operator                        | `docs/operations/release-runbook.md`                              |
| MAVI symbols are never guessed: no assumed broker suffixes                                                                                 | #32, #33                                                          |

**Yahoo and Binance.** `docs/vie/market-data-exposure.md`, `docs/vie/spr20-provider-rights-matrix.md` and pull requests #23 and #29 describe an earlier plan to restrict them. That plan is **not in force**. Do not port it, propose it as a precaution or merge those two. The question of data rights stays recorded there; the decision is the owner's.

## Still open, and only the owner can decide

All are in `docs/operations/approval-register.md`: gates G1 to G8, D1 to D24, DD-1 to DD-20 and the release questions. None is answered. Never fill in a name, date, legal opinion or approval.

## How to work

- Credentials never go through chat, commits, logs or these documents.
- Tests are never skipped, weakened or switched off to get a green result. Known failures are written down.
- Report exactly: what ran, on which commit, with what result. A local run is not a hosted one.
