-- ===========================================================================
-- 0018 — the Supabase security advisor's findings that can be fixed without a
-- decision: table privileges on broker_credentials, the search_path of
-- touch_updated_at(), and EXECUTE on the two SECURITY DEFINER functions.
--
-- Run after 0015. Independent of 0016, 0017 and 0019: it touches no
-- constraint, no index and no function 0017 re-grants, so it applies the same
-- with or without them, before or after 0019. (When this was written
-- production was at 0015 and staging at 0017.)
--
-- WHAT THE ADVISOR SAID, AND WHAT WAS UNDERNEATH IT
-- Read on both projects with read-only catalogue queries before this file was
-- written. "P" is production, "S" is staging.
--
--   A. public.broker_credentials — OAuth refresh tokens — RLS enabled and no
--      policy (deliberate, 0006 §3; advisor lint 0008 is INFO and expected),
--      but anon and authenticated each held ALL SEVEN table privileges on
--      P and S: SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER
--      (relacl arwdDxtm, grantor postgres, from the platform's default
--      privileges on `public`). RLS filters the first four to zero rows, so
--      through PostgREST nothing leaked. The other three RLS does not filter
--      at all: TRUNCATE ignores row security, and TRIGGER lets the holder
--      attach a trigger to the table. Neither is reachable through
--      PostgREST, so this is depth rather than a live hole — but this is the
--      one table where a single policy added by mistake would hand refresh
--      tokens to the browser, and the other three credential tables
--      (provider_credentials, connector_devices, connector_pairings) already
--      have these grants revoked (0008 §17, 0012 §4) — on P and S alike.
--
--   B. public.touch_updated_at() — the BEFORE UPDATE trigger on 17 tables —
--      has no pinned search_path on P and S (lint 0011). Its full definition,
--      read with pg_get_functiondef on both, is
--          begin new.updated_at = now(); return new; end
--      (P carries CRLF line endings, from a paste into the SQL Editor; the
--      code is identical). It is SECURITY INVOKER, so a caller who sets
--      `search_path = attacker_schema, pg_catalog` and owns a now() there
--      gets it called on any row the caller can already UPDATE: a forged
--      updated_at, not an escalation. tests/sql/advisor_hardening.sql
--      demonstrates it on 0017 and shows it gone on 0018.
--      `search_path = ''` is safe for this body: `now()` is pg_catalog's,
--      and pg_catalog is searched implicitly — and first — whenever the path
--      does not name it; `new` is PL/pgSQL's trigger record, not a name
--      looked up in any schema. Nothing needs qualifying.
--
--   C. public.handle_new_user() — the signup trigger on auth.users, SECURITY
--      DEFINER — EXECUTE held by PUBLIC, anon, authenticated and service_role
--      on P and S (lints 0028/0029). Not exploitable as such: Postgres refuses
--      to call a `returns trigger` function directly ("trigger functions can
--      only be called as triggers"), so /rest/v1/rpc/handle_new_user can never
--      run the body. Fixed because the grant is meaningless at best, and the
--      advisor cannot tell it is harmless, which buries real findings.
--
--   D. public.rls_auto_enable() — the function behind production's
--      hand-made `ensure_rls` event trigger — SECURITY DEFINER, EXECUTE held by
--      PUBLIC, anon, authenticated and service_role on P (lints 0028/0029).
--      ABSENT on S and from every migration. Whether and how the event
--      trigger itself belongs in the repo is a separate decision with
--      operational consequences (its error policy): see
--      docs/security/ensure-rls-event-trigger-options.md and
--      supabase/proposals/ensure_rls_event_trigger.sql. This file neither
--      creates, alters nor drops the function or the trigger. It only
--      revokes EXECUTE where the function exists, which changes nothing about
--      when the trigger fires — Postgres does not check EXECUTE on an event
--      trigger's function when it fires — and is a no-op where it does not
--      exist.
--
-- WHY EACH CHANGE IS SAFE — MEASURED, NOT ASSUMED
-- Each claim below is a test in tests/sql/advisor_hardening.sql, run on local
-- PostgreSQL 16 + Supabase shims.
--
--   * A. The only code that touches broker_credentials is the `broker` Edge
--     Function, through admin() — createClient(SUPABASE_URL,
--     SUPABASE_SERVICE_ROLE_KEY), supabase/functions/broker/index.ts:53-56,
--     the only client in that file — at index.ts:158 (select), :177
--     (select), :186 and :340 (upsert). Nothing under src/ names the table.
--     The browser's one indirect contact is deleting a broker_connections row
--     (brokerService.ts), which cascades here; FK cascades run as the table
--     owner, not the caller, and the test proves an authenticated delete still
--     removes the credential row. service_role's SELECT/INSERT/UPDATE/DELETE
--     are restated, not changed.
--   * B. Every table carrying the touch trigger is updated in the test and gets
--     updated_at = now(), under a hostile search_path and an ordinary one.
--   * C. Postgres checks EXECUTE on a trigger function once, when the trigger is
--     created, never when it fires. On Supabase, signup is supabase_auth_admin
--     inserting into auth.users; that role holds EXECUTE on handle_new_user()
--     only through PUBLIC today (checked on S), so after this file it holds
--     none. The test inserts into auth.users as a role with no EXECUTE and
--     finds the profile row created.
--   * D. The test creates production's function and event trigger inside its
--     own transaction, applies this file, and then creates a table in `public`
--     as `authenticated` — which by then holds no EXECUTE — and finds RLS on.
--
-- WHO MAY RUN IT
-- The owner of the three functions and of broker_credentials: `postgres` on
-- hosted Supabase (non-superuser; the SQL Editor and `supabase db push` both
-- connect as it). No superuser or supautils privilege is needed — nothing here
-- touches an event trigger. §0 refuses, before any change, if the running role
-- does not own what it alters.
--
-- ATOMICITY
-- `supabase db push` and the SQL Editor each apply this file as one
-- transaction; a failure in §5 rolls back everything and records no version
-- in supabase_migrations.schema_migrations. With psql, use --single-transaction.
--
-- Idempotent. REVOKE, GRANT and ALTER FUNCTION ... SET are no-ops in the
-- target state, and §5 reads the result rather than trusting the statements.
--
-- NOTHING HERE WIDENS ACCESS. The only GRANT restates privileges service_role
-- already holds on broker_credentials.
--
-- NOT DONE HERE, DELIBERATELY
--   * The `ensure_rls` event trigger (see D). Pending an owner decision.
--   * EXECUTE on touch_updated_at() for anon/authenticated: it is SECURITY
--     INVOKER, uncallable except as a trigger, and the advisor does not flag
--     it. Harmless to revoke; not what the advisor asked for.
--   * The platform default privileges that caused A (every new table in
--     `public` is born with ALL granted to anon and authenticated). Same
--     reasoning as 0017's header: per creating role, invisible to grep, and
--     platform-owned state best changed once, deliberately.
--   * Leaked-password protection (lint `auth_leaked_password_protection`, P
--     only): an Auth setting, not SQL.
-- ===========================================================================


-- ---------------------------------------------------------------------------
-- 0. Preconditions. Raises before any change; the message says what to do.
-- ---------------------------------------------------------------------------

do $$
declare
  obj record;
begin
  if to_regprocedure('public.handle_new_user()') is null
     or to_regprocedure('public.touch_updated_at()') is null
     or to_regclass('public.broker_credentials') is null then
    raise exception '0018 refused: run 0001-0006 first (a function or table it changes is missing). '
                    'Nothing was changed.';
  end if;

  -- ALTER FUNCTION needs ownership; a REVOKE by a non-owner only warns and
  -- changes nothing, which §5 would catch — but after the fact. Asked here
  -- instead, so the wrong role fails before the first statement.
  for obj in
    select p.oid::regprocedure::text as name, p.proowner as owner
      from pg_proc p
     where p.oid in (to_regprocedure('public.handle_new_user()'),
                     to_regprocedure('public.touch_updated_at()'),
                     to_regprocedure('public.rls_auto_enable()'))
    union all
    select c.oid::regclass::text, c.relowner
      from pg_class c
     where c.oid = 'public.broker_credentials'::regclass
  loop
    if not pg_has_role(current_user, obj.owner, 'usage') then
      raise exception
        '0018 refused: role % does not own (or inherit the owner of) %, which is owned by %. '
        'Nothing was changed.', current_user, obj.name, pg_get_userbyid(obj.owner)
        using hint = 'On hosted Supabase run it as postgres: the SQL Editor and `supabase db push` both do.';
    end if;
  end loop;
end $$;


-- ---------------------------------------------------------------------------
-- 1. (A) broker_credentials: the API roles hold nothing.
--
-- Guarded on pg_roles as 0008 §17 and 0017 §2 are, so a plain Postgres still
-- applies the file. REVOKE ALL on a table also removes any column-level
-- grants. service_role's four are restated because the `broker` Edge Function
-- selects and upserts (insert + update) and deletes by cascade; postgres is
-- the owner and needs no grant.
-- ---------------------------------------------------------------------------

do $$
begin
  if exists (select 1 from pg_roles where rolname = 'anon') then
    revoke all on public.broker_credentials from anon;
  end if;

  if exists (select 1 from pg_roles where rolname = 'authenticated') then
    revoke all on public.broker_credentials from authenticated;
  end if;

  if exists (select 1 from pg_roles where rolname = 'service_role') then
    grant select, insert, update, delete on public.broker_credentials to service_role;
  end if;
end $$;


-- ---------------------------------------------------------------------------
-- 2. (B) touch_updated_at(): pin the search_path, leave the body alone.
--
-- ALTER rather than CREATE OR REPLACE, so each project keeps the body it has
-- (production's CRLF copy included), its owner and its ACL; only proconfig
-- changes.
-- ---------------------------------------------------------------------------

alter function public.touch_updated_at() set search_path = '';


-- ---------------------------------------------------------------------------
-- 3. (C) handle_new_user(): nobody calls it but the trigger.
--
-- service_role is not touched: it bypasses RLS already and the advisor does
-- not ask for it.
-- ---------------------------------------------------------------------------

revoke execute on function public.handle_new_user() from public;

do $$
begin
  if exists (select 1 from pg_roles where rolname = 'anon') then
    revoke execute on function public.handle_new_user() from anon;
  end if;

  if exists (select 1 from pg_roles where rolname = 'authenticated') then
    revoke execute on function public.handle_new_user() from authenticated;
  end if;
end $$;


-- ---------------------------------------------------------------------------
-- 4. (D) rls_auto_enable(), only where it exists.
--
-- Present on production (hand-made), absent on staging and on any project
-- built from this repo. Nothing else about the function or its event trigger
-- is touched: see the header and docs/security/ensure-rls-event-trigger-options.md.
-- ---------------------------------------------------------------------------

do $$
begin
  if to_regprocedure('public.rls_auto_enable()') is not null then
    revoke execute on function public.rls_auto_enable() from public;

    if exists (select 1 from pg_roles where rolname = 'anon') then
      revoke execute on function public.rls_auto_enable() from anon;
    end if;

    if exists (select 1 from pg_roles where rolname = 'authenticated') then
      revoke execute on function public.rls_auto_enable() from authenticated;
    end if;
  end if;
end $$;


-- ---------------------------------------------------------------------------
-- 5. Read it all back. Refuse to commit unless every fact holds.
--
-- As in 0017 §3: a REVOKE naming a grant this role did not make only warns,
-- and has_*_privilege() follows role membership, so this asks what each role
-- can actually do rather than what the statements above intended.
-- ---------------------------------------------------------------------------

do $$
declare
  r record;
  fn_touch oid := to_regprocedure('public.touch_updated_at()');
begin
  -- A. Nothing at table or column level for the API roles. has_table_privilege()
  -- given a list answers "any of", which is what is wanted here.
  for r in select rolname from pg_roles where rolname in ('anon', 'authenticated') loop
    if has_table_privilege(r.rolname, 'public.broker_credentials',
         'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER')
       or has_any_column_privilege(r.rolname, 'public.broker_credentials',
         'SELECT, INSERT, UPDATE, REFERENCES') then
      raise exception
        '0018: % still holds a privilege on public.broker_credentials. A grant made by another '
        'grantor survived the revoke; see supabase/checks/0018_advisor_hardening_check.sql.',
        r.rolname;
    end if;
  end loop;

  -- A. service_role keeps each of the four the Edge Function needs — asked one
  -- at a time, because a list would mean "any of".
  if exists (
    select 1
      from pg_roles pr, unnest(array['SELECT', 'INSERT', 'UPDATE', 'DELETE']) as p(priv)
     where pr.rolname = 'service_role'
       and not has_table_privilege('service_role', 'public.broker_credentials', p.priv)
  ) then
    raise exception '0018: service_role lacks a privilege the broker Edge Function needs on broker_credentials';
  end if;

  -- A. RLS still on with no policy: the revoke is a second wall, not a replacement.
  if not (select relrowsecurity from pg_class where oid = 'public.broker_credentials'::regclass) then
    raise exception '0018: RLS is off on public.broker_credentials';
  end if;
  if exists (select 1 from pg_policy where polrelid = 'public.broker_credentials'::regclass) then
    raise exception '0018: public.broker_credentials has a policy; 0006 §3 says it must have none';
  end if;

  -- B.
  if (select proconfig from pg_proc where oid = fn_touch) is distinct from array['search_path=""'] then
    raise exception '0018: touch_updated_at() settings are %, expected {search_path=""}',
      (select proconfig from pg_proc where oid = fn_touch);
  end if;

  -- C and D. PUBLIC holds no EXECUTE. A null proacl is the built-in default,
  -- which grants PUBLIC, so it is expanded rather than read as "no grants".
  if exists (
    select 1
      from pg_proc p, aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
     where p.oid in (to_regprocedure('public.handle_new_user()'),
                     to_regprocedure('public.rls_auto_enable()'))
       and a.grantee = 0 and a.privilege_type = 'EXECUTE'
  ) then
    raise exception '0018: PUBLIC still holds EXECUTE on handle_new_user() or rls_auto_enable()';
  end if;

  -- C and D. The named roles; D only where the function exists.
  for r in
    select e.rolname, e.fn
      from (values ('anon', 'public.handle_new_user()'),
                   ('authenticated', 'public.handle_new_user()'),
                   ('anon', 'public.rls_auto_enable()'),
                   ('authenticated', 'public.rls_auto_enable()')) as e(rolname, fn)
      join pg_roles pr on pr.rolname = e.rolname
     where to_regprocedure(e.fn) is not null
  loop
    if has_function_privilege(r.rolname, r.fn, 'execute') then
      raise exception
        '0018: % still holds EXECUTE on %. A grant made by another grantor survived the revoke; '
        'see supabase/checks/0018_advisor_hardening_check.sql.', r.rolname, r.fn;
    end if;
  end loop;
end $$;
