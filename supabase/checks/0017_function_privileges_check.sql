-- ---------------------------------------------------------------------------
-- Read-only check for migration 0017: who can EXECUTE the four RPC functions.
--
-- SAFE TO RUN ON STAGING OR PRODUCTION. Every statement is a SELECT, inside a
-- transaction opened READ ONLY, which Postgres itself enforces: an accidental
-- write in here would be refused rather than performed. It ends in ROLLBACK.
--
-- Not in supabase/migrations/ for the reason rollback/ is not: `supabase db
-- push` applies every .sql in that directory. Run it by hand —
--
--   psql "$DATABASE_URL" -X -f supabase/checks/0017_function_privileges_check.sql
--
-- — or paste it into the SQL Editor. Run it BEFORE 0017 to learn whether the
-- project really carried the platform-default grants 0017 removes (the finding
-- was reproduced locally, never observed on the hosted project), and AFTER to
-- confirm every row of query 1 reads `ok`.
--
-- WHAT EACH RESULT MEANS
--   1. The role x function matrix. `expected` is the state 0017 establishes;
--      `ok` is false wherever the project differs. Before 0017, `anon` and
--      `authenticated` reading true on the three backend functions — and on
--      save_strategy_version for `anon` — is the finding confirmed.
--   2. The raw facts behind it: owner, SECURITY DEFINER/INVOKER, the pinned
--      search_path, and proacl verbatim. The grantor after each `/` matters: if
--      a grant to anon or authenticated was made by a role other than the one
--      that runs migrations, 0017's revoke cannot remove it and 0017 will fail
--      its own closing check rather than commit. This column is how to see that
--      coming.
--   3. Default privileges on schema `public` — the platform setting that caused
--      this. An `f` row granting X to anon/authenticated means every future
--      function is born callable by them; see 0017's header for the proposal
--      and its trade-offs.
--   4. Every other function in `public` that anon can execute, for context.
--      Trigger functions show up here and are harmless: Postgres refuses to call
--      a `returns trigger` function directly.
-- ---------------------------------------------------------------------------

begin transaction read only;

-- 1. The matrix.
with fns(fn) as (values
  ('public.provider_claim_sync_jobs(integer, timestamptz, integer, integer, uuid)'),
  ('public.provider_count_runnable_sync_jobs(timestamptz, integer, uuid)'),
  ('public.claim_connector_pairing(text, timestamptz, uuid, text, text, text, text)'),
  ('public.save_strategy_version(uuid, jsonb, text)')
),
expected(rolname, fn, expected) as (values
  ('anon',          'public.provider_claim_sync_jobs(integer, timestamptz, integer, integer, uuid)',  false),
  ('anon',          'public.provider_count_runnable_sync_jobs(timestamptz, integer, uuid)',           false),
  ('anon',          'public.claim_connector_pairing(text, timestamptz, uuid, text, text, text, text)', false),
  ('anon',          'public.save_strategy_version(uuid, jsonb, text)',                                 false),
  ('authenticated', 'public.provider_claim_sync_jobs(integer, timestamptz, integer, integer, uuid)',  false),
  ('authenticated', 'public.provider_count_runnable_sync_jobs(timestamptz, integer, uuid)',           false),
  ('authenticated', 'public.claim_connector_pairing(text, timestamptz, uuid, text, text, text, text)', false),
  ('authenticated', 'public.save_strategy_version(uuid, jsonb, text)',                                 true),
  ('service_role',  'public.provider_claim_sync_jobs(integer, timestamptz, integer, integer, uuid)',  true),
  ('service_role',  'public.provider_count_runnable_sync_jobs(timestamptz, integer, uuid)',           true),
  ('service_role',  'public.claim_connector_pairing(text, timestamptz, uuid, text, text, text, text)', true),
  ('service_role',  'public.save_strategy_version(uuid, jsonb, text)',                                 false)
)
select
  e.rolname                                                       as role,
  e.fn                                                            as function,
  case
    when to_regprocedure(e.fn) is null then null
    when r.rolname is null             then null
    else has_function_privilege(e.rolname, to_regprocedure(e.fn), 'execute')
  end                                                             as can_execute,
  e.expected,
  case
    when to_regprocedure(e.fn) is null then 'function missing'
    when r.rolname is null             then 'role missing'
    when has_function_privilege(e.rolname, to_regprocedure(e.fn), 'execute') = e.expected
                                       then 'ok'
    else 'DIFFERS'
  end                                                             as ok
from expected e
left join pg_roles r on r.rolname = e.rolname
union all
-- PUBLIC, from the ACL itself: a null proacl is the built-in default, which
-- grants EXECUTE to PUBLIC, so it is expanded rather than read as "no grants".
select
  'PUBLIC',
  f.fn,
  exists (
    select 1
      from pg_proc p,
           aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
     where p.oid = to_regprocedure(f.fn)
       and a.grantee = 0 and a.privilege_type = 'EXECUTE'
  ),
  false,
  case
    when to_regprocedure(f.fn) is null then 'function missing'
    when exists (
      select 1
        from pg_proc p,
             aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
       where p.oid = to_regprocedure(f.fn)
         and a.grantee = 0 and a.privilege_type = 'EXECUTE'
    ) then 'DIFFERS'
    else 'ok'
  end
from fns f
order by 2, 1;

-- 2. The raw catalogue rows.
select
  p.oid::regprocedure                   as function,
  pg_get_userbyid(p.proowner)           as owner,
  case when p.prosecdef then 'SECURITY DEFINER' else 'SECURITY INVOKER' end as security,
  p.proconfig                           as settings,
  p.proacl                              as acl
from pg_proc p
where p.pronamespace = 'public'::regnamespace
  and p.proname in (
    'provider_claim_sync_jobs',
    'provider_count_runnable_sync_jobs',
    'claim_connector_pairing',
    'save_strategy_version'
  )
order by 1::text;

-- 3. Default privileges for functions created in `public` (or in every schema).
select
  pg_get_userbyid(d.defaclrole)                       as for_objects_created_by,
  coalesce(d.defaclnamespace::regnamespace::text, '(all schemas)') as in_schema,
  d.defaclacl                                         as default_acl
from pg_default_acl d
where d.defaclobjtype = 'f'
  and (d.defaclnamespace = 0 or d.defaclnamespace = 'public'::regnamespace)
order by 1, 2;

-- 4. Context: everything else in `public` that anon can execute.
select
  p.oid::regprocedure              as function,
  p.prorettype::regtype            as returns,
  p.prosecdef                      as security_definer,
  (select has_function_privilege(au.oid, p.oid, 'execute')
     from pg_roles au where au.rolname = 'authenticated') as authenticated_too
from pg_proc p
join pg_roles an on an.rolname = 'anon'
where p.pronamespace = 'public'::regnamespace
  and has_function_privilege(an.oid, p.oid, 'execute')
order by p.prosecdef desc, 1::text;

rollback;
