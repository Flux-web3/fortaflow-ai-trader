-- ===========================================================================
-- 0020 — the `ensure_rls` event trigger, in the repo, FAIL CLOSED.
--
-- Production has had a hand-made event trigger, `ensure_rls`, that turns on
-- row level security for every table created in `public`, calling
-- public.rls_auto_enable(). Its body is Supabase's documented snippet, which
-- wraps the ALTER TABLE in `EXCEPTION WHEN OTHERS THEN RAISE LOG`: if enabling
-- RLS fails, the table is created anyway, with RLS off and open to the Data API
-- under the platform's default grants, and the only trace is a LOG line.
-- Staging and every database built from this repo have neither the trigger nor
-- the function.
--
-- DECISION. The owner explicitly selected option 2 of
-- docs/security/ensure-rls-event-trigger-options.md on 19 Nov 2026, after
-- reviewing this implementation (recommended on 18 Nov, selected on 19 Nov):
-- keep the protection, and make it fail closed. This file is that option; it
-- replaces the draft that lived in supabase/proposals/. The selection covers
-- staging only; production promotion is a separate, explicit approval.
--
-- WHAT IT DOES TO EACH PROJECT (as read, read-only, on 18 Nov 2026)
--   production  ensure_rls -> public.rls_auto_enable(), enabled 'O', owner
--               postgres, log-and-continue body. §1 replaces the body in place
--               (same oid, same owner, same ACL); §2 finds the trigger and
--               keeps it as it is: not recreated, enabled state untouched.
--   staging and a fresh database: neither exists. §1 creates the function;
--               §2 creates the trigger with production's event and tag filter.
--   Both end with the same body, one trigger, and no EXECUTE for PUBLIC, anon
--   or authenticated. §4 reads it back and refuses to commit otherwise.
--   Production's other event triggers (pgrst_ddl_watch, issue_pg_*, owned by
--   supabase_admin) are not touched.
--
-- THE FUNCTION, AND HOW IT DIFFERS FROM PRODUCTION'S
--   * No exception handler of any kind. A failure to enable RLS aborts the
--     statement that created the table, and with it the transaction, so the
--     table does not remain.
--   * After the ALTER it reads pg_class.relrowsecurity for that table's oid and
--     raises if RLS is not on, so "the ALTER did not fail" is not taken as
--     proof that it worked.
--   * The table is named by its oid, cast to regclass and rendered by
--     pg_catalog.format('%s'), which schema-qualifies and quotes it (the
--     search_path is pg_catalog alone, so `public` is never "visible" and the
--     name always comes out qualified). No IF EXISTS: the table was created
--     by the statement being inspected, and a table that has vanished is an
--     error, not a skip.
--   * Production's four schema tests collapse to `schema_name = 'public'` (the
--     other three could never be true at the same time); skips are not logged.
--   * Same SECURITY DEFINER and `search_path = pg_catalog` as production, and
--     every reference in the body is schema-qualified anyway: with pg_catalog
--     alone on the path, the session's pg_temp is still searched FIRST for
--     relation and type names, so an unqualified `pg_class` or `regclass`
--     could be shadowed by a temporary object of the DDL author's. PL/pgSQL's
--     `record` is a keyword, not a looked-up type.
--   * No bypass setting, no environment branch: it behaves the same on every
--     project.
--   Handled: CREATE TABLE (partitions and `partition of` included), CREATE
--   TABLE AS, SELECT INTO, and partitioned tables, in schema `public` only.
--   Temporary tables (schema pg_temp) and other schemas are ignored.
--
-- WHO IT FIRES FOR ON HOSTED SUPABASE — AND WHO IT DOES NOT
-- Verified on staging (and rolled back) before this file was written: the
-- hosted `postgres` role is NOT a superuser, yet it can create an event
-- trigger; the trigger is owned by `postgres` and fires for `postgres`'s own
-- CREATE TABLE. That is supautils letting its privileged role do it. supautils
-- documents the other half: an event trigger created by a non-superuser is
-- SKIPPED when the DDL is run by a superuser or by one of its reserved roles
-- (the project's supautils.reserved_roles; the check file prints the list).
-- This file does not work around that, on purpose: the only way round is a
-- superuser-owned trigger, which would also run this fail-closed body (as
-- `postgres`, which cannot ALTER a table supabase_admin owns) inside platform
-- DDL and break it. So tables the platform creates in `public` are not covered,
-- exactly as production's trigger does not cover them today. §0 refuses if an
-- existing ensure_rls is owned by anyone but the role running this file.
-- Locally (plain PostgreSQL, `postgres` a superuser, no supautils) it fires for
-- every role.
--
-- THIS FILE'S OWN TRANSACTION, AND THE MIGRATIONS AFTER IT
--   * `supabase db push` and the SQL Editor run this file as one transaction
--     (with psql, use --single-transaction). §2 makes the trigger live inside
--     it: event triggers take effect immediately, in the transaction that
--     creates them. Nothing in this file creates a table, so it never fires
--     here. If any section raises, everything rolls back — function, trigger
--     and grants — and no version is recorded.
--   * Every later migration that creates a table in `public`, run as
--     `postgres`, fires it in that migration's own transaction. Each of them
--     already enables RLS explicitly (27 of 27 tables at 0019), so the
--     trigger's ALTER is a harmless repeat. If the ALTER fails, the migration
--     fails at that CREATE TABLE and `db push` rolls the whole file back with
--     no version recorded — the intended behaviour, at the cheapest moment.
--     `create table if not exists` on an existing table creates nothing, and
--     the trigger does nothing.
--   * A table created by a role whose tables `postgres` cannot ALTER (one
--     `postgres` is not a member of, given CREATE on `public`) now fails to
--     create instead of being born exposed. This repo creates none. The same
--     holds for an extension whose script creates a table in `public` while
--     the trigger is not skipped: if `postgres` cannot ALTER that table, the
--     CREATE EXTENSION fails rather than leaving it exposed.
--
-- NOT COVERED (unchanged from production's trigger)
--   Tables moved into `public` with ALTER TABLE ... SET SCHEMA; views,
--   materialized views and foreign tables; tables created before the trigger
--   existed (0018's check, query 3, lists any table in `public` without RLS).
--
-- WHO MAY RUN IT
-- `postgres`: the SQL Editor and `supabase db push` both connect as it. §0
-- refuses, before any change, if the running role does not own an existing
-- rls_auto_enable() or ensure_rls. Creating the trigger where it is absent
-- needs the event-trigger right described above; a role without it fails at
-- §2 with Postgres's own "permission denied to create event trigger", and the
-- transaction rolls back.
--
-- Consistent with 0018 §4, which revokes EXECUTE on rls_auto_enable() where it
-- exists: §3 makes the same revokes, so 0020 is complete with or without 0018.
-- Postgres does not check EXECUTE on an event trigger's function when it fires.
--
-- Idempotent: CREATE OR REPLACE, an existence test before CREATE EVENT
-- TRIGGER, REVOKE; a second run changes nothing and never makes a second
-- trigger.
-- Read-only check: supabase/checks/0020_ensure_rls_fail_closed_check.sql.
-- Reversible: supabase/rollback/0020_rollback.sql.
-- Tested: tests/sql/ensure_rls.sql.
-- ===========================================================================


-- ---------------------------------------------------------------------------
-- 0. Preconditions. Raises before any change; the message says what to do.
--
-- An existing ensure_rls is KEPT — its oid, enabled state and owner — so it
-- must already be what §4 will demand; a mismatch is a decision for a person,
-- not something to overwrite.
-- ---------------------------------------------------------------------------

do $$
declare
  fn oid := pg_catalog.to_regprocedure('public.rls_auto_enable()');
  me oid := (select r.oid from pg_catalog.pg_roles r where r.rolname = current_user);
  expected_tags constant text[] := array['CREATE TABLE', 'CREATE TABLE AS', 'SELECT INTO'];
  p record;
  et record;
begin
  if fn is not null then
    select pr.proowner, pr.prorettype into p from pg_catalog.pg_proc pr where pr.oid = fn;
    if p.prorettype <> 'pg_catalog.event_trigger'::pg_catalog.regtype then
      raise exception '0020 refused: public.rls_auto_enable() exists but returns %, not event_trigger. '
                      'Nothing was changed.', p.prorettype::pg_catalog.regtype;
    end if;
    if p.proowner <> me then
      raise exception '0020 refused: public.rls_auto_enable() is owned by %, not by %, the role running '
                      'this file. Nothing was changed.', pg_catalog.pg_get_userbyid(p.proowner), current_user
        using hint = 'On hosted Supabase run it as postgres: the SQL Editor and `supabase db push` both do.';
    end if;
  end if;

  select e.evtfoid, e.evtevent, e.evttags, e.evtenabled, e.evtowner into et
    from pg_catalog.pg_event_trigger e where e.evtname = 'ensure_rls';

  if found then
    if et.evtfoid is distinct from fn then
      raise exception '0020 refused: an event trigger named ensure_rls already calls %, not '
                      'public.rls_auto_enable(). Nothing was changed.', et.evtfoid::pg_catalog.regprocedure
        using hint = 'Decide which trigger should exist; drop or rename the other one by hand first.';
    end if;
    if et.evtevent <> 'ddl_command_end'
       or not coalesce(et.evttags @> expected_tags and et.evttags <@ expected_tags, false) then
      raise exception '0020 refused: ensure_rls fires on % for tags %, not on ddl_command_end for %. '
                      'Nothing was changed.', et.evtevent, coalesce(et.evttags::text, '(every tag)'), expected_tags;
    end if;
    if et.evtenabled not in ('O', 'A') then
      raise exception '0020 refused: ensure_rls is % (evtenabled %). This file keeps the existing trigger '
                      'as it is. Nothing was changed.',
                      case et.evtenabled when 'D' then 'disabled' else 'enabled for replica sessions only' end,
                      et.evtenabled
        using hint = 'If it should fire, run `alter event trigger ensure_rls enable;` deliberately, then re-run.';
    end if;
    if et.evtowner <> me then
      raise exception '0020 refused: ensure_rls is owned by %, not by %. Nothing was changed.',
                      pg_catalog.pg_get_userbyid(et.evtowner), current_user
        using hint = 'A superuser-owned trigger is not skipped for platform DDL; see the header.';
    end if;
  end if;

  if exists (select 1 from pg_catalog.pg_event_trigger e
              where e.evtfoid = fn and e.evtname <> 'ensure_rls') then
    raise exception '0020 refused: another event trigger also calls public.rls_auto_enable(): %. '
                    'Nothing was changed.',
                    (select pg_catalog.string_agg(e.evtname, ', ') from pg_catalog.pg_event_trigger e
                      where e.evtfoid = fn and e.evtname <> 'ensure_rls');
  end if;
end $$;


-- ---------------------------------------------------------------------------
-- 1. The function — FAIL CLOSED.
--
-- CREATE OR REPLACE keeps an existing function's oid, owner and ACL, so the
-- trigger that points at it keeps pointing at it.
-- ---------------------------------------------------------------------------

create or replace function public.rls_auto_enable()
returns event_trigger
language plpgsql
security definer
set search_path = pg_catalog
as $function$
declare
  cmd record;
  rls_on pg_catalog.bool;
begin
  for cmd in
    select c.objid, c.object_identity
      from pg_catalog.pg_event_trigger_ddl_commands() as c
     where c.command_tag in ('CREATE TABLE', 'CREATE TABLE AS', 'SELECT INTO')
       and c.object_type in ('table', 'partitioned table')
       and c.schema_name = 'public'
  loop
    -- No handler around this: if it fails, the CREATE fails with it.
    execute pg_catalog.format('alter table %s enable row level security',
                              cmd.objid::pg_catalog.regclass);

    select r.relrowsecurity into rls_on
      from pg_catalog.pg_class as r
     where r.oid = cmd.objid;

    if rls_on is not true then
      raise exception 'rls_auto_enable: row level security is not on for % after ALTER TABLE; '
                      'refusing to let the table be created without it', cmd.object_identity;
    end if;
  end loop;
end;
$function$;

comment on function public.rls_auto_enable() is
  'Event-trigger function for ensure_rls (migration 0020): enables RLS on every table created in '
  'public and fails the CREATE if it cannot. Not callable directly.';


-- ---------------------------------------------------------------------------
-- 2. The event trigger: created only if no trigger of that name exists.
--
-- An existing one passed §0, so it already calls this function with these
-- tags and is enabled; it is left exactly as it is.
-- ---------------------------------------------------------------------------

do $$
begin
  if not exists (select 1 from pg_catalog.pg_event_trigger where evtname = 'ensure_rls') then
    create event trigger ensure_rls
      on ddl_command_end
      when tag in ('CREATE TABLE', 'CREATE TABLE AS', 'SELECT INTO')
      execute function public.rls_auto_enable();
  end if;
end $$;


-- ---------------------------------------------------------------------------
-- 3. EXECUTE: nobody calls it directly. The same statements as 0018 §4.
--
-- Guarded on pg_roles so a plain Postgres applies the file. service_role is
-- not touched, as in 0018.
-- ---------------------------------------------------------------------------

revoke execute on function public.rls_auto_enable() from public;

do $$
begin
  if exists (select 1 from pg_catalog.pg_roles where rolname = 'anon') then
    revoke execute on function public.rls_auto_enable() from anon;
  end if;

  if exists (select 1 from pg_catalog.pg_roles where rolname = 'authenticated') then
    revoke execute on function public.rls_auto_enable() from authenticated;
  end if;
end $$;


-- ---------------------------------------------------------------------------
-- 4. Read it all back. Refuse to commit unless every fact holds.
-- ---------------------------------------------------------------------------

do $$
declare
  fn oid := pg_catalog.to_regprocedure('public.rls_auto_enable()');
  me oid := (select r.oid from pg_catalog.pg_roles r where r.rolname = current_user);
  expected_tags constant text[] := array['CREATE TABLE', 'CREATE TABLE AS', 'SELECT INTO'];
  p record;
  r record;
  n integer;
begin
  if fn is null then
    raise exception '0020: public.rls_auto_enable() does not exist';
  end if;

  select pr.prosecdef, pr.proconfig, pr.proowner, pr.prorettype, pr.prosrc, l.lanname into p
    from pg_catalog.pg_proc pr join pg_catalog.pg_language l on l.oid = pr.prolang
   where pr.oid = fn;

  if not p.prosecdef then
    raise exception '0020: rls_auto_enable() is not SECURITY DEFINER';
  end if;
  if p.proconfig is distinct from array['search_path=pg_catalog'] then
    raise exception '0020: rls_auto_enable() settings are %, expected {search_path=pg_catalog}', p.proconfig;
  end if;
  if p.proowner <> me then
    raise exception '0020: rls_auto_enable() is owned by %, expected %',
      pg_catalog.pg_get_userbyid(p.proowner), current_user;
  end if;
  if p.prorettype <> 'pg_catalog.event_trigger'::pg_catalog.regtype or p.lanname <> 'plpgsql' then
    raise exception '0020: rls_auto_enable() is not a plpgsql event-trigger function';
  end if;
  -- The body is this file's: it verifies relrowsecurity and has no handler.
  if p.prosrc !~ 'relrowsecurity' or p.prosrc ~* 'exception\s+when' then
    raise exception '0020: rls_auto_enable() does not have the fail-closed body';
  end if;

  select pg_catalog.count(*) into n from pg_catalog.pg_event_trigger where evtfoid = fn;
  if n <> 1 then
    raise exception '0020: % event triggers call rls_auto_enable(), expected exactly 1', n;
  end if;

  if not exists (
    select 1 from pg_catalog.pg_event_trigger e
     where e.evtname = 'ensure_rls'
       and e.evtfoid = fn
       and e.evtevent = 'ddl_command_end'
       and e.evtenabled in ('O', 'A')
       and e.evtowner = me
       and e.evttags @> expected_tags
       and e.evttags <@ expected_tags
  ) then
    raise exception '0020: ensure_rls is missing, disabled, owned by another role, or wired differently';
  end if;

  -- PUBLIC (grantee 0). A null proacl is the built-in default, which grants
  -- PUBLIC, so it is expanded rather than read as "no grants".
  if exists (
    select 1 from pg_catalog.pg_proc pr,
                  pg_catalog.aclexplode(coalesce(pr.proacl, pg_catalog.acldefault('f', pr.proowner))) a
     where pr.oid = fn and a.grantee = 0 and a.privilege_type = 'EXECUTE'
  ) then
    raise exception '0020: PUBLIC still holds EXECUTE on rls_auto_enable()';
  end if;

  -- The API roles, by what they can actually do (membership included).
  for r in select rolname from pg_catalog.pg_roles where rolname in ('anon', 'authenticated') loop
    if pg_catalog.has_function_privilege(r.rolname, fn, 'execute') then
      raise exception
        '0020: % still holds EXECUTE on rls_auto_enable(). A grant made by another grantor survived '
        'the revoke; see supabase/checks/0020_ensure_rls_fail_closed_check.sql.', r.rolname;
    end if;
  end loop;
end $$;
