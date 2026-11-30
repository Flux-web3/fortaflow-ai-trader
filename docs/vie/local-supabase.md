# Local Supabase environment: Auth, RLS and seed (24 Nov 2026)

Status: **verified locally**, on the official Supabase CLI stack. It runs only on loopback. No Staging or Production credential is read, and no remote schema was changed.

## What runs

| Service                                       | Port           | Used by                                |
| --------------------------------------------- | -------------- | -------------------------------------- |
| Postgres 17 (`supabase/postgres:17.12.0.000`) | 54322          | migrations, SQL suites                 |
| GoTrue (Auth)                                 | via Kong 54321 | sign-up, sign-in, refresh and sign-out |
| PostgREST                                     | via Kong 54321 | profile, strategy and RLS checks       |
| Kong                                          | 54321          | the single API URL                     |

Studio, Storage, Realtime, Edge Runtime, analytics, Supavisor, Mailpit and postgres-meta are excluded because nothing here uses them. Storage-backed tests (journal images) therefore cover the `storage.objects` RLS rules at the SQL level only, not through the Storage API.

## Commands

```bash
scripts/local-supabase/stack.sh start   # start, apply 0001–0019, seed users A and B
scripts/local-supabase/stack.sh reset   # drop and re-apply every migration, then re-seed
scripts/local-supabase/stack.sh test    # real Auth/RLS test plus the repo SQL suites
scripts/local-supabase/stack.sh stop    # discard the stack
```

**Environment notes:**

- `SUPABASE_CLI` can point at a newer CLI. Version 3.2.0 was used here; the repo devDependency is 2.115.
- In this sandbox, `public.ecr.aws` returned "Data limit exceeded". The fix was `SUPABASE_INTERNAL_IMAGE_REGISTRY=docker.io`.
- The Docker daemon had to be started by hand (`dockerd`).

## Seed (`scripts/local-supabase/seed.mjs`)

- **Two deterministic users, A and B:**
  - fixed UUIDs and `*.example.test` emails;
  - **local-only** passwords, stored in `env.mjs`;
  - created through the real GoTrue admin API, so the `on_auth_user_created` trigger creates the profiles exactly as in a real signup.
- The seed then marks each profile `onboarded` and adds one strategy per user.
- It is idempotent: a second run converges to the same state.
- `--check` verifies the seeded state.
- The service-role key is used only in this Node process. `env.mjs` refuses any non-loopback URL.

## Real Auth and RLS results (`tests/db/auth-rls.local.test.ts`)

**Result: 15 of 15 passed, with 49 assertions**, against GoTrue, PostgREST and Postgres. No responses are mocked.

| Area                   | What is asserted (by the server, not the UI)                                                                        |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------- |
| Sign-up                | A new user gets a session, and the trigger creates a profile with `onboarded=false`.                                |
| Sign-in                | The right password works. A wrong one gets 400 `invalid_credentials`.                                               |
| Session restore        | A new client on the same storage restores the session, and `getUser()` validates it server-side.                    |
| Refresh                | A new, rotated refresh token is issued, and the API accepts the new access token.                                   |
| Sign-out               | The refresh token is revoked (reuse gets 400). GoTrue also refuses the old access token.                            |
| Invalid / expired JWT  | Both get 401 from PostgREST; the expired one reports "JWT expired". GoTrue also refuses the invalid one.            |
| User switching         | One client signed in as A and then B sees only B's strategy.                                                        |
| Isolation              | Each user reads only their own profile and strategies.                                                              |
| ID tampering           | A's filters on B's ids return `[]`.                                                                                 |
| Update / delete denial | A's PATCH and DELETE on B's rows affect 0 rows. **Ground truth is re-read with the service role and is unchanged.** |
| Ownership forgery      | An insert with `user_id = B`, or moving A's own row to B, gets 403 (`with check`).                                  |
| Anon                   | Reads return `[]`; writes are refused.                                                                              |
| Credential tables      | `broker_credentials` and `provider_credentials` get 403 (no grant), not just empty results.                         |
| Keys                   | The anon key carries role `anon` and is distinct from the service-role key.                                         |

Without `LOCAL_SUPABASE_*` set, the suite is **skipped visibly**. With `REQUIRE_LOCAL_SUPABASE=1` (used by CI), a missing stack is a failure.

## Policies and grants (inspected on the local DB)

- All `public` tables have RLS enabled. Only `strategy_drafts` and `strategy_imports` (0024) also use FORCE, as defence in depth.
- Owner tables use `own rows` (ALL) with `auth.uid() = user_id` in both `using` and `with check`.
- Provider read surfaces are SELECT-only.
- Profiles have separate select, insert and update policies.
- `anon` and `authenticated` have the Supabase default table grants; RLS is the boundary. The exception is the credential and connector tables, where they have no grant.
- `handle_new_user` is SECURITY DEFINER and not executable by `anon` or `authenticated`.

## Repo SQL suites on the local DB (`tests/sql`)

| Suite                          | Result                                                                                                                            |
| ------------------------------ | --------------------------------------------------------------------------------------------------------------------------------- |
| rls.sql                        | PASS                                                                                                                              |
| rls_core.sql                   | PASS. It needs `storage.allow_delete_query=true`, because newer storage schemas block direct DELETE; the suite rolls back anyway. |
| parent_ownership.sql           | PASS                                                                                                                              |
| function_privileges.sql        | PASS                                                                                                                              |
| fk_indexes.sql                 | PASS                                                                                                                              |
| parent_ownership_migration.sql | NOT RUN. It needs a database at 0015.                                                                                             |
| strategy_spec.sql (0024)       | PASS (38 checks: legacy definitions unchanged, staged spec snapshots, write guard, shape checks, two-user drafts/imports, grants) |
| `*_rollback_parity.sql`        | NOT RUN by `stack.sh sql` (they need the migration before their own). `stack.sh parity` runs each at its version: all 4 PASS.     |
| ensure_rls.sql                 | **KNOWN-ENV-DIFF**: §1–§2 pass; §3 needs a superuser (local `postgres` is not). Identical at 0023, before 0024.                   |
| advisor_hardening.sql          | **KNOWN-ENV-DIFF**, not a pass. Details below.                                                                                    |

**`advisor_hardening.sql` in detail:**

- **Where it fails.** It fails at the 3D probe, a table created by `authenticated`.
- **Why.** On this image, `supautils.reserved_roles` includes `authenticated`, and supautils skips user event triggers for DDL by reserved roles. As a result, the in-test `ensure_rls` copy never fires.
- **Exposure.** The API roles hold no CREATE on `public`, so nothing is exposed.
- **Assertions not executed.** Those after line 636 were not run.
- **Gate behaviour.** `stack.sh` accepts only this exact failure. Any other failure fails the gate.
- **Staging.** Whether hosted Staging behaves the same is unverified.

## Known limitations

- The local stack is not hosted parity. Production has a hand-made `ensure_rls` event trigger that Staging and local lack (`docs/security/ensure-rls-event-trigger-options.md`).
- Email confirmation is off locally, so the confirmation flow is not exercised.
- No migration was needed; none was written or applied anywhere.
