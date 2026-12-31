# FortaFlow handover: start here

Written on 31 December 2026 for a Claude account that has none of the earlier conversations. Everything here was read from GitHub, Supabase and Vercel that day, unless a line says otherwise. **Check it before you rely on it:** `ACCOUNT-TRANSFER.md` has the commands.

| Read, in this order                                            | It answers                                                       |
| -------------------------------------------------------------- | ---------------------------------------------------------------- |
| [`DECISIONS-AND-CONSTRAINTS.md`](DECISIONS-AND-CONSTRAINTS.md) | What the owner decided, and what you may not do. **First**       |
| [`PROJECT-STATE.md`](PROJECT-STATE.md)                         | What the product is, how it is built, what works, what is live   |
| [`REPOSITORY-MAP.md`](REPOSITORY-MAP.md)                       | Every branch and pull request, and which one counts              |
| [`RELEASE-STATUS.md`](RELEASE-STATUS.md)                       | The release candidate, and what stands between it and production |
| [`OPEN-WORK.md`](OPEN-WORK.md)                                 | What is left, most important first, and who has to act           |
| [`WORKER-INVENTORY.md`](WORKER-INVENTORY.md)                   | Every function, workflow, queue and schedule                     |
| [`SECURITY-STATUS.md`](SECURITY-STATUS.md)                     | What was fixed, what is open, what a public repository shows     |
| [`TEST-EVIDENCE.md`](TEST-EVIDENCE.md)                         | Which tests ran on which commit                                  |
| [`ACCOUNT-TRANSFER.md`](ACCOUNT-TRANSFER.md)                   | How to take over, step by step                                   |
| [`NEW-CLAUDE-STARTUP-PROMPT.md`](NEW-CLAUDE-STARTUP-PROMPT.md) | The first message for the new account, ready to paste            |
| [`PR-35-DESCRIPTION.md`](PR-35-DESCRIPTION.md)                 | The description that pull request #35 should have                |

**In one paragraph.** The app is live from `main`. All unreleased work is in one branch, `claude/friendly-thompson-t08dom` (pull request #35), which contains #39 to #50. It is tested, and it is neither merged nor deployed. Production has no backup, account deletion is off, and every production step waits for the owner.

Status words are never swapped: Not started, In progress, Blocked, Implemented, Tested, Merged, Deployed.
