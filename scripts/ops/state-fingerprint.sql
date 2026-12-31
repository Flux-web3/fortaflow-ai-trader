-- One line per thing a restore must bring back. Run on two databases and compare the text.
\pset format unaligned
\pset tuples_only on
set timezone = 'UTC';
set search_path = '';

-- Rows: a count and an order-independent content hash for every customer-data table.
select format(
  'select ''rows %1$s.%2$s '' || count(*) || '' '' || coalesce(md5(string_agg(h, '''' order by h)), ''-'')
     from (select md5(t::text) h from %1$I.%2$I t) x;', n.nspname, c.relname)
from pg_catalog.pg_class c join pg_catalog.pg_namespace n on n.oid = c.relnamespace
where c.relkind = 'r'
  and (n.nspname = 'public'
       or (n.nspname = 'auth' and c.relname in ('users', 'identities'))
       or (n.nspname = 'storage' and c.relname in ('buckets', 'objects'))
       or (n.nspname = 'supabase_migrations' and c.relname = 'schema_migrations'))
order by 1
\gexec

-- Protection: RLS switches, policies, triggers, constraints, functions and grants.
select 'rls ' || c.oid::regclass || ' ' || c.relrowsecurity || ' ' || c.relforcerowsecurity
from pg_catalog.pg_class c where c.relkind = 'r' and c.relnamespace = 'public'::regnamespace order by 1;
select 'policy ' || schemaname || '.' || tablename || ' ' || policyname || ' ' || cmd || ' ' || roles::text
       || ' ' || md5(coalesce(qual, '') || '|' || coalesce(with_check, ''))
from pg_catalog.pg_policies where schemaname in ('public', 'storage') order by 1;
select 'trigger ' || t.tgrelid::regclass || ' ' || t.tgenabled::text || ' ' || md5(pg_catalog.pg_get_triggerdef(t.oid))
from pg_catalog.pg_trigger t join pg_catalog.pg_class c on c.oid = t.tgrelid
join pg_catalog.pg_namespace n on n.oid = c.relnamespace
where not t.tgisinternal and (n.nspname = 'public' or (n.nspname = 'auth' and c.relname = 'users')) order by 1;
select 'constraint ' || conrelid::regclass || ' ' || conname || ' ' || convalidated || ' '
       || md5(pg_catalog.pg_get_constraintdef(oid))
from pg_catalog.pg_constraint where connamespace = 'public'::regnamespace and conrelid <> 0 order by 1;
select 'index ' || indexname || ' ' || md5(indexdef) from pg_catalog.pg_indexes where schemaname = 'public' order by 1;
select 'function ' || p.oid::regprocedure || ' ' || md5(pg_catalog.pg_get_functiondef(p.oid)) || ' '
       || coalesce((select string_agg(a::text, ',' order by a::text) from unnest(p.proacl) a), '-')
from pg_catalog.pg_proc p where p.pronamespace = 'public'::regnamespace and p.prokind = 'f' order by 1;
select 'grant ' || c.oid::regclass || ' ' ||
       coalesce((select string_agg(a::text, ',' order by a::text) from unnest(c.relacl) a), '-')
from pg_catalog.pg_class c where c.relkind in ('r', 'v', 'S') and c.relnamespace = 'public'::regnamespace order by 1;
select 'event trigger ' || evtname || ' ' || evtevent || ' ' || coalesce(evttags::text, '-') || ' ' || evtenabled::text
       || ' ' || evtfoid::regprocedure || ' ' || evtowner::regrole
from pg_catalog.pg_event_trigger order by 1;
