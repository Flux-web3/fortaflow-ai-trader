# Roadmap status — 19 December 2026

Follows `release-2026-12-13-baseline.md`. Status words are used strictly: Implemented, Tested,
CI-verified, Merged, Deployed.

## Moving the stacked drafts onto `main` (dry run only)

Each PR below targets a branch that is merged or stale. The fix is to merge `main` into the
head and retarget the PR to `main`, without rebasing. This session may push only to
`claude/friendly-thompson-t08dom`, so this was **dry-run in temporary worktrees and not
pushed**.

| PR                   | Head is behind `main`    | Merge of `main` | `bun test` after merge      | typecheck / check:edge | Quality gate against `main`                                                                                                                                                                               |
| -------------------- | ------------------------ | --------------- | --------------------------- | ---------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| #32 FFB-105 (MAVI)   | 87 commits               | (via #33) clean | (via #33)                   | (via #33)              | (via #33)                                                                                                                                                                                                 |
| #33 FFB-106 (MAVI)   | 87 commits; includes #32 | clean           | 2,504 pass, 22 skip, 0 fail | OK / OK                | passed (274 / 51)                                                                                                                                                                                         |
| #34 FFB-134 (MT5 gw) | 101 commits              | clean           | 2,439 pass, 25 skip, 0 fail | OK / OK                | **fails**: 4 markdown files from the PR's own commits (`docs/integrations/{README,metatrader,mt5-connector-plan}.md`, `docs/strategy-builder-v1.md`) are not Prettier-clean. Formatting only. ESLint 272. |

- #34's base, `strategy-builder-v1`, carries one commit not in `main` (`b28b5ff`, docs only). It
  comes along with the merge.
- **Needed:** permission to push merge commits to the three PR heads and to retarget their
  bases to `main`. These are draft PRs; nothing would be merged into `main`.

## MAVI (roadmap item 3)

- **On `main` / deployed:** only `docs/vie/mavi-fx-foundation.md`. No MAVI code ships.
- **In drafts:**
  - #32 FFB-105: canonical instrument, typed observations, decimal maths and measures.
  - #33 FFB-106: a provider qualification ledger with 36 records and 9 costs, a rights
    matrix and CME-verified specs.
  - The two drafts add about 6,900 lines, with tests.
  - Status: Implemented and Tested. They were CI-verified on 30 Nov against their old bases,
    and are not yet re-verified against `main`.
- **Gating finding (FFB-106):** no source qualified today supports CVD, footprint or
  transaction VWAP for EURUSD, XAUUSD or XAGUSD. Spot metals have no executed volume. The
  SWFX `volume` is quoted size and must not be labelled traded volume.
- **Blocked on the owner:** the intended MT5 broker, server and exact symbols, plus one run of
  the read-only export script in `docs/mavi/ffb-106-owner-requests.md` §1.

## Licensed data (roadmap item 4)

No provider is approved and nothing has been purchased. Owner decisions, in dependency order
(from FFB-106 §7):

1. **Market History expanded proposal**, $125/month: display licence, 1-minute and coarser,
   up to 500 MAU.
   - Replying "agreed" accepts it, so **do not reply** until legal review is done.
   - Territory is not stated in the proposal.
2. **Entity:** incorporation and UBO, needed for CME (minimum about $25,000 a quarter across
   two exchanges) and requested by LMAX.
3. **Vendor follow-ups:** drafts are written and none has been sent.
   - LMAX: XAU/XAG coverage.
   - Twelve Data: a written position.
   - CoinAPI: the conflict with §1.2 of its published terms.

The same-bar brief used free Binance Vision 1-minute crypto data for research only. It
licenses nothing for customer display.

## Planned vs actual, Strategy Passport, Event Intelligence (items 5–7)

Not started in this session. Planned vs actual depends on the stop/target decision: it must
not report a gap between backtest and actual results while that rule is unresolved.
