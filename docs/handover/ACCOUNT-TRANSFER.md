# Taking over with a new Claude account

Nothing needed is in the old account: no conversation, session, memory or scheduled task. If the check in step 3 fails, the last commits were not pushed: ask the owner for the transfer archive and read "If the handover is not on GitHub".

## Steps for the owner

1. **GitHub.** In the new Claude account, connect GitHub and give the Claude app access to `Flux-web3/fortaflow-ai-trader`.
2. **Supabase, Vercel and Notion.** Connect them if the new account should be able to look things up. Reading is enough to continue. Without them it can still build and test everything.
3. Start a session on this repository, on the branch `claude/friendly-thompson-t08dom`, and paste `NEW-CLAUDE-STARTUP-PROMPT.md`.
4. When the new account has confirmed the checks below, you can disconnect the old account.

**No password, key or token has to be handed over.** They are stored in Supabase and Vercel and stay there. Never send one in a chat. This repository's tests need none.

## Checks for the new account

```bash
git fetch origin
git switch claude/friendly-thompson-t08dom && git pull --ff-only
git log --oneline -5                                       # the handover commit, on top of f0a148c
git merge-base --is-ancestor f0a148c HEAD && echo ok
git merge-base --is-ancestor 79df1a0 HEAD && echo "ok: contains the release package"
test -f supabase/functions/_shared/caller.ts && echo "ok: sign-in check"
git diff 79df1a0 HEAD --stat -- supabase/functions/market-data   # must print nothing
git rev-parse origin/main                                  # c33cd09… unless something was merged since
git ls-remote --heads origin | wc -l                       # 49 branches and more
gh api 'repos/Flux-web3/fortaflow-ai-trader/pulls?state=open&per_page=100' --jq '.[]|"\(.number) \(.head.sha[0:7]) \(.head.ref)"'
gh api 'repos/Flux-web3/fortaflow-ai-trader/actions/runs?per_page=5' --jq '.workflow_runs[]|"\(.id) \(.head_sha[0:7]) \(.conclusion)"'
```

## Run it

```bash
bun install --frozen-lockfile                  # Bun 1.4.4
bun test tests && bun run typecheck && bun run check:edge && bun run check:tests && bun run build
(cd connector && python3 -m unittest discover -s tests -t .)
node scripts/ci/quality-gate.mjs origin/main   # after committing
```

With Docker and the Supabase command line tool, also the database:

```bash
bash scripts/local-supabase/stack.sh start && bash scripts/local-supabase/stack.sh reset
bash scripts/local-supabase/stack.sh test && bash scripts/local-supabase/stack.sh parity
```

The browser tests, drills and the release rehearsal are listed, with their exact commands and settings, in `.github/workflows/research-workspace-ci.yml`. In a Claude cloud session: download the Supabase tool as a release file, set `SUPABASE_CLI` to it, and set `SUPABASE_INTERNAL_IMAGE_REGISTRY=docker.io` if images do not download.

## How work is done here

- Commit on `claude/friendly-thompson-t08dom` or a new branch, with normal commits. Never rewrite what was pushed.
- The owner approves each push, merge and production step by itself.
- A migration gets a rollback, a test and a line in `scripts/ops/release/order.txt`.

## If the handover is not on GitHub

The archive holds the commits as `handover.bundle`. In a clone of the repository:

```bash
sha256sum -c SHA256SUMS                         # in the unpacked archive
git fetch <archive>/handover.bundle handover:handover
git log --oneline f0a148c..handover
```

Then, with the owner's approval: `git push origin handover:claude/friendly-thompson-t08dom`.
