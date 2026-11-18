-- ---------------------------------------------------------------------------
-- Read-only check for migration 0018: broker_credentials privileges (A),
-- touch_updated_at()'s search_path (B), EXECUTE on handle_new_user() (C) and,
-- where it exists, on rls_auto_enable() (D).
--
-- SAFE TO RUN ON STAGING OR PRODUCTION. Every statement is a SELECT, inside a
-- transaction opened READ ONLY, which Postgres itself enforces: an accidental
-- write in here would be refused rather than performed. It ends in ROLLBACK.
--
-- Not in supabase/migrations/ for the reason rollback/ is not: `supabase db
-- push` applies every .sql in that directory. Run it by hand —
--
--   psql "$DATABASE_URL" -X -f supabase/checks/0018_advisor_hardening_check.sql
--
-- — or paste it into the SQL Editor (which shows only the last result; run the
-- queries one at a time there). Run it BEFORE 0018 to see what will change,
-- and AFTER to confirm every row of query 1 reads `ok` or `n/a`.
--
-- WHAT EACH RESULT MEANS
--   1. One row per fact 0018 establishes: what the project has, what 0018
--      makes it, and `ok`. Before 0018, expect on both projects: every
--      anon/authenticated row on broker_credentials true, touch_updated_at()
--      with no settings, and PUBLIC/anon/authenticated EXECUTE on
--      handle_new_user() true. On production also PUBLIC/anon/authenticated
--      EXECUTE on rls_auto_enable() true; on staging those D rows read
--      `absent` / `n/a`, because staging has no such function and 0018 does not
--      create one.
--   2. The raw catalogue rows behind query 1. The grantor after each `/` in an
--      ACL matters: a grant made by a role other than the one running 0018
--      survives its REVOKE, and 0018 then fails its own closing check rather
--      than commit. This is how to see that coming.
--   3. Context for the separate ensure_rls decision (not changed by 0018):
--      every event trigger in the database, and tables in `public` with RLS
--      off. See docs/security/ensure-rls-event-trigger-options.md.
-- ---------------------------------------------------------------------------

begin transaction read only;

-- 1. Fact by fact.
with
fn as (
  select f.name, to_regprocedure(f.sig) as oid
    from (values ('handle_new_user',  'public.handle_new_user()'),
                 ('touch_updated_at', 'public.touch_updated_at()'),
                 ('rls_auto_enable',  'public.rls_auto_enable()')) f(name, sig)
),
facts(item, fact, actual, expected) as (
  -- A. broker_credentials, privilege by privilege.
  select 'A', r.rolname || ' ' || p.priv || ' on broker_credentials',
         case when not exists (select 1 from pg_roles where rolname = r.rolname) then 'role missing'
              else has_table_privilege(r.rolname, 'public.broker_credentials', p.priv)::text end,
         (r.rolname = 'service_role')::text
    from (values ('anon'), ('authenticated'), ('service_role')) r(rolname),
         (values ('SELECT'), ('INSERT'), ('UPDATE'), ('DELETE'),
                 ('TRUNCATE'), ('REFERENCES'), ('TRIGGER')) p(priv)
   where not (r.rolname = 'service_role' and p.priv in ('TRUNCATE', 'REFERENCES', 'TRIGGER'))
  union all
  select 'A', r.rolname || ' any column privilege on broker_credentials',
         has_any_column_privilege(r.rolname, 'public.broker_credentials',
                                  'SELECT, INSERT, UPDATE, REFERENCES')::text,
         'false'
    from (values ('anon'), ('authenticated')) r(rolname)
   where exists (select 1 from pg_roles where rolname = r.rolname)
  union all
  select 'A', 'broker_credentials RLS enabled',
         (select relrowsecurity::text from pg_class where oid = 'public.broker_credentials'::regclass),
         'true'
  union all
  select 'A', 'broker_credentials policies (count)',
         (select count(*)::text from pg_policy where polrelid = 'public.broker_credentials'::regclass),
         '0'
  union all
  -- B and C. Security and settings.
  select case fn.name when 'touch_updated_at' then 'B' else 'C' end,
         fn.name || '() security, settings',
         coalesce((select case when p.prosecdef then 'DEFINER ' else 'INVOKER ' end ||
                          coalesce(p.proconfig::text, '(none)')
                     from pg_proc p where p.oid = fn.oid), 'missing'),
         case fn.name when 'handle_new_user' then 'DEFINER {search_path=public}'
                      else 'INVOKER {"search_path=\"\""}' end
    from fn
   where fn.name in ('handle_new_user', 'touch_updated_at')
  union all
  -- C and D. EXECUTE; D only means anything where the function exists.
  select case fn.name when 'handle_new_user' then 'C' else 'D' end,
         r.rolname || ' EXECUTE on ' || fn.name || '()',
         case
           when fn.oid is null then 'absent'
           when r.rolname = 'PUBLIC' then
             exists (select 1 from pg_proc p,
                            aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
                      where p.oid = fn.oid and a.grantee = 0
                        and a.privilege_type = 'EXECUTE')::text
           when not exists (select 1 from pg_roles where rolname = r.rolname) then 'role missing'
           else has_function_privilege(r.rolname, fn.oid, 'execute')::text
         end,
         (r.rolname = 'service_role')::text
    from fn,
         (values ('PUBLIC'), ('anon'), ('authenticated'), ('service_role')) r(rolname)
   where fn.name in ('handle_new_user', 'rls_auto_enable')
)
select item, fact, actual, expected,
       case when actual = expected then 'ok'
            when actual = 'absent' then 'n/a'
            when actual like '%missing%' then 'MISSING'
            else 'DIFFERS' end as ok
  from facts
 order by item, fact;

-- 2. The raw catalogue rows.
select
  p.oid::regprocedure                   as function,
  pg_get_userbyid(p.proowner)           as owner,
  case when p.prosecdef then 'SECURITY DEFINER' else 'SECURITY INVOKER' end as security,
  p.proconfig                           as settings,
  md5(p.prosrc)                         as body_md5,
  p.proacl                              as acl
from pg_proc p
where p.pronamespace = 'public'::regnamespace
  and p.proname in ('rls_auto_enable', 'handle_new_user', 'touch_updated_at')
order by 1::text;

select
  c.oid::regclass                       as "table",
  pg_get_userbyid(c.relowner)           as owner,
  c.relrowsecurity                      as rls,
  c.relforcerowsecurity                 as rls_forced,
  c.relacl                              as acl
from pg_class c
where c.oid = 'public.broker_credentials'::regclass;

-- 3. Context for the ensure_rls decision. Not changed by 0018.
select
  e.evtname                             as name,
  e.evtevent                            as event,
  e.evttags                             as tags,
  e.evtenabled                          as enabled,
  e.evtfoid::regprocedure               as function,
  pg_get_userbyid(e.evtowner)           as owner
from pg_event_trigger e
order by 1;

select c.oid::regclass as "table_without_rls", pg_get_userbyid(c.relowner) as owner
from pg_class c
where c.relnamespace = 'public'::regnamespace
  and c.relkind in ('r', 'p')
  and not c.relrowsecurity
order by 1::text;

rollback;
