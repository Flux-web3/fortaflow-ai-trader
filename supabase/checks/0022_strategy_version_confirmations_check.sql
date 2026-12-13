-- Read-only verification of migration 0022. Reads the catalogue only; safe anywhere.
--   psql "$DATABASE_URL" -X -At -f supabase/checks/0022_strategy_version_confirmations_check.sql
-- Every row should read "ok". Behaviour is proven by tests/sql/version_confirmation.sql.
with checks(check_name, ok) as (
  select 'strategy_version_confirmations exists with RLS enabled',
         coalesce((select relrowsecurity from pg_class
                   where oid = to_regclass('public.strategy_version_confirmations')), false)
  union all
  select 'anon has no privilege on confirmations; authenticated has SELECT only (10 cells)',
         to_regclass('public.strategy_version_confirmations') is not null and coalesce(bool_and(
           has_table_privilege(r, to_regclass('public.strategy_version_confirmations'), p)
             = (r = 'authenticated' and p = 'SELECT')), false)
  from unnest(array['anon', 'authenticated']) r, unnest(array['SELECT','INSERT','UPDATE','DELETE','TRUNCATE']) p
  union all
  select 'a SELECT-only own-rows policy exists for authenticated',
         exists (select 1 from pg_policies where schemaname = 'public' and tablename = 'strategy_version_confirmations'
                 and cmd = 'SELECT' and roles = '{authenticated}')
         and not exists (select 1 from pg_policies where schemaname = 'public'
                         and tablename = 'strategy_version_confirmations' and cmd <> 'SELECT')
  union all
  select 'the 4 triggers exist, are enabled, and fire on the right events',
         count(*) = 4
  from (values
    ('confirmation_immutable',         'public.strategy_version_confirmations', 'public.confirmation_immutable()',           19),
    ('confirmation_cascade_only',      'public.strategy_version_confirmations', 'public.confirmation_cascade_only_delete()', 11),
    ('confirmation_no_truncate',       'public.strategy_version_confirmations', 'public.confirmation_no_truncate()',         34),
    ('backtests_require_confirmation', 'public.backtests',                      'public.backtests_require_confirmation()',   7)
  ) e(tgname, tbl, fn, tgtype)
  join pg_trigger t on t.tgname = e.tgname and t.tgrelid = to_regclass(e.tbl) and not t.tgisinternal
  where t.tgfoid = to_regprocedure(e.fn) and t.tgtype = e.tgtype and t.tgenabled = 'O'
  union all
  select 'the 5 functions exist with an empty search_path',
         count(*) = 5
  from unnest(array['public.confirmation_immutable()', 'public.confirmation_cascade_only_delete()',
                    'public.confirmation_no_truncate()', 'public.backtests_require_confirmation()',
                    'public.confirm_strategy_version(uuid,jsonb,jsonb)']) f
  join pg_proc p on p.oid = to_regprocedure(f)
  where p.proconfig @> array['search_path=""']
  union all
  select 'only confirm_strategy_version is executable, and only by authenticated (not anon, not PUBLIC)',
         count(*) = 5 and bool_and(
           not has_function_privilege('anon', p.oid, 'EXECUTE')
           and not exists (select 1 from aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
                           where a.grantee = 0 and a.privilege_type = 'EXECUTE')
           and has_function_privilege('authenticated', p.oid, 'EXECUTE') = (f = 'public.confirm_strategy_version(uuid,jsonb,jsonb)'))
  from unnest(array['public.confirmation_immutable()', 'public.confirmation_cascade_only_delete()',
                    'public.confirmation_no_truncate()', 'public.backtests_require_confirmation()',
                    'public.confirm_strategy_version(uuid,jsonb,jsonb)']) f
  join pg_proc p on p.oid = to_regprocedure(f)
  union all
  select 'confirm_strategy_version and the cascade check are SECURITY DEFINER; the others are not',
         coalesce((select bool_and(prosecdef = (oid in (to_regprocedure('public.confirm_strategy_version(uuid,jsonb,jsonb)'),
                                                         to_regprocedure('public.confirmation_cascade_only_delete()'))))
                   from pg_proc where oid in (to_regprocedure('public.confirm_strategy_version(uuid,jsonb,jsonb)'),
                                              to_regprocedure('public.confirmation_cascade_only_delete()'),
                                              to_regprocedure('public.confirmation_immutable()'),
                                              to_regprocedure('public.backtests_require_confirmation()'))), false)
  union all
  select 'strategy_versions.authoring exists (jsonb) with its 64 KB shape check',
         exists (select 1 from pg_attribute where attrelid = 'public.strategy_versions'::regclass
                 and attname = 'authoring' and atttypid = 'jsonb'::regtype and not attisdropped)
         and exists (select 1 from pg_constraint where conname = 'strategy_versions_authoring_shape')
  union all
  select 'one confirmation per version, bound to its owner (unique + composite FK with cascade)',
         exists (select 1 from pg_constraint where conname = 'strategy_version_confirmations_one_per_version')
         and exists (select 1 from pg_constraint where conname = 'strategy_version_confirmations_version_owner_fkey'
                     and confdeltype = 'c')
)
select case when ok then 'ok' else 'NOT OK' end, check_name from checks;
