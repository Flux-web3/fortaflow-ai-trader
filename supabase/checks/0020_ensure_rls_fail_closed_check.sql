-- ---------------------------------------------------------------------------
-- Read-only check for migration 0020: the `ensure_rls` event trigger and its
-- function, public.rls_auto_enable(), fail closed.
--
-- SAFE TO RUN ON STAGING OR PRODUCTION. Every statement is a SELECT, inside a
-- transaction opened READ ONLY, which Postgres itself enforces: an accidental
-- write in here would be refused rather than performed. It ends in ROLLBACK.
--
-- Not in supabase/migrations/ for the reason rollback/ is not: `supabase db
-- push` applies every .sql in that directory. Run it by hand —
--
--   psql "$DATABASE_URL" -X -f supabase/checks/0020_ensure_rls_fail_closed_check.sql
--
-- — or paste it into the SQL Editor (which shows only the last result; run the
-- queries one at a time there). Run it BEFORE 0020 to see what it will find,
-- and AFTER to confirm every row of query 1 reads `ok`.
--
-- WHAT EACH RESULT MEANS
--   1. One row per fact 0020 establishes, with what the project has now.
--      Before 0020, on production: body `production log-and-continue`,
--      ensure_rls present and enabled `O`, owner postgres — 0020 keeps that
--      trigger, so every trigger row should already read `ok` there; if one
--      does not, 0020 will refuse (see its §0). EXECUTE rows for PUBLIC, anon
--      and authenticated read `true` until 0018 or 0020 revokes them. On
--      staging before 0020: function and trigger `absent`.
--   2. What decides who the trigger fires for on hosted Supabase: whether the
--      running role is a superuser, and supautils' privileged and reserved
--      roles. A trigger owned by a non-superuser is skipped when a superuser
--      or a reserved role runs the DDL (0020's header). NULL means the setting
--      is not visible to this role (or supautils is absent, as on local
--      PostgreSQL).
--   3. Every event trigger in the database (production also has the
--      platform's own, owned by supabase_admin; 0020 leaves them alone).
--   4. The raw function row: body md5, owner, settings and ACL. The grantor
--      after each `/` in the ACL matters, as in 0018's check.
--   5. Tables in `public` without RLS: the trigger only acts at creation, so
--      anything listed here predates it or was created in a way it does not
--      cover (by a superuser or reserved role, or moved in with SET SCHEMA).
-- ---------------------------------------------------------------------------

begin transaction read only;

-- 1. Fact by fact.
with
fn as (select to_regprocedure('public.rls_auto_enable()') as oid),
p as (
  select pr.*, l.lanname
    from pg_proc pr join pg_language l on l.oid = pr.prolang, fn
   where pr.oid = fn.oid
),
et as (select e.* from pg_event_trigger e where e.evtname = 'ensure_rls'),
facts(fact, actual, expected) as (
  select 'function public.rls_auto_enable()',
         case when (select oid from fn) is null then 'absent' else 'present' end, 'present'
  union all
  select 'function body',
         coalesce((select case md5(p.prosrc)
                            when 'd6b07cc13b5928474108e2104dd39788' then '0020 fail-closed'
                            when '99be20677b456ea8d3be47bdd44fb369' then 'production log-and-continue'
                            else 'other (md5 ' || md5(p.prosrc) || ')' end from p), 'absent'),
         '0020 fail-closed'
  union all
  select 'function security, settings, language',
         coalesce((select case when p.prosecdef then 'DEFINER ' else 'INVOKER ' end ||
                          coalesce(p.proconfig::text, '(none)') || ' ' || p.lanname from p), 'absent'),
         'DEFINER {search_path=pg_catalog} plpgsql'
  union all
  select 'function owner', coalesce((select pg_get_userbyid(p.proowner) from p), 'absent'), 'postgres'
  union all
  select 'event triggers calling rls_auto_enable()',
         (select count(*)::text from pg_event_trigger e, fn where e.evtfoid = fn.oid), '1'
  union all
  select 'ensure_rls calls', coalesce((select evtfoid::regprocedure::text from et), 'absent'),
         coalesce((select oid::regprocedure::text from fn), 'rls_auto_enable()')
  union all
  select 'ensure_rls event', coalesce((select evtevent::text from et), 'absent'), 'ddl_command_end'
  union all
  select 'ensure_rls tags',
         coalesce((select coalesce((select array_agg(t order by t) from unnest(evttags) t)::text, '(every tag)')
                     from et), 'absent'),
         '{"CREATE TABLE","CREATE TABLE AS","SELECT INTO"}'
  union all
  select 'ensure_rls enabled (evtenabled O or A)',
         coalesce((select case when evtenabled in ('O', 'A') then 'yes'
                               else 'no (' || evtenabled::text || ')' end from et), 'absent'),
         'yes'
  union all
  select 'ensure_rls owner = function owner',
         coalesce((select pg_get_userbyid(et.evtowner) from et), 'absent'),
         coalesce((select pg_get_userbyid(p.proowner) from p), 'postgres')
  union all
  select r.rolname || ' EXECUTE on rls_auto_enable()',
         case
           when (select oid from fn) is null then 'absent'
           when r.rolname = 'PUBLIC' then
             exists (select 1 from p, aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
                      where a.grantee = 0 and a.privilege_type = 'EXECUTE')::text
           when not exists (select 1 from pg_roles where rolname = r.rolname) then 'role missing'
           else has_function_privilege(r.rolname, (select oid from fn), 'execute')::text
         end,
         (r.rolname = 'service_role')::text
    from (values ('PUBLIC'), ('anon'), ('authenticated'), ('service_role')) r(rolname)
)
select fact, actual, expected,
       case when actual = expected then 'ok'
            when actual = 'absent' then 'ABSENT'
            when actual like '%missing%' then 'MISSING'
            else 'DIFFERS' end as ok
  from facts;

-- 2. Who the trigger fires for on hosted Supabase.
select current_user                                                   as running_as,
       (select rolsuper from pg_roles where rolname = current_user)  as running_as_superuser,
       current_setting('supautils.privileged_role', true)            as supautils_privileged_role,
       current_setting('supautils.reserved_roles', true)             as supautils_reserved_roles;

-- 3. Every event trigger.
select
  e.evtname                             as name,
  e.evtevent                            as event,
  e.evttags                             as tags,
  e.evtenabled                          as enabled,
  e.evtfoid::regprocedure               as function,
  pg_get_userbyid(e.evtowner)           as owner
from pg_event_trigger e
order by 1;

-- 4. The raw function row.
select
  p.oid::regprocedure                   as function,
  pg_get_userbyid(p.proowner)           as owner,
  case when p.prosecdef then 'SECURITY DEFINER' else 'SECURITY INVOKER' end as security,
  p.proconfig                           as settings,
  md5(p.prosrc)                         as body_md5,
  p.proacl                              as acl
from pg_proc p
where p.oid = to_regprocedure('public.rls_auto_enable()');

-- 5. Tables in public without RLS.
select c.oid::regclass as "table_without_rls", pg_get_userbyid(c.relowner) as owner
from pg_class c
where c.relnamespace = 'public'::regnamespace
  and c.relkind in ('r', 'p')
  and not c.relrowsecurity
order by 1::text;

rollback;
