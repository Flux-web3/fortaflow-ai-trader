-- ===========================================================================
-- Tests for migration 0020 — the `ensure_rls` event trigger, fail closed.
--
-- WHAT IT ASSERTS
--   1. Catalogue: public.rls_auto_enable() is a plpgsql event-trigger function,
--      SECURITY DEFINER, settings exactly {search_path=pg_catalog}, owned by
--      the role running this file (the role that applied 0020), with the
--      fail-closed body (verifies relrowsecurity, no exception handler, every
--      catalogue reference schema-qualified). Exactly one event trigger calls
--      it: ensure_rls, ddl_command_end, enabled, production's three tags,
--      owned by the function's owner. PUBLIC, anon and authenticated hold no
--      EXECUTE, and anon/authenticated calling it are refused by the privilege.
--   2. Behaviour: CREATE TABLE (a quoted, awkward name included), CREATE TABLE
--      AS, SELECT INTO, a partitioned table and its partition, all in `public`,
--      come out with RLS on; a table in another schema and a temporary table
--      are left alone; a temporary `pg_class` shadowing the catalogue does not
--      change the result (the body's references are qualified).
--   3. FAIL CLOSED, by simulated failure (see THE SIMULATION below): CREATE
--      TABLE, CREATE TABLE AS, SELECT INTO, a partitioned table and a partition
--      each fail with the ALTER's real error, and none of them exists
--      afterwards; a multi-statement unit (a migration's shape) loses its
--      earlier statements too; a table outside `public` is still created.
--   4. Re-applying 0020 changes nothing (function and trigger keep their oids,
--      shape and ACL; no second trigger), and keeps an ensure_rls that was set
--      to ENABLE ALWAYS as it is.
--   5. Production-shaped database: production's log-and-continue function and
--      trigger, with production's ACL, created here. The same simulation shows
--      that body FAILS OPEN (table created, RLS off). 0020 then replaces the
--      body in place (same function oid), keeps the trigger (same oid, still
--      'O'), revokes EXECUTE, ends in exactly the shape a fresh database gets,
--      and the simulation now fails closed.
--   6. 0020 refuses, changing nothing, when ensure_rls calls another function,
--      is disabled, has other tags, when rls_auto_enable() is owned by another
--      role, or when a second event trigger calls it.
--   7. supabase/rollback/0020_rollback.sql: §1 (live) restores production's
--      body byte for byte (md5 99be20677b456ea8d3be47bdd44fb369) with the same
--      trigger and ACL, and fail-open behaviour returns; §2 (commented, read
--      from the file and run here) leaves neither trigger nor function; 0020
--      applied after either converges to the same shape again.
--
-- THE SIMULATION, AND WHY IT IS FAIR
-- The function body is never changed and has no test hook. What makes the
-- ALTER fail is real Postgres privilege checking: for the duration of a
-- savepoint, the function is owned by a fresh non-superuser role
-- (ensure_rls_probe_definer) that is not a member of the role creating the
-- table, so `alter table ... enable row level security`, run as the
-- definer, fails with "must be owner of table ...". That is exactly the
-- failure hosted Supabase produces natively, where the definer (`postgres`)
-- is not a superuser and a table in `public` is owned by a role it is not a
-- member of. Locally `postgres` is a superuser and its ALTER cannot fail, so
-- without this swap there would be nothing to observe. The same swap applied
-- to production's old body (5) lets the table through with RLS off, which
-- proves the harness really makes the ALTER fail and that the difference is
-- the error policy alone. The verify-after-ALTER branch (relrowsecurity still
-- false although the ALTER succeeded) cannot be reached by this body without
-- changing Postgres itself, so this suite does not reach it. (A mutant whose
-- check reads an unqualified `pg_class` reaches it under part 2's shadow, and
-- the CREATE is refused.)
--
-- HOW TO RUN IT
-- From the repository root (parts 6 and 7 read files with psql backticks), as
-- the role that applied the migrations, against a database with 0020 applied:
-- local PostgreSQL with the Supabase shims, or a staging project — never
-- production.
--
--   psql "$DATABASE_URL" -X -v ON_ERROR_STOP=1 -f tests/sql/ensure_rls.sql
--
-- It creates roles, tables, a schema and event triggers and drops and
-- recreates rls_auto_enable() and ensure_rls; one transaction, ending in
-- ROLLBACK, so all of it disappears. A failure is an error, so ON_ERROR_STOP
-- turns it into a non-zero exit code.
--
-- WHAT A LOCAL RUN CANNOT PROVE
-- supautils is absent locally: whether the hosted trigger is skipped for
-- superusers and reserved roles, and whether `postgres` may create it, are
-- facts about the platform (see 0020's header). On staging, part 3 also needs
-- `postgres` to create a role and hand the function to it.
-- ===========================================================================

begin;

\set migration `cat supabase/migrations/0020_ensure_rls_fail_closed.sql`
\set rollback_s2 `sed -n 's/^-- \(drop [a-z ]* if exists [a-z_.()]*;\)$/\1/p' supabase/rollback/0020_rollback.sql`

create function pg_temp.assert(ok boolean, failure text)
returns void language plpgsql as $$
begin
  if ok is not true then raise exception 'ENSURE_RLS FAIL: %', failure; end if;
end;
$$;

select pg_temp.assert(position('0020 refused' in :'migration') > 0,
  'could not read the migration; run from the repository root');
select pg_temp.assert(:'rollback_s2' = E'drop event trigger if exists ensure_rls;\n'
                                       'drop function if exists public.rls_auto_enable();',
  'could not read §2 of supabase/rollback/0020_rollback.sql (got: ' || :'rollback_s2' || ')');

select pg_temp.assert(to_regprocedure('public.rls_auto_enable()') is not null
                      and exists (select 1 from pg_event_trigger where evtname = 'ensure_rls'),
  '0020 is not applied to this database (no rls_auto_enable() or no ensure_rls)');

-- ---------------------------------------------------------------------------
-- HARNESS
-- ---------------------------------------------------------------------------

-- Runs `stmt`, which must fail with a message LIKE `expected`.
create function pg_temp.expect_error(label text, stmt text, expected text)
returns void language plpgsql as $$
begin
  execute stmt;
  raise exception 'ENSURE_RLS FAIL: % — succeeded; expected an error like "%"', label, expected;
exception when others then
  if sqlerrm like 'ENSURE_RLS FAIL:%' then
    raise;
  end if;
  if sqlerrm not like expected then
    raise exception 'ENSURE_RLS FAIL: % — failed with "%", expected "%"', label, sqlerrm, expected;
  end if;
end;
$$;

create function pg_temp.exec(stmt text) returns void language plpgsql as $$
begin
  execute stmt;
end;
$$;

-- Runs the migration text in a subtransaction and reports how it ended; an
-- apply is undone, because a refusal is what the caller wants to observe.
create function pg_temp.run_migration(script text, out state text, out message text)
language plpgsql as $$
begin
  begin
    execute script;
    state := 'applied';
    raise exception using errcode = 'PT001';
  exception when others then
    if state is distinct from 'applied' then
      get stacked diagnostics state = returned_sqlstate, message = message_text;
    end if;
  end;
end;
$$;

-- Everything about the function and the trigger except their oids, so two
-- databases that reached 0020 by different routes can be compared.
create function pg_temp.shape() returns text language sql as $$
  select concat_ws(' | ',
    (select concat_ws(', ', md5(p.prosrc), p.prosecdef, p.proconfig::text, pg_get_userbyid(p.proowner),
                      l.lanname, p.prorettype::regtype,
                      (select array_agg(a::text order by a::text) from unnest(p.proacl) a)::text,
                      obj_description(p.oid, 'pg_proc'))
       from pg_proc p join pg_language l on l.oid = p.prolang
      where p.oid = to_regprocedure('public.rls_auto_enable()')),
    (select concat_ws(', ', e.evtevent, e.evtenabled,
                      (select array_agg(t order by t) from unnest(e.evttags) t)::text,
                      pg_get_userbyid(e.evtowner), e.evtfoid::regprocedure::text)
       from pg_event_trigger e where e.evtname = 'ensure_rls'),
    (select 'event triggers: ' || count(*) from pg_event_trigger))
$$;

create function pg_temp.identity() returns text language sql as $$
  select concat_ws(', ', to_regprocedure('public.rls_auto_enable()')::oid,
                   (select oid from pg_event_trigger where evtname = 'ensure_rls'))
$$;

create function pg_temp.rls(tbl text) returns boolean language sql as $$
  select relrowsecurity from pg_class where oid = to_regclass(tbl)
$$;

-- The role the function is handed to for the simulation. Granted to the
-- current role so that a non-superuser `postgres` (staging) may ALTER ...
-- OWNER TO it; that makes the current role a member of the probe, never the
-- other way round. USAGE on public so the ALTER fails on ownership, not on
-- the schema.
create role ensure_rls_probe_definer nologin noinherit;
grant ensure_rls_probe_definer to current_user;
grant usage on schema public to ensure_rls_probe_definer;

create schema ensure_rls_probe;

select pg_temp.shape() as shape_initial, pg_temp.identity() as identity_initial \gset

-- ---------------------------------------------------------------------------
-- 1. CATALOGUE
-- ---------------------------------------------------------------------------

select pg_temp.assert(p.prosecdef, 'rls_auto_enable() is not SECURITY DEFINER'),
       pg_temp.assert(p.proconfig = array['search_path=pg_catalog'],
                      'rls_auto_enable() settings are ' || coalesce(p.proconfig::text, 'none')),
       pg_temp.assert(p.proowner = (select oid from pg_roles where rolname = current_user),
                      'rls_auto_enable() is owned by ' || pg_get_userbyid(p.proowner) || ', not ' || current_user),
       pg_temp.assert(p.prorettype = 'event_trigger'::regtype and l.lanname = 'plpgsql',
                      'rls_auto_enable() is not a plpgsql event-trigger function'),
       pg_temp.assert(p.prosrc ~ 'relrowsecurity', 'the body does not verify relrowsecurity'),
       pg_temp.assert(p.prosrc !~* 'exception\s+when' and p.prosrc !~* 'when\s+others',
                      'the body has an exception handler'),
       pg_temp.assert(p.prosrc !~ '(^|[^.[:alnum:]_])(pg_class|pg_event_trigger_ddl_commands|format|regclass|bool)\M',
                      'the body has an unqualified catalogue reference'),
       pg_temp.assert(p.prosrc !~* 'current_setting|if\s+exists',
                      'the body reads a setting or skips a missing table')
from pg_proc p join pg_language l on l.oid = p.prolang
where p.oid = 'public.rls_auto_enable()'::regprocedure;

select pg_temp.assert(count(*) = 1, count(*) || ' event triggers call rls_auto_enable(), expected 1')
from pg_event_trigger where evtfoid = 'public.rls_auto_enable()'::regprocedure;

select pg_temp.assert(e.evtname = 'ensure_rls'
                      and e.evtevent = 'ddl_command_end'
                      and e.evtenabled in ('O', 'A')
                      and e.evttags @> array['CREATE TABLE', 'CREATE TABLE AS', 'SELECT INTO']
                      and e.evttags <@ array['CREATE TABLE', 'CREATE TABLE AS', 'SELECT INTO']
                      and e.evtowner = p.proowner,
                      'ensure_rls is ' || e.evtname || ' ' || e.evtevent || ' ' || e.evtenabled::text || ' ' ||
                      e.evttags::text || ' owned by ' || pg_get_userbyid(e.evtowner))
from pg_event_trigger e join pg_proc p on p.oid = e.evtfoid
where e.evtfoid = 'public.rls_auto_enable()'::regprocedure;

select pg_temp.assert(not exists (
         select 1 from pg_proc p, aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
          where p.oid = 'public.rls_auto_enable()'::regprocedure
            and a.grantee = 0 and a.privilege_type = 'EXECUTE'),
       'PUBLIC holds EXECUTE on rls_auto_enable()');

select pg_temp.assert(not has_function_privilege(r.rolname, 'public.rls_auto_enable()', 'execute'),
                      r.rolname || ' holds EXECUTE on rls_auto_enable()')
from (values ('anon'), ('authenticated')) r(rolname)
where exists (select 1 from pg_roles where rolname = r.rolname);

grant execute on function pg_temp.expect_error(text, text, text) to public;

set local role anon;
select pg_temp.expect_error('anon calls rls_auto_enable()',
  'select public.rls_auto_enable()', 'permission denied for function rls_auto_enable');
reset role;

set local role authenticated;
select pg_temp.expect_error('authenticated calls rls_auto_enable()',
  'select public.rls_auto_enable()', 'permission denied for function rls_auto_enable');
reset role;

-- ---------------------------------------------------------------------------
-- 2. BEHAVIOUR
-- ---------------------------------------------------------------------------

create table public.ensure_rls_t_plain (id int);
create table public."ensure_rls T ""q""; x" (id int);
create table public.ensure_rls_t_as as select 1 as id;
select 1 as id into public.ensure_rls_t_into;
create table public.ensure_rls_t_parted (id int) partition by range (id);
create table public.ensure_rls_t_part1 partition of public.ensure_rls_t_parted for values from (0) to (10);
create table ensure_rls_probe.t_other (id int);
create temporary table ensure_rls_t_temp (id int);

select pg_temp.assert(pg_temp.rls(t), t || ' came out with RLS ' || coalesce(pg_temp.rls(t)::text, 'MISSING'))
from (values ('public.ensure_rls_t_plain'), ('public."ensure_rls T ""q""; x"'), ('public.ensure_rls_t_as'),
             ('public.ensure_rls_t_into'), ('public.ensure_rls_t_parted'), ('public.ensure_rls_t_part1')) v(t);

select pg_temp.assert((select relkind from pg_class where oid = 'public.ensure_rls_t_parted'::regclass) = 'p'
                      and (select relispartition from pg_class where oid = 'public.ensure_rls_t_part1'::regclass),
                      'the partitioned-table probe is not a partitioned table and partition');

select pg_temp.assert(pg_temp.rls(t) = false, t || ' outside public got RLS ' || coalesce(pg_temp.rls(t)::text, 'MISSING'))
from (values ('ensure_rls_probe.t_other'), ('pg_temp.ensure_rls_t_temp')) v(t);

-- With only pg_catalog on the function's path, the DDL author's pg_temp is
-- still searched first for relation names: an unqualified `pg_class` in the
-- body would read this empty table, find no row and refuse the CREATE.
-- DISCARD PLANS, because the body's queries were planned (and their names
-- resolved) by the CREATEs above, and a new shadowing table does not
-- invalidate a cached plan.
create temporary table pg_class (oid oid, relrowsecurity boolean);
discard plans;
create table public.ensure_rls_t_shadowed (id int);
drop table pg_temp.pg_class;
select pg_temp.assert(pg_temp.rls('public.ensure_rls_t_shadowed'),
  'with a pg_temp.pg_class shadow present the table came out without RLS');

-- ---------------------------------------------------------------------------
-- 3. FAIL CLOSED — the simulation described in the header.
-- ---------------------------------------------------------------------------

savepoint fail_closed;

create table public.ensure_rls_t_parent (id int) partition by range (id);
alter function public.rls_auto_enable() owner to ensure_rls_probe_definer;

select pg_temp.expect_error('CREATE TABLE',
  'create table public.ensure_rls_t_denied (id int)',
  'must be owner of table ensure_rls_t_denied');
select pg_temp.expect_error('CREATE TABLE AS',
  'create table public.ensure_rls_t_denied_as as select 1 as id',
  'must be owner of table ensure_rls_t_denied_as');
select pg_temp.expect_error('SELECT INTO',
  'select 1 as id into public.ensure_rls_t_denied_into',
  'must be owner of table ensure_rls_t_denied_into');
select pg_temp.expect_error('partitioned CREATE TABLE',
  'create table public.ensure_rls_t_denied_parted (id int) partition by range (id)',
  'must be owner of table ensure_rls_t_denied_parted');
select pg_temp.expect_error('CREATE TABLE ... PARTITION OF',
  'create table public.ensure_rls_t_denied_part partition of public.ensure_rls_t_parent for values from (0) to (10)',
  'must be owner of table ensure_rls_t_denied_part');
-- A migration's shape: an earlier statement in the same unit goes too.
select pg_temp.expect_error('multi-statement unit',
  'create schema ensure_rls_unit; create table public.ensure_rls_t_denied_unit (id int)',
  'must be owner of table ensure_rls_t_denied_unit');

select pg_temp.assert(to_regclass(t) is null, t || ' exists after its CREATE failed')
from (values ('public.ensure_rls_t_denied'), ('public.ensure_rls_t_denied_as'),
             ('public.ensure_rls_t_denied_into'), ('public.ensure_rls_t_denied_parted'),
             ('public.ensure_rls_t_denied_part'), ('public.ensure_rls_t_denied_unit')) v(t);
select pg_temp.assert(to_regnamespace('ensure_rls_unit') is null,
  'the multi-statement unit kept its CREATE SCHEMA after the CREATE TABLE failed');

-- Control: the failure is the RLS step, not the CREATE. Outside public the
-- trigger does nothing, so the same role still creates tables there.
create table ensure_rls_probe.t_still_ok (id int);
select pg_temp.assert(to_regclass('ensure_rls_probe.t_still_ok') is not null,
  'a table outside public could not be created during the simulation');

rollback to savepoint fail_closed;

select pg_temp.assert(pg_temp.shape() = :'shape_initial', 'the simulation left a change behind');

-- ---------------------------------------------------------------------------
-- 4. RE-APPLY
-- ---------------------------------------------------------------------------

\ir ../../supabase/migrations/0020_ensure_rls_fail_closed.sql

select pg_temp.assert(pg_temp.shape() = :'shape_initial',
  're-applying 0020 changed the shape: ' || pg_temp.shape() || ' vs ' || :'shape_initial');
select pg_temp.assert(pg_temp.identity() = :'identity_initial',
  're-applying 0020 recreated the function or the trigger');

savepoint enable_always;
alter event trigger ensure_rls enable always;
select pg_temp.shape() as shape_always \gset

\ir ../../supabase/migrations/0020_ensure_rls_fail_closed.sql

select pg_temp.assert(pg_temp.shape() = :'shape_always'
                      and (select evtenabled from pg_event_trigger where evtname = 'ensure_rls') = 'A',
  're-applying 0020 changed an ENABLE ALWAYS ensure_rls');
rollback to savepoint enable_always;

-- ---------------------------------------------------------------------------
-- 5. PRODUCTION-SHAPED DATABASE
-- ---------------------------------------------------------------------------

savepoint production_shaped;

drop event trigger ensure_rls;
drop function public.rls_auto_enable();

-- Production's function, exactly (pg_get_functiondef, read-only, 2026-11-18).
create function public.rls_auto_enable()
returns event_trigger
language plpgsql
security definer
set search_path = pg_catalog
as $function$
DECLARE
  cmd record;
BEGIN
  FOR cmd IN
    SELECT *
    FROM pg_event_trigger_ddl_commands()
    WHERE command_tag IN ('CREATE TABLE', 'CREATE TABLE AS', 'SELECT INTO')
      AND object_type IN ('table','partitioned table')
  LOOP
     IF cmd.schema_name IS NOT NULL AND cmd.schema_name IN ('public') AND cmd.schema_name NOT IN ('pg_catalog','information_schema') AND cmd.schema_name NOT LIKE 'pg_toast%' AND cmd.schema_name NOT LIKE 'pg_temp%' THEN
      BEGIN
        EXECUTE format('alter table if exists %s enable row level security', cmd.object_identity);
        RAISE LOG 'rls_auto_enable: enabled RLS on %', cmd.object_identity;
      EXCEPTION
        WHEN OTHERS THEN
          RAISE LOG 'rls_auto_enable: failed to enable RLS on %', cmd.object_identity;
      END;
     ELSE
        RAISE LOG 'rls_auto_enable: skip % (either system schema or not in enforced list: %.)', cmd.object_identity, cmd.schema_name;
     END IF;
  END LOOP;
END;
$function$;

create event trigger ensure_rls
  on ddl_command_end
  when tag in ('CREATE TABLE', 'CREATE TABLE AS', 'SELECT INTO')
  execute function public.rls_auto_enable();

-- Production's ACL: {=X, postgres=X, anon=X, authenticated=X, service_role=X}.
grant execute on function public.rls_auto_enable() to public, anon, authenticated, service_role;

select pg_temp.assert(md5(prosrc) = '99be20677b456ea8d3be47bdd44fb369',
  'the local copy differs from production''s body (md5 ' || md5(prosrc) || ')')
from pg_proc where oid = 'public.rls_auto_enable()'::regprocedure;
select pg_temp.assert(has_function_privilege(r, 'public.rls_auto_enable()', 'execute'),
  'setup: ' || r || ' cannot EXECUTE production''s copy, so the revoke would prove nothing')
from (values ('anon'), ('authenticated'), ('service_role')) v(r);

select pg_temp.identity() as identity_production \gset

-- The old body under the simulation: the ALTER fails, the handler swallows it,
-- and the table is born with RLS off.
savepoint old_body;
alter function public.rls_auto_enable() owner to ensure_rls_probe_definer;
create table public.ensure_rls_t_old_open (id int);
select pg_temp.assert(pg_temp.rls('public.ensure_rls_t_old_open') = false,
  'production''s body under the simulation: expected the table created with RLS off, got ' ||
  coalesce(pg_temp.rls('public.ensure_rls_t_old_open')::text, 'no table'));
rollback to savepoint old_body;

\ir ../../supabase/migrations/0020_ensure_rls_fail_closed.sql

select pg_temp.assert(pg_temp.identity() = :'identity_production',
  '0020 recreated production''s function or trigger instead of keeping them');
select pg_temp.assert(pg_temp.shape() = :'shape_initial',
  'production-shaped database did not converge: ' || pg_temp.shape() || ' vs ' || :'shape_initial');
select pg_temp.assert((select evtenabled from pg_event_trigger where evtname = 'ensure_rls') = 'O',
  'ensure_rls is no longer enabled O');

savepoint new_body;
alter function public.rls_auto_enable() owner to ensure_rls_probe_definer;
select pg_temp.expect_error('CREATE TABLE on the production-shaped database after 0020',
  'create table public.ensure_rls_t_prod_closed (id int)',
  'must be owner of table ensure_rls_t_prod_closed');
select pg_temp.assert(to_regclass('public.ensure_rls_t_prod_closed') is null,
  'the table exists after its CREATE failed (production-shaped)');
rollback to savepoint new_body;

create table public.ensure_rls_t_prod_ok (id int);
select pg_temp.assert(pg_temp.rls('public.ensure_rls_t_prod_ok'),
  'production-shaped after 0020: a plain CREATE TABLE came out without RLS');

rollback to savepoint production_shaped;

-- ---------------------------------------------------------------------------
-- 6. REFUSALS — each in its own savepoint; nothing may change.
-- ---------------------------------------------------------------------------

create function public.ensure_rls_probe_other() returns event_trigger
  language plpgsql as $$ begin end $$;

-- 6a. ensure_rls calls another function.
savepoint refusal;
drop event trigger ensure_rls;
create event trigger ensure_rls on ddl_command_end
  when tag in ('CREATE TABLE', 'CREATE TABLE AS', 'SELECT INTO')
  execute function public.ensure_rls_probe_other();
select pg_temp.assert(r.state = 'P0001' and r.message like
         -- regprocedure prints `public.` only when public is off the search_path.
         '0020 refused: an event trigger named ensure_rls already calls %ensure_rls_probe_other(), not public.rls_auto_enable()%',
       'ensure_rls -> another function: ' || r.state || ' ' || coalesce(r.message, ''))
from pg_temp.run_migration(:'migration') r;
select pg_temp.assert((select evtfoid from pg_event_trigger where evtname = 'ensure_rls')
                        = 'public.ensure_rls_probe_other()'::regprocedure,
       'the refused run changed the other ensure_rls');
rollback to savepoint refusal;

-- 6b. ensure_rls disabled.
savepoint refusal;
alter event trigger ensure_rls disable;
select pg_temp.assert(r.state = 'P0001' and r.message like '0020 refused: ensure_rls is disabled%',
       'disabled ensure_rls: ' || r.state || ' ' || coalesce(r.message, ''))
from pg_temp.run_migration(:'migration') r;
select pg_temp.assert((select evtenabled from pg_event_trigger where evtname = 'ensure_rls') = 'D',
       'the refused run re-enabled ensure_rls');
rollback to savepoint refusal;

-- 6c. ensure_rls with other tags.
savepoint refusal;
drop event trigger ensure_rls;
create event trigger ensure_rls on ddl_command_end when tag in ('CREATE TABLE')
  execute function public.rls_auto_enable();
select pg_temp.assert(r.state = 'P0001' and r.message like '0020 refused: ensure_rls fires on ddl_command_end for tags {"CREATE TABLE"}%',
       'ensure_rls with other tags: ' || r.state || ' ' || coalesce(r.message, ''))
from pg_temp.run_migration(:'migration') r;
rollback to savepoint refusal;

-- 6d. rls_auto_enable() owned by another role.
savepoint refusal;
alter function public.rls_auto_enable() owner to ensure_rls_probe_definer;
select pg_temp.assert(r.state = 'P0001' and r.message like
         '0020 refused: public.rls_auto_enable() is owned by ensure_rls_probe_definer%',
       'function owned by another role: ' || r.state || ' ' || coalesce(r.message, ''))
from pg_temp.run_migration(:'migration') r;
rollback to savepoint refusal;

-- 6e. a second event trigger calling rls_auto_enable().
savepoint refusal;
create event trigger ensure_rls_probe_second on ddl_command_end
  when tag in ('CREATE TABLE') execute function public.rls_auto_enable();
select pg_temp.assert(r.state = 'P0001' and r.message like
         '0020 refused: another event trigger also calls public.rls_auto_enable(): ensure_rls_probe_second%',
       'second trigger: ' || r.state || ' ' || coalesce(r.message, ''))
from pg_temp.run_migration(:'migration') r;
rollback to savepoint refusal;

-- Control: on this database as it stands, the same harness applies 0020.
select pg_temp.assert(r.state = 'applied', 'control: 0020 did not apply cleanly here: ' ||
                      coalesce(r.state, '') || ' ' || coalesce(r.message, ''))
from pg_temp.run_migration(:'migration') r;

select pg_temp.assert(pg_temp.shape() = :'shape_initial'
                      and pg_temp.identity() = :'identity_initial',
  'a refusal left a change behind');

-- ---------------------------------------------------------------------------
-- 7. ROLLBACK FILE
-- ---------------------------------------------------------------------------

savepoint rollback_file;

-- §1, as the file runs unedited: production's body, same trigger, same ACL.
\ir ../../supabase/rollback/0020_rollback.sql

select pg_temp.assert(md5(p.prosrc) = '99be20677b456ea8d3be47bdd44fb369',
         'rollback §1 body md5 is ' || md5(p.prosrc) || ', not production''s'),
       pg_temp.assert(p.prosecdef and p.proconfig = array['search_path=pg_catalog'],
         'rollback §1 changed SECURITY DEFINER or the settings'),
       pg_temp.assert(obj_description(p.oid, 'pg_proc') is null, 'rollback §1 left 0020''s comment')
from pg_proc p where p.oid = 'public.rls_auto_enable()'::regprocedure;
select pg_temp.assert(pg_temp.identity() = :'identity_initial',
  'rollback §1 recreated the function or touched the trigger');
select pg_temp.assert(split_part(pg_temp.shape(), ' | ', 2) = split_part(:'shape_initial', ' | ', 2)
                      and split_part(pg_temp.shape(), ' | ', 3) = split_part(:'shape_initial', ' | ', 3),
  'rollback §1 changed the trigger: ' || pg_temp.shape());
select pg_temp.assert(not has_function_privilege(r, 'public.rls_auto_enable()', 'execute'),
  'rollback §1 gave ' || r || ' EXECUTE')
from (values ('anon'), ('authenticated')) v(r);

-- Fail-open is back: that is the documented prior state.
savepoint rolled_back_open;
alter function public.rls_auto_enable() owner to ensure_rls_probe_definer;
create table public.ensure_rls_t_rolled_back (id int);
select pg_temp.assert(pg_temp.rls('public.ensure_rls_t_rolled_back') = false,
  'after rollback §1 the simulation did not fail open');
rollback to savepoint rolled_back_open;

-- 0020 after rollback §1: back to the same shape.
\ir ../../supabase/migrations/0020_ensure_rls_fail_closed.sql
select pg_temp.assert(pg_temp.shape() = :'shape_initial'
                      and pg_temp.identity() = :'identity_initial',
  '0020 after rollback §1 did not return to the initial state: ' || pg_temp.shape());

-- §2, read from the file (it is commented out there): staging's prior state.
select pg_temp.exec(:'rollback_s2');
select pg_temp.assert(to_regprocedure('public.rls_auto_enable()') is null
                      and not exists (select 1 from pg_event_trigger where evtname = 'ensure_rls'),
  'rollback §2 left the function or the trigger');

-- 0020 from nothing (the staging path): the same shape, new oids.
\ir ../../supabase/migrations/0020_ensure_rls_fail_closed.sql
select pg_temp.assert(pg_temp.shape() = :'shape_initial',
  '0020 from nothing did not converge: ' || pg_temp.shape() || ' vs ' || :'shape_initial');

rollback to savepoint rollback_file;

\echo 'ensure_rls tests passed: rls_auto_enable() is SECURITY DEFINER, pinned, revoked and'
\echo 'fail-closed; ensure_rls is the one trigger calling it; public tables of every kind get RLS,'
\echo 'others do not; a failing ALTER aborts the CREATE and leaves no table; 0020 is idempotent,'
\echo 'keeps production''s trigger, refuses conflicts, and the rollback restores both prior states.'
\echo 'Nothing was left behind; the transaction rolls back.'

rollback;
