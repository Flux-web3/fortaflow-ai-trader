# `ensure_rls` event trigger: options

**Status: PENDING OWNER DECISION.** Recommendation: option 2 (fail closed).
Nothing in `supabase/migrations/` creates, alters or drops the trigger or its
function until the owner picks an option. Migration 0018 only revokes EXECUTE
on `public.rls_auto_enable()` where the function already exists (FFB-089).

Draft SQL for option 2: [`supabase/proposals/ensure_rls_event_trigger.sql`](../../supabase/proposals/ensure_rls_event_trigger.sql).
`supabase/proposals/` is not applied by `supabase db push`.

## What exists today (read-only catalogue queries, 2026-11-18)

|                                 | Production (`mviixxdgkwjbkqnsozkr`)                                                                                  | Staging (`zmcuxkxtlnxqyigsxhdk`) |
| ------------------------------- | -------------------------------------------------------------------------------------------------------------------- | -------------------------------- |
| Event trigger `ensure_rls`      | present, enabled (`O`), `ddl_command_end`, tags `CREATE TABLE`, `CREATE TABLE AS`, `SELECT INTO`, owner `postgres`   | **absent**                       |
| `public.rls_auto_enable()`      | present: SECURITY DEFINER, `search_path=pg_catalog`, owner `postgres`, prosrc md5 `99be20677b456ea8d3be47bdd44fb369` | **absent**                       |
| EXECUTE on it (before 0018)     | PUBLIC, `anon`, `authenticated`, `service_role` (advisor lints 0028/0029)                                            | n/a                              |
| In any repo migration           | no                                                                                                                   | no                               |
| Tables in `public` with RLS off | 0 of 27                                                                                                              | 0 of 27                          |
| `postgres` superuser            | no; member of `supautils.privileged_role` (`supabase_privileged_role`)                                               | same                             |

Production's function is Supabase's own documented snippet ("Auto-enable RLS for
new tables", guides/database/postgres/row-level-security), character for
character, pasted in by hand. Its loop wraps the `ALTER TABLE` in
`EXCEPTION WHEN OTHERS THEN RAISE LOG ...`: **if enabling RLS fails, the table
is created anyway with RLS off, and the only trace is a LOG line.**

So the two environments already differ for the next `create table` in
`public`: production turns RLS on by itself, staging does not. A test that
passes on staging proves nothing about that on production.

### What the trigger actually protects

Every migration in this repo enables RLS on every table it creates (27 of 27,
checked by a static scan of `supabase/migrations/`). The trigger therefore adds
nothing for tables created _by this repo's migrations_. It protects against a
table created some other way — the SQL Editor, the Lovable editor writing a
migration that forgets `enable row level security`, a script — becoming
readable through the Data API, because the platform's default privileges give
`anon` and `authenticated` ALL on every new table in `public`.

### Facts that hold for every option

- **Who can create it.** `CREATE EVENT TRIGGER` is superuser-only in Postgres.
  On hosted Supabase, supautils lets members of `supautils.privileged_role`
  (which `postgres` is, on both projects) create one; it runs as the superuser
  and hands ownership to the caller. The SQL Editor and `supabase db push` both
  connect as `postgres`, so either can apply it. A role without that right fails
  with `permission denied to create event trigger`; the proposal checks first
  and refuses with a clear message before changing anything.
- **Inside `supabase db push`.** Each migration file is one transaction.
  `CREATE EVENT TRIGGER` and `CREATE FUNCTION` are transactional, so a failure
  anywhere in the file rolls all of it back and records no version in
  `supabase_migrations.schema_migrations`; the next push retries cleanly.
- **EXECUTE is irrelevant to firing.** Postgres does not check EXECUTE on an
  event trigger's function when it fires. Shown locally: after revoking
  EXECUTE from `authenticated`, a table created by `authenticated` still came
  out with RLS on (`tests/sql/advisor_hardening.sql` §3D). That is why 0018 can
  revoke it now, independently of this decision.
- **Who it does not fire for.** supautils skips event triggers owned by a
  non-superuser while a superuser (e.g. `supabase_admin`) runs the DDL, so
  platform-created tables are not covered under any option. Temporary tables
  and tables outside `public` are deliberately ignored.
- **Privilege boundary.** The function is SECURITY DEFINER as `postgres` and
  runs `ALTER TABLE <new table> ENABLE ROW LEVEL SECURITY` and nothing else. Its
  only input is `pg_event_trigger_ddl_commands()`; the table name comes from
  `object_identity`, which Postgres renders schema-qualified and quoted, so the
  statement cannot be redirected by the session's search_path. It can turn RLS
  on, never off. `search_path=pg_catalog` is sufficient: the body calls only
  pg_catalog functions and declares only `record`, which PL/pgSQL resolves to
  `pg_catalog.record` even when the session has created a `pg_temp.record`
  (tried).

## The options

### Option 1 — keep production's behaviour exactly (log and continue)

Capture production's body byte for byte (prosrc md5
`99be20677b456ea8d3be47bdd44fb369`) with `CREATE OR REPLACE`, create the trigger
only if absent, revoke EXECUTE. To use it, replace §1 of the proposal file with
production's body (it is reproduced verbatim in `tests/sql/advisor_hardening.sql`
§3D).

- **Operational impact.** None on production (the replace is a no-op). Staging
  gains the trigger. A table whose RLS cannot be enabled is still created, open
  to the Data API under the default grants, with a LOG line nobody reads.
  Measured locally: with the function owned by a role that cannot alter the new
  table, `CREATE TABLE` succeeded and the table had `relrowsecurity = false`.
- **Migration safety.** Never aborts a migration that creates a table. The
  same property is the risk: a failure is silent.
- **Privilege boundary.** As above. The `EXCEPTION` block also swallows errors
  that have nothing to do with ownership.
- **Rollback.** `drop event trigger if exists ensure_rls; drop function if
exists public.rls_auto_enable();` returns staging to today. On production
  that removes a protection it has today — do it only as a choice of option 3.
- **Convergence.** Production unchanged; staging gains an identical trigger
  and function. Both end identical.

### Option 2 — keep the protection, FAIL CLOSED (recommended, PENDING OWNER DECISION)

Same trigger, same tags, same SECURITY DEFINER and `search_path`, but no
exception handler: if RLS cannot be enabled on a new table in `public`, the
`CREATE TABLE` (and the whole transaction it is in) fails. Draft:
`supabase/proposals/ensure_rls_event_trigger.sql`.

- **Operational impact.** Nothing changes for any table created by `postgres`
  — every migration, the SQL Editor, the dashboard — because `postgres` owns
  what it creates and the ALTER succeeds. It changes the outcome only where
  option 1 silently left a table exposed: there, the create fails with the real
  error (locally: `must be owner of table ffb089_policy_probe`). Measured: same
  probe as option 1, opposite result.
- **Migration safety.** A failing ALTER aborts the migration that created the
  table; under `supabase db push` that is a clean rollback with no version
  recorded, and the push reports the error. The realistic way to hit it is a
  table created in `public` by a role `postgres` is not a member of — not
  something this repo does. Applying the proposal itself needs `postgres`
  (privileged role) and is idempotent: re-running it changed nothing and never
  produced a second trigger (two applies on each of a staging-like and a
  production-like database).
- **Privilege boundary.** As above, minus the blanket `WHEN OTHERS`.
- **Rollback.** To option 1: re-run option 1's `CREATE OR REPLACE` (one
  statement, trigger untouched). To staging's current state: drop trigger and
  function as in option 1.
- **Convergence.** Production: function body replaced in place, existing
  trigger reused (not recreated). Staging: function and trigger created. Both
  end byte-identical (body md5 `0386e89988f6299274d76b4c32612bfe`, one trigger,
  enabled, EXECUTE only for `postgres` and `service_role`), verified locally
  from both starting shapes. All SQL suites pass afterwards.

**Why this one.** The trigger exists to catch the mistake where a table is
exposed. Option 1 detects that mistake and then lets it through; option 2 turns
it into an error at the moment it is made, which is the only point at which it
is cheap to fix. It costs nothing on the paths this repo uses.

### Option 3 — replace it with a documented protection

Drop the trigger on production (staging never had it) and rely on checks that
live in the repo:

- **A static test** (bun, `tests/architecture/` or `tests/security/`, like
  `tenancy.test.ts`, which already parses migrations): every
  `create table` in `public` in `supabase/migrations/*.sql` must be matched by
  `alter table ... enable row level security` in the same or a later file.
  Feasible today: a prototype scan finds all 27 tables covered. It must handle
  `create table if not exists`, schema-qualified and quoted names, and
  `create table ... as`.
- **Supabase's built-in options** (from `search_docs`, guides/api/securing-your-api
  and guides/database/postgres/row-level-security): tables created in the
  dashboard Table Editor get RLS by default; there is **no project setting**
  that enables RLS for tables created in SQL — Supabase's documented answer
  for that is this very event trigger. Supabase is moving the platform default
  to revoke the automatic `anon`/`authenticated` grants on new tables and
  functions; a project can opt in now with
  `alter default privileges for role postgres in schema public revoke ...`.
  That closes the same hole differently (a new table is unreachable rather than
  RLS-protected), with the trade-offs 0017's header lists.

- **Operational impact.** No DDL-time behaviour at all. A table created outside
  migrations (SQL Editor, scripts) is caught by nothing except the default-privilege
  change, if adopted.
- **Migration safety.** Nothing to fail at deploy; the static test fails in CI
  instead, before merge.
- **Privilege boundary.** No SECURITY DEFINER code at all. The default-privilege
  change is per creating role (`postgres` only).
- **Rollback.** Re-create via option 1 or 2.
- **Convergence.** Production: `drop event trigger ensure_rls; drop function
public.rls_auto_enable();`. Staging: nothing. Both end with no trigger.

The static test is worth adding under any option; it is not the decision this
document asks for.

## What happens until the owner decides

- Production keeps its log-and-continue trigger. From 0018 on, `anon` and
  `authenticated` can no longer EXECUTE its function (advisor lints 0028/0029
  clear for it); the trigger fires exactly as before.
- Staging still has no trigger; the environments still differ here.
- `supabase/checks/0018_advisor_hardening_check.sql` query 3 lists every event
  trigger and every `public` table without RLS, on either project, read-only.
