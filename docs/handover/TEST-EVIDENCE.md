# Test evidence

A result counts only for the commit it names. After a push, read the new run on GitHub before relying on anything here.

## Hosted, on GitHub

**Run 53005017408**, workflow "Research workspace CI", attempt 1, pull request #35, branch `claude/friendly-thompson-t08dom`, commit `f0a148cd33e0b23a08e8ef96345899c1a37f9608`, 31 December 2026, 17:04:52 to 17:25:27 UTC: **success**. No step failed or was skipped.

| Job (id)                                               | Time (UTC)           | Result                                                                                                   |
| ------------------------------------------------------ | -------------------- | -------------------------------------------------------------------------------------------------------- |
| tests, types, edge, build, quality gate (164120411185) | 17:04:59 to 17:07:10 | 16 steps passed. 2,926 unit tests, 0 failed; 266 connector tests                                         |
| local Supabase (164120410924)                          | 17:04:58 to 17:25:26 | 26 steps passed. 158 database tests, 0 failed; SQL suites, undoing migrations, all browser tests, drills |
| production release rehearsal (164120411327)            | 17:04:55 to 17:12:46 | 15 steps passed                                                                                          |

| Earlier run | Commit    | Result                                                                                                                                                        |
| ----------- | --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 53004402222 | `fe8c431` | GitHub started none of the three jobs: "recent account payments have failed or your spending limit needs to be increased". **Billing, not code.** Nothing ran |
| 51614144534 | `79df1a0` | #50, success                                                                                                                                                  |
| 51608400013 | `f846469` | #48, two jobs failed: a test depended on file order, and another started with leftover rows. Repaired in #50                                                  |

## Local, on the commit with the sign-in check

Commit `1a08e5a0f5acacd93c1aec9d515e13ed7bca95a7`, 31 December 2026, in a Linux container with a local Supabase. The commits after it only add documents. **Not run on GitHub yet when this was written.**

| Check                                                                                                                                                                                                                            | Result                               |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------ |
| Unit tests                                                                                                                                                                                                                       | 2,931 passed, 0 failed               |
| Database tests, among them three with the real Auth service for the AI functions                                                                                                                                                 | 161 passed, 0 failed                 |
| SQL suites; undoing the migrations                                                                                                                                                                                               | Passed; 19 of 19                     |
| Browser: personal data 19, research 34, strategy builder 13, volume alerts 20 and off 31, journal 35 and off 12, outside requests 20, stored reports 7, MetaTrader disconnect 19, reliability and account data 29, 23 and off 11 | All passed                           |
| Restore drill, replay drill, release rehearsal                                                                                                                                                                                   | Passed                               |
| All 32 combinations of the switches                                                                                                                                                                                              | 33 of 33 checks                      |
| Connector                                                                                                                                                                                                                        | 266 run, 8 skipped (see below)       |
| Types for app, functions and tests; quality gate                                                                                                                                                                                 | Clean; ESLint at its baseline of 228 |

## What is skipped or not covered

- 181 unit test entries are skipped without a local database. They are the database tests, and they run in the database job.
- 8 connector tests need Windows. Nobody has run them for this release.
- One section of the SQL suite `ensure_rls.sql` needs a superuser, which the local database does not give.
- **Never tested:** a real MetaTrader 5 terminal, real exchange or cTrader accounts, the new functions on Supabase's own servers, a restore of a real production backup, a screen reader.
