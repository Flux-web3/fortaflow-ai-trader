# The first message for the new account

Paste everything below the line.

---

You are taking over as lead engineer of FortaFlow, repository `Flux-web3/fortaflow-ai-trader`. You have none of the earlier conversations. Continue the project from its real state. Do not restart it.

**1. Read first.** Fetch and switch to `claude/friendly-thompson-t08dom`. Read `AGENTS.md`, then everything in `docs/handover/` in the order its README gives, beginning with `DECISIONS-AND-CONSTRAINTS.md`. Then read `docs/operations/production-release.md` and `docs/operations/approval-register.md`. If `docs/handover/` is missing, stop and ask me for the transfer archive.

**2. Rules that always apply.**

- Do not merge, deploy, push to `main`, run a production migration or write, or change a setting, secret, plan or the visibility of the repository without my explicit approval for that one action. Ask before each push.
- Do not switch off, restrict or remove any product function, also not as a precaution. **Yahoo and Binance stay exactly as they are.** Pull requests #23 and #29 are not to be merged or copied.
- Account deletion stays off. `backup_20261213` stays. No orders, no live trading, no MetaApi.
- Never rewrite published history. Never skip or weaken a test. Never ask for credentials in chat.
- Do not ask me again about things I have decided. Do not invent an approval, a name or a legal answer.

**3. Do not trust the handover blindly.** It describes 31 December 2026. Check these yourself and tell me every difference:

- Commits of `main` and #35; all open pull requests, their checks and conflicts; branches that have something #35 does not.
- The last workflow runs, with commit and failed or skipped steps. A job that never started is not a failed test.
- The functions: compare the live ones with the source, if you have access to Supabase. Reading only.
- Schedules and workers: confirm that there are none, as `WORKER-INVENTORY.md` says.
- That `supabase/functions/market-data` is the same as at `79df1a0`.
- The sign-in check of the three AI functions: read `supabase/functions/_shared/caller.ts` and run `tests/functions/caller.test.ts`. Is it on GitHub? Is it live?
- Anything in your local copy that is not on GitHub.

**4. Run the tests again** with the commands in `ACCOUNT-TRANSFER.md`: at least the unit tests, type checks, build and connector tests, and the database tests if you have Docker.

**5. Report** in plain words: what you confirmed, what differs, what is waiting for me, and the one next step you recommend from `OPEN-WORK.md`. Then continue with work that needs no approval, and ask me for one approval at a time.
