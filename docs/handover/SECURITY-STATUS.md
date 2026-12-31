# Security status

This repository is public. **Do not add exploit steps, keys, customer data or production readings here.** Give the owner details in private.

## Protections that are tested

| Protection                                                                 | Test                                                                            |
| -------------------------------------------------------------------------- | ------------------------------------------------------------------------------- |
| Each person sees only their own rows, also through related tables          | `tests/sql/rls*.sql`, `tests/security/tenancy*.test.ts`, `tests/db`             |
| No order, withdrawal or transfer in any function or in the connector       | `tests/security/no-order-write.test.ts`, `connector/tests/test_readonly.py`     |
| Logs hold no personal data, tokens or strategy text                        | `tests/functions/log.test.ts`                                                   |
| Deletion stays paused unless every condition holds                         | `tests/db`, `scripts/e2e/flag-matrix.mjs`                                       |
| The three AI functions answer signed-in people only (**in #35, not live**) | `tests/functions/caller.test.ts`, `tests/db/ai-functions-sign-in.local.test.ts` |

## The sign-in check of the AI functions

- **What.** `coach`, `chart-vision` and `strategy-interpret` ask Supabase Auth who the caller is, before they read the request or contact Anthropic (`supabase/functions/_shared/caller.ts`). Nothing the caller writes about themselves counts, and the limit per person uses the id that Auth returned.
- **Answers.** Not signed in: 401, "Sign in again to use this." Auth cannot be reached: nobody gets in, with "try again shortly". Neither tells anything about the setup.
- **Tested** with a stub and with the real local Supabase Auth: no token, public key, forged, altered and unsigned tokens, another person's id in the request, a deleted account, Auth out of order, and a signed-in person.
- **For signed-in people nothing changes.** No screen, key or setting changes. `market-data` is not touched.
- **Open:** it is not deployed. Until it is, the live versions depend on the gateway's check alone. An independent limit is the spending cap in the Anthropic account, which only the owner can see.

## Known and open

All of these need the owner's approval (`OPEN-WORK.md`): no backup; CORS open to any website in four functions; two unused functions online; email code length and leaked-password check; the limits per person live in memory, so they start again when a function restarts; packages with notices. Supabase's advisor also reports four tables with row security and no policy (on purpose: only the server uses them) and `confirm_strategy_version` (on purpose: it checks the owner itself).

## What the public repository shows

All branches and their history were searched on 31 December 2026 with patterns for keys, tokens, private keys, passwords and connection strings. All 58 pictures were looked at. **No real secret was found.** That is not proof that there is none, and patterns do not find everything.

| Class                    | What                                                                                                                                                                                                                                                           | Proposal                                                                                                                                          |
| ------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1. Public and fine       | Source, tests, migrations, brand files; screenshots, which show invented data; keys and passwords in tests, all invented or for the local database                                                                                                             | Keep                                                                                                                                              |
| 2. Public but sensitive  | Supabase project reference and Vercel ids; names of settings; the runbooks with known weaknesses, the missing backup and the schema `backup_20261213`                                                                                                          | Keep: the release needs them, and none of them opens anything. Deploy the fixes soon                                                              |
| 3. The owner has to look | `docs/vie/provider-rights-requests.md` (on `main`): emails with providers, their answers, a price offer, message and case numbers. `docs/operations/roadmap-status-2026-12-19.md` (in #35): refers to the same talks. The owner's email address in the commits | Move the first document to Notion and leave a short status page; remove the details from the second. Use GitHub's private address for new commits |
| 4. Confirmed secret      | None found                                                                                                                                                                                                                                                     |                                                                                                                                                   |
| 5. Cannot be taken back  | Everything that has been public, in every clone and cache since 31 December                                                                                                                                                                                    | Moving a file protects only future versions. History is **not** rewritten: Lovable depends on it, and it needs a plan to preserve it and approval |

Nothing in class 3 has been moved or changed.

**If a real secret turns up:** stop, tell the owner in private which one and where, and let the owner replace it at the provider first. Do not rewrite history and do not post it anywhere.
