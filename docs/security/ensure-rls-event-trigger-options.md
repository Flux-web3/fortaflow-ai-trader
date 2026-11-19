# `ensure_rls` event trigger: options

**Status: DECIDED — option 2 (fail closed), explicitly selected by the owner on
19 Nov 2026** after reviewing the implemented and locally tested
`supabase/migrations/0020_ensure_rls_fail_closed.sql` (branch
`ccr-3406d4c6-7ca5we-ensure-rls`). The selection authorises a draft PR and applying 0020
to **staging** only. Production promotion needs a separate, explicit approval.

| File                                                                                                                   | Role                                                                         |
| ---------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| [`supabase/migrations/0020_ensure_rls_fail_closed.sql`](../../supabase/migrations/0020_ensure_rls_fail_closed.sql)     | The migration                                                                |
| [`supabase/checks/0020_ensure_rls_fail_closed_check.sql`](../../supabase/checks/0020_ensure_rls_fail_closed_check.sql) | Read-only check, before and after                                            |
| [`supabase/rollback/0020_rollback.sql`](../../supabase/rollback/0020_rollback.sql)                                     | §1 back to production's option-1 body; §2 (commented) back to no trigger     |
| [`tests/sql/ensure_rls.sql`](../../tests/sql/ensure_rls.sql)                                                           | Behaviour, simulated failure, re-apply, production-shaped database, rollback |

`supabase/proposals/ensure_rls_event_trigger.sql`, the option 2 draft, is now a
pointer to 0020 (kept because 0018's header names that path). Migration 0018
still only revokes EXECUTE on `public.rls_auto_enable()` where the function
exists (FFB-089); 0020 makes the same revokes itself.

The rest of this document is the record the decision was made on. It was
written on 18 Nov 2026 (the option analysis), and the selection followed on
19 Nov 2026; corrections are marked. [What 0020 changes](#what-0020-changes)
at the end replaces the former "until the owner decides" section.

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
  _Correction (18 Nov 2026, verified on staging and rolled back before 0020 was
  written): the hosted `postgres` role is not a superuser, yet it can create an
  event trigger; the trigger is owned by `postgres` and fires for `postgres`'s
  own `CREATE TABLE`. 0020 does not pre-check this right with a heuristic: a
  role without it fails at `CREATE EVENT TRIGGER` with Postgres's own error,
  and the migration's transaction rolls back._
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
  and tables outside `public` are deliberately ignored. _As documented by
  supautils, the skip also applies to its reserved roles
  (`supautils.reserved_roles`; 0020's check prints the list). 0020 does not
  work around it: the only way round is a superuser-owned trigger, which would
  run the fail-closed body inside platform DDL on tables `postgres` cannot
  alter, and break it. 0020 refuses an existing `ensure_rls` owned by anyone
  but the role applying it._
- **Privilege boundary.** The function is SECURITY DEFINER as `postgres` and
  runs `ALTER TABLE <new table> ENABLE ROW LEVEL SECURITY` and nothing else. Its
  only input is `pg_event_trigger_ddl_commands()`; the table name comes from
  `object_identity`, which Postgres renders schema-qualified and quoted, so the
  statement cannot be redirected by the session's search_path. It can turn RLS
  on, never off. `search_path=pg_catalog` is sufficient: the body calls only
  pg_catalog functions and declares only `record`, which PL/pgSQL resolves to
  `pg_catalog.record` even when the session has created a `pg_temp.record`
  (tried). _Refinement in 0020: with `pg_catalog` alone on the path, the
  session's `pg_temp` is still searched first for relation and type names, so
  0020's body schema-qualifies every reference (`pg_catalog.pg_class`,
  `pg_catalog.regclass`, `pg_catalog.format`, ...) and names the table by its
  oid (`objid::pg_catalog.regclass`), which prints schema-qualified and
  quoted._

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

### Option 2 — keep the protection, FAIL CLOSED (SELECTED by the owner, 19 Nov 2026; migration 0020)

Same trigger, same tags, same SECURITY DEFINER and `search_path`, but no
exception handler: if RLS cannot be enabled on a new table in `public`, the
`CREATE TABLE` (and the whole transaction it is in) fails. Implemented in
`supabase/migrations/0020_ensure_rls_fail_closed.sql` (the draft that was in
`supabase/proposals/` is superseded). 0020 goes beyond the draft in four ways:
after the ALTER it reads `pg_class.relrowsecurity` for the table's oid and
raises if RLS is not on; it names the table by oid rather than by
`object_identity`; it keeps an existing `ensure_rls` exactly as it is,
enabled state included, and refuses (rather than re-enables) one that is
disabled, wired to other tags or another function, or owned by another role;
and its body's md5 is `d6b07cc13b5928474108e2104dd39788` (the draft's
`0386e89988f6299274d76b4c32612bfe` below is history).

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
  function as in option 1. Both are in `supabase/rollback/0020_rollback.sql`
  (§1 live, §2 commented out).
- **Convergence.** Migration 0020: Production's existing function is
  replaced in place and its trigger is reused; Staging's function and trigger
  are created. Both end byte-identical (body md5
  `d6b07cc13b5928474108e2104dd39788`, one enabled trigger, EXECUTE only for
  `postgres` and `service_role`). This exact 0020 convergence is asserted by
  `tests/sql/ensure_rls.sql` on staging-shaped and production-shaped databases
  (local PostgreSQL 17 + Supabase shims). The earlier proposal draft's body
  md5 `0386e89988f6299274d76b4c32612bfe` is historical only; it is not the
  function body installed by migration 0020.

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

## What 0020 changes

- **Production** (when 0020 is applied): the existing `ensure_rls` is kept —
  same oid, still enabled `O`, owner `postgres` — and `public.rls_auto_enable()`
  gets the fail-closed body in place (same oid, owner and ACL). EXECUTE is
  revoked from PUBLIC, `anon` and `authenticated` (a no-op where 0018 already
  did it).
- **Staging, and any database built from this repo**: 0020 creates the
  function and the trigger. The two environments stop differing here.
- **Every later `create table` in `public`** run by `postgres` (migrations, the
  SQL Editor) gets RLS from the trigger as well as from its own `enable row
level security`; if the trigger cannot enable it, the statement and its
  migration fail and roll back. Tables created by a superuser or a supautils
  reserved role are still not covered (see above).
- **0020 refuses, changing nothing,** if an `ensure_rls` exists that calls
  another function, is disabled or replica-only, has other tags, or is owned by
  a role other than the one applying 0020, or if another event trigger calls
  `rls_auto_enable()`. Each is a decision for a person.
- `supabase/checks/0020_ensure_rls_fail_closed_check.sql` reads all of this
  back, read-only, on either project, before or after; 0018's check, query 3,
  still lists every `public` table without RLS.
