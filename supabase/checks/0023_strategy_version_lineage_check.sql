-- Read-only verification of migration 0023. Reads the catalogue and the version rows only;
-- safe anywhere.
--   psql "$DATABASE_URL" -X -At -f supabase/checks/0023_strategy_version_lineage_check.sql
-- Every row should read "ok". Behaviour is proven by tests/sql/version_lineage.sql and
-- tests/sql/version_lineage_concurrency.sh.
with checks(check_name, ok) as (
  select 'strategy_versions has parent_version_id, lineage, request_id and a generated definition_md5',
         count(*) = 4
  from pg_attribute a
  where a.attrelid = 'public.strategy_versions'::regclass and not a.attisdropped
    and (a.attname in ('parent_version_id', 'lineage', 'request_id')
         or (a.attname = 'definition_md5' and a.attgenerated = 's'))
  union all
  select 'the 4 lineage constraints exist (same-strategy parent FK, lineage shape, per-user request key, (id, strategy_id))',
         count(*) = 4
  from pg_constraint
  where conrelid = 'public.strategy_versions'::regclass
    and conname in ('strategy_versions_parent_same_strategy_fkey', 'strategy_versions_lineage_shape',
                    'strategy_versions_user_request_key', 'strategy_versions_id_strategy_id_key')
  union all
  select 'both write guards exist, are enabled and fire BEFORE INSERT (versions) / INSERT OR UPDATE (strategies)',
         count(*) = 2
  from (values ('strategy_versions_write_guard', 'public.strategy_versions', 7),
               ('strategies_version_write_guard', 'public.strategies', 23)) e(tgname, tbl, tgtype)
  join pg_trigger t on t.tgname = e.tgname and t.tgrelid = to_regclass(e.tbl) and not t.tgisinternal
  where t.tgfoid = to_regprocedure('public.version_write_guard()') and t.tgtype = e.tgtype and t.tgenabled = 'O'
  union all
  select 'create_strategy and the 0023 save are SECURITY INVOKER with an empty search_path',
         count(*) = 2
  from pg_proc p
  where p.oid in (to_regprocedure('public.create_strategy(jsonb,text,jsonb,uuid)'),
                  to_regprocedure('public.save_strategy_version(uuid,jsonb,text,uuid,uuid,jsonb)'))
    and not p.prosecdef and p.proconfig @> array['search_path=""']
  union all
  select 'authenticated can execute both save RPCs; anon cannot; nobody API-side can call the guard',
         to_regprocedure('public.create_strategy(jsonb,text,jsonb,uuid)') is not null
         and has_function_privilege('authenticated', to_regprocedure('public.create_strategy(jsonb,text,jsonb,uuid)'), 'EXECUTE')
         and has_function_privilege('authenticated', to_regprocedure('public.save_strategy_version(uuid,jsonb,text,uuid,uuid,jsonb)'), 'EXECUTE')
         and not has_function_privilege('anon', to_regprocedure('public.create_strategy(jsonb,text,jsonb,uuid)'), 'EXECUTE')
         and not has_function_privilege('anon', to_regprocedure('public.save_strategy_version(uuid,jsonb,text,uuid,uuid,jsonb)'), 'EXECUTE')
         and not has_function_privilege('authenticated', to_regprocedure('public.version_write_guard()'), 'EXECUTE')
  union all
  select 'the 0009 save signature refuses (cannot name the edited-from version)',
         coalesce((select prosrc like '%0A000%' from pg_proc
                   where oid = to_regprocedure('public.save_strategy_version(uuid,jsonb,text)')), false)
         and to_regprocedure('public.create_strategy(jsonb,text,jsonb,uuid)') is not null
  union all
  select 'every version row: definition_md5 = md5(definition)',
         to_regprocedure('public.create_strategy(jsonb,text,jsonb,uuid)') is not null
         and not exists (select 1 from public.strategy_versions
                         where (to_jsonb(strategy_versions) ->> 'definition_md5') is distinct from md5(definition::text))
  union all
  select 'every confirmation binds the hash of its version''s definition',
         to_regprocedure('public.create_strategy(jsonb,text,jsonb,uuid)') is not null
         and not exists (select 1 from public.strategy_version_confirmations c
                         join public.strategy_versions v on v.id = c.strategy_version_id
                         where c.definition_md5 is distinct from md5(v.definition::text))
)
select case when ok then 'ok' else 'NOT OK' end || '|' || check_name from checks;
