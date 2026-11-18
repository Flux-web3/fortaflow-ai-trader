-- ===========================================================================
-- PROPOSAL — PENDING OWNER DECISION. NOT A MIGRATION. DO NOT APPLY YET.
--
-- Captures production's hand-made `ensure_rls` event trigger in the repo,
-- with the error policy the owner has not yet chosen. Written as option 2 of
-- docs/security/ensure-rls-event-trigger-options.md (FAIL CLOSED: if RLS cannot
-- be enabled on a new table in `public`, the CREATE TABLE fails). The doc has
-- option 1's body (production's, log-and-continue) for a swap-in, and option 3,
-- which replaces the trigger instead.
--
-- Lives in supabase/proposals/, not supabase/migrations/, for the reason
-- rollback/ and checks/ do: `supabase db push` applies every .sql in
-- migrations/. Once the owner decides, the chosen variant becomes a numbered
-- migration (the next free number) — this file is its draft.
--
-- WHAT IT DOES TO EACH PROJECT (as read on 2026-11-18)
--   production  has ensure_rls -> public.rls_auto_enable() (log-and-continue
--               body). §1 replaces the function body in place; §2 sees the
--               trigger and creates nothing. Same trigger, new error policy.
--   staging     has neither. §1 creates the function; §2 creates the trigger.
--   Both end in the same state, which §4 verifies.
--
-- WHO MAY RUN IT
-- CREATE EVENT TRIGGER is superuser-only in Postgres. On hosted Supabase
-- `postgres` is not a superuser; supautils lets members of
-- supautils.privileged_role (`supabase_privileged_role`, which `postgres` is a
-- member of on both projects) create event triggers, run as the superuser and
-- owned by the caller. §0 checks for either and refuses before any change.
--
-- Idempotent and never creates a second trigger: CREATE OR REPLACE for the
-- function, an existence check on pg_event_trigger for the trigger, and §4
-- fails if any count is not exactly one. Under `supabase db push` the file is
-- one transaction: any failure rolls all of it back and records no version.
-- ===========================================================================


-- ---------------------------------------------------------------------------
-- 0. Preconditions.
-- ---------------------------------------------------------------------------

do $$
declare
  privileged_role text := nullif(current_setting('supautils.privileged_role', true), '');
  can_event_trigger boolean;
  et record;
begin
  can_event_trigger := (select rolsuper from pg_roles where rolname = current_user)
    or (privileged_role is not null
        and exists (select 1 from pg_roles where rolname = privileged_role)
        and pg_has_role(current_user, privileged_role, 'member'));

  select e.evtname, e.evtenabled, e.evtfoid into et
    from pg_event_trigger e where e.evtname = 'ensure_rls';

  if found and et.evtfoid is distinct from to_regprocedure('public.rls_auto_enable()') then
    raise exception
      'ensure_rls proposal refused: an event trigger named ensure_rls already calls %, not '
      'public.rls_auto_enable(). Nothing was changed.', et.evtfoid::regprocedure;
  end if;

  if (not found or et.evtenabled = 'D') and not can_event_trigger then
    raise exception
      'ensure_rls proposal refused: role % cannot % event triggers. Nothing was changed.',
      current_user, case when found then 'alter' else 'create' end
      using hint = 'Run as a superuser, or on hosted Supabase as postgres (a member of '
                   'supautils.privileged_role).';
  end if;

  if to_regprocedure('public.rls_auto_enable()') is not null
     and not pg_has_role(current_user,
           (select proowner from pg_proc where oid = to_regprocedure('public.rls_auto_enable()')),
           'usage') then
    raise exception 'ensure_rls proposal refused: role % does not own public.rls_auto_enable(). '
                    'Nothing was changed.', current_user;
  end if;
end $$;


-- ---------------------------------------------------------------------------
-- 1. The function — OPTION 2, FAIL CLOSED.
--
-- Differences from production's body, and only these:
--   * no EXCEPTION WHEN OTHERS: a failure to enable RLS aborts the statement
--     that created the table, instead of being written to the server log
--     (where nobody reads it) and leaving an exposed table behind;
--   * the four redundant schema tests collapse to `schema_name = 'public'`
--     (the others could never be true at the same time as that one);
--   * a skipped table is not logged: LOG lines for every temporary table are
--     noise, and there is nothing to act on.
-- search_path stays pg_catalog, as production has it: the body calls only
-- pg_catalog functions, declares only `record`, and builds the ALTER from
-- cmd.object_identity, which Postgres renders schema-qualified and quoted.
-- ---------------------------------------------------------------------------

create or replace function public.rls_auto_enable()
returns event_trigger
language plpgsql
security definer
set search_path = pg_catalog
as $function$
declare
  cmd record;
begin
  for cmd in
    select *
      from pg_event_trigger_ddl_commands()
     where command_tag in ('CREATE TABLE', 'CREATE TABLE AS', 'SELECT INTO')
       and object_type in ('table', 'partitioned table')
       and schema_name = 'public'
  loop
    -- No exception handler, on purpose: see §1's header.
    execute format('alter table %s enable row level security', cmd.object_identity);
  end loop;
end;
$function$;

comment on function public.rls_auto_enable() is
  'Event-trigger function for ensure_rls: enables RLS on every table created in public, '
  'and fails the CREATE TABLE if it cannot. Not callable directly.';


-- ---------------------------------------------------------------------------
-- 2. The event trigger: created only if absent, re-enabled if disabled.
-- ---------------------------------------------------------------------------

do $$
begin
  if not exists (select 1 from pg_event_trigger where evtname = 'ensure_rls') then
    create event trigger ensure_rls
      on ddl_command_end
      when tag in ('CREATE TABLE', 'CREATE TABLE AS', 'SELECT INTO')
      execute function public.rls_auto_enable();
  elsif exists (select 1 from pg_event_trigger where evtname = 'ensure_rls' and evtenabled = 'D') then
    alter event trigger ensure_rls enable;
  end if;
end $$;


-- ---------------------------------------------------------------------------
-- 3. EXECUTE: nobody calls it directly. Same statements as 0018 §4.
-- ---------------------------------------------------------------------------

revoke execute on function public.rls_auto_enable() from public;

do $$
begin
  if exists (select 1 from pg_roles where rolname = 'anon') then
    revoke execute on function public.rls_auto_enable() from anon;
  end if;
  if exists (select 1 from pg_roles where rolname = 'authenticated') then
    revoke execute on function public.rls_auto_enable() from authenticated;
  end if;
end $$;


-- ---------------------------------------------------------------------------
-- 4. Read it back.
-- ---------------------------------------------------------------------------

do $$
declare
  fn oid := to_regprocedure('public.rls_auto_enable()');
  n integer;
begin
  select count(*) into n from pg_event_trigger where evtfoid = fn;
  if n <> 1 then
    raise exception 'ensure_rls proposal: % event triggers call rls_auto_enable(), expected exactly 1', n;
  end if;
  if not exists (
    select 1 from pg_event_trigger
     where evtname = 'ensure_rls' and evtfoid = fn and evtevent = 'ddl_command_end'
       and evtenabled <> 'D'
       and evttags @> array['CREATE TABLE', 'CREATE TABLE AS', 'SELECT INTO']
       and evttags <@ array['CREATE TABLE', 'CREATE TABLE AS', 'SELECT INTO']
  ) then
    raise exception 'ensure_rls proposal: ensure_rls is missing, disabled or wired differently';
  end if;
  if not (select prosecdef from pg_proc where oid = fn)
     or (select proconfig from pg_proc where oid = fn) is distinct from array['search_path=pg_catalog'] then
    raise exception 'ensure_rls proposal: rls_auto_enable() is not SECURITY DEFINER with search_path=pg_catalog';
  end if;
  if exists (
    select 1 from pg_proc p, aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
     where p.oid = fn and a.privilege_type = 'EXECUTE'
       and (a.grantee = 0 or pg_get_userbyid(a.grantee) in ('anon', 'authenticated'))
  ) then
    raise exception 'ensure_rls proposal: PUBLIC, anon or authenticated can still EXECUTE rls_auto_enable()';
  end if;
end $$;


-- ---------------------------------------------------------------------------
-- ROLLBACK (by hand, on purpose)
--
-- To production's state before this proposal (option 1 body, trigger kept):
-- re-run the option 1 CREATE OR REPLACE from the options doc. To staging's
-- state before it (no trigger at all):
--
--   drop event trigger if exists ensure_rls;
--   drop function if exists public.rls_auto_enable();
--
-- Dropping it on production removes a protection production has had since it
-- was pasted in; do that only as a deliberate choice of option 3.
-- ---------------------------------------------------------------------------
