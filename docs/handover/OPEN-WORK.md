# Open work

Who has to act: **A** finished here · **B** waits only for a push to GitHub · **C** needs the owner's approval · **D** needs access to production, after approval · **E** needs something from outside.

## Most important first

| #   | What                                                                                            | Class | Next step                                                                                                         |
| --- | ----------------------------------------------------------------------------------------------- | ----- | ----------------------------------------------------------------------------------------------------------------- |
| 1   | Sign-in check of `coach`, `chart-vision` and `strategy-interpret`: tested in #35, **not live**  | C, D  | Owner approves deploying these three. Then `production-release.md`, gate 3 commands for these names only, and B12 |
| 2   | Production has **no backup**                                                                    | C, D  | DD-12, DD-13, G1                                                                                                  |
| 3   | MetaTrader 5: disconnecting does not stop the trader's computer for certain in the live version | C, D  | G2a and G3a                                                                                                       |
| 4   | The live privacy notice is not correct. The corrected one is in #35                             | C     | D1, G8                                                                                                            |
| 5   | `main` still contains the MetaApi code, although the live `broker` does not                     | C     | Merging #35 ends it. Until then never deploy `broker` from `main`                                                 |
| 6   | Whether the old MetaApi account and token still exist at MetaApi is unknown                     | E     | The owner looks in that account. Do not claim it is done without evidence                                         |
| 7   | #35 has an old title and text                                                                   | C     | Replace them with `PR-35-DESCRIPTION.md`                                                                          |
| 8   | #50 into #48's branch                                                                           | C     | Not needed for the release (#35 has it). It only makes #48 green                                                  |
| 9   | MetaTrader 5 on a real Windows computer: R1 to R10                                              | E     | `production-release.md`, gate 5. Demo account. Passwords never leave that computer                                |
| 10  | An exchange sync stops when the browser page is closed                                          | C     | Decide on a scheduler. Design in `docs/integrations/sync.md`, setting `RUN_JOBS_SECRET`                           |
| 11  | `coach`, `chart-vision`, `market-data`, `broker` answer any website (CORS)                      | C     | Carry over the idea of #20, change no behaviour, test, deploy with approval                                       |
| 12  | Two unused functions are still online. Both only answer 410                                     | C, D  | Remove `metaapi-decommission` and `tickscalper-authorize`                                                         |
| 13  | Supabase settings: email codes shorter than 8 digits; no check for leaked passwords             | C, D  | Decide on both. The second may need a paid plan: check first                                                      |
| 14  | Volume alerts and journal attribution are built and off; 0026 and 0027 not applied              | C     | R-1. Nothing until the owner asks                                                                                 |
| 15  | Nobody receives an alarm when the service fails; no incident owner                              | C     | `docs/operations/monitoring-runbook.md`                                                                           |
| 16  | 28 notices about packages used for building and testing, none new compared with `main`          | A     | `bun audit`; update step by step with the full test run                                                           |
| 17  | Never tested with a screen reader                                                               | E     | Somebody who uses one. The automatic accessibility checks pass                                                    |
| 18  | `deletion_history_check()` takes about 0.7 s at 2,700 records                                   | A     | Matters only once deletion is on                                                                                  |
| 19  | Data rights of price providers; replies from providers                                          | E     | `docs/vie/provider-rights-requests.md`. Changes nothing about Yahoo and Binance                                   |
| 20  | MAVI (#32, #33) and the MetaTrader gateway (#34)                                                | E     | Broker symbols, server times and tick data; a Windows host. No paid host is approved                              |
| 21  | Public repository: two documents hold business details                                          | C     | `SECURITY-STATUS.md`, last section                                                                                |
| 22  | Old pull requests to close                                                                      | C     | `REPOSITORY-MAP.md`                                                                                               |
| 23  | Notion is behind the code since December                                                        | C     | `docs/operations/spr-09-proposed-notion-updates.md`                                                               |

Later in the roadmap (`docs/operations/roadmap-status-2026-12-19.md`): Strategy Passport, Event Intelligence, live volume and price alerts, export to MetaTrader. Not started.

## What existed only in the old session

| What                                          | Class | Where it is now                                                                |
| --------------------------------------------- | ----- | ------------------------------------------------------------------------------ |
| Sign-in check, its tests, these documents     | B     | Commits on `claude/friendly-thompson-t08dom` after `f0a148c`                   |
| First version of the sign-in check, `b5c1e62` | A     | Replaced: it trusted the text of the token. The current one asks Supabase Auth |
| Two trial merges, `13f430a` and `7885fcc`     | A     | Not needed: #45 is the same merge, done properly                               |
| Four drafts of the backup tool                | A     | Not needed: replaced by `scripts/ops/backup-gate/` in #45 and later            |

The three replaced ones are in the transfer archive as `local-only.bundle` and `superseded-backup-drafts.patch`, for the record only.
