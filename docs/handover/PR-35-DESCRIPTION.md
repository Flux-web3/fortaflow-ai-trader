# Title and text that pull request #35 should have

The current ones describe 13 December. Replacing them needs the owner's approval.

**Title:** `Release candidate: reliability, privacy, MetaTrader 5 disconnect, deletion (off), and sign-in check for the AI functions`

**Text:**

---

**Not approved for merge. Merging publishes the website.** The steps and approvals are in `docs/operations/production-release.md` and `docs/operations/approval-register.md`. Start with `docs/handover/README.md`.

This branch contains #39 to #50, and:

- **AI coach, chart reading and strategy reading** answer signed-in people only, checked with Supabase Auth. Nothing changes for people who are signed in.
- **Strategy DNA** no longer shows invented recovery figures or a combined robustness score. Monte Carlo and DNA have regression tests.
- **Backtest report** says how it handles a stop and a target in the same bar.
- **Type checks for tests** went from 49 known errors to none.
- **Yahoo and Binance are unchanged.** `4d71777` restricted them and `f0a148c` took that back completely.
- **Handover documents** in `docs/handover/`.

Off and staying off: account deletion, volume alerts, journal attribution, run attempts, measurement. Migrations 0031, 0028, 0029, 0030, 0032, 0033 and 0034 are included and not applied.

**Tests:** `docs/handover/TEST-EVIDENCE.md`. A green run is not approval for production.

🤖 Generated with [Claude Code](https://claude.com/claude-code)
