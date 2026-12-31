# Repository map

`Flux-web3/fortaflow-ai-trader`, default branch `main`. **Public since 31 December 2026**, changed by the owner. Read from GitHub on 31 December 2026: 34 open and 18 closed pull requests, no issues, releases or tags. It is the only repository of this project; the documents outside it are in Notion (`PROJECT-STATE.md`).

## The branches that count

| Branch                                  | Commit                                                                        | What it is                                                                                         |
| --------------------------------------- | ----------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| `main`                                  | `c33cd094cdfb0ea17b8960c4eb8fce65b06af757`                                    | Live. A push here deploys the website                                                              |
| `claude/friendly-thompson-t08dom` (#35) | `f0a148cd33e0b23a08e8ef96345899c1a37f9608`, and the handover commits after it | **The release candidate: continue here.** Contains everything unreleased that is meant for release |

`git merge-base --is-ancestor` confirms that #35 contains the heads of #39 to #48 and #50. So those pull requests are records of how it was built, not separate work.

```mermaid
flowchart LR
  M[main c33cd09] --> R45[#45 = #39 to #44] --> R46[#46 deletion] --> R47[#47 history] --> R48[#48 checkpoints and #49] --> R50[#50 CI fixes] --> R35[#35 release candidate]
  M --> R35
```

## Pull requests to know

| #       | Head      | Base                                  | State on 31 December                                                                                   | What to do                                                                                  |
| ------- | --------- | ------------------------------------- | ------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------- |
| **#35** | `f0a148c` | `main`                                | Open draft, no conflicts. Title and text still describe 13 December: use `PR-35-DESCRIPTION.md`        | Release candidate. Merging it publishes the app (gate 8)                                    |
| **#50** | `79df1a0` | `claude/deletion-closure-checkpoints` | Open draft, no conflicts, all checks green                                                             | Repairs both failures of #48. Can go into #48's branch with approval. Not a production step |
| **#48** | `f846469` | `claude/deletion-assurance-recovery`  | Open draft, two of three checks red: a test depended on file order, another started with leftover rows | #50 resolves both. #35 already has the repair                                               |
| #39–#47 | see below | stacked                               | Open drafts                                                                                            | Contained in #35. Can be closed once #35 is merged, with approval                           |
| #52     | `ce9a99d` | `main`                                | Open draft, checks green. Made in another session                                                      | The owner decides: a check of files before each commit                                      |

## Work that is in no other branch

Nothing here is in #35. **Do not delete these branches.**

| #        | Head                 | Content                                               | Remaining                                                          |
| -------- | -------------------- | ----------------------------------------------------- | ------------------------------------------------------------------ |
| #34      | `cff6afe`            | MetaTrader gateway run by FortaFlow, migration 0025   | Needs a Windows host, which costs money                            |
| #32, #33 | `1dc65c4`, `e94d4a3` | MAVI instruments and provider ledger                  | Needs broker symbols, server times and rights from the owner       |
| #20      | `7b8ed11`            | Answers only our own website (CORS) in four functions | Based on old functions: carry the idea over, do not merge as it is |
| #12      | `981f3fc`            | Test kit for two accounts on a hosted project         | Was made for staging, which no longer exists                       |
| #14      | `7e40a64`            | The first workflow and stricter lint                  | The workflow is replaced. The lint clean-up is not carried over    |
| #17      | `e63eca7`            | Hides Google when it is off; email code template      | Check against the current sign-in page first                       |
| #25      | `8583ad9`            | A second version of the price-file import             | #24 and #26 were chosen and are on `main`                          |
| #23, #29 | `428632d`, `9b41657` | Restricting Yahoo and Binance                         | **Against the owner's decision. Never merge or port**              |

## Older ones whose content is on `main`

Contained completely: #19 `c0ee4a1`, #27 `f9b4a26`, #28 `777989b`. Brought in another way, with small differences: #13 `82c6ed9`, #16 `715863c`, #18 `b20452c`, #21 `d1dd2ed`, #22 `24d2f82`, #24 `540c4ac`, #26 `d72eb91`, #30 `b28b5ff`. They can be closed with approval, after a last comparison.

Inside #35: #39 `185e00a`, #40 `a21ee3e`, #41 `57c8481`, #42 `b655195`, #43 `213b431`, #44 `c6229a8`, #45 `c67ead1`, #46 `0699958`, #47 `9ba52b8`.

## Closed

Merged: #1 to #11, #15, #31, #36 (blue design), #37 (volume alerts, off), #38 (journal attribution, off), and #49 (release package, into #48's branch, not into `main`). Not merged: #51 (review settings), replaced by #52. What they left open is in `OPEN-WORK.md`.

Everything not named here can be listed with the commands in `ACCOUNT-TRANSFER.md`.
