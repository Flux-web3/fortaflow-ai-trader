-- ===========================================================================
-- Rollback parity for 0026 (FFR-070: VIE alerts, recurrence history, watchlists).
--
-- Proves supabase/rollback/0026_rollback.sql returns the public schema to exactly its
-- pre-0026 state, and that 0026 really changed it in between (so the comparison is not
-- vacuous). The snapshot covers the WHOLE public schema, not only what 0026 names, so a
-- rollback that removed or altered something else would also fail:
--   * every relation (kind, RLS flags, raw ACL) and its columns and constraints;
--   * every function (md5 of its definition, raw ACL);
--   * every policy and every user trigger;
--   * table privileges of PUBLIC, anon, authenticated and service_role on every table.
--
-- Run from the repository root against a database AT 0024 (before 0026; 0026 does not
-- depend on 0025). One transaction ending in ROLLBACK. stack.sh parity does this.
-- ===========================================================================
begin;

select ('VIE PARITY: run this before 0026 is applied; found public.' || relname)::uuid
from pg_class where oid = to_regclass('public.vie_alert_rules');

create temporary table snap (phase text, item text, val text);

create function pg_temp.snapshot(p_phase text) returns void language sql as $$
  insert into pg_temp.snap (phase, item, val)
  select p_phase, format('relation %s', c.relname),
         c.relkind::text || ' rls=' || c.relrowsecurity || ' force=' || c.relforcerowsecurity || ' acl=' ||
         coalesce((select string_agg(x::text, ' ' order by x::text) from unnest(c.relacl) x), '<null>')
  from pg_class c join pg_namespace n on n.oid = c.relnamespace
  where n.nspname = 'public' and c.relkind in ('r', 'p', 'v', 'm', 'S', 'i')
  union all
  select p_phase, format('columns %s', c.relname),
         (select string_agg(a.attname || ':' || format_type(a.atttypid, a.atttypmod) || ':' || a.attnotnull,
                            ',' order by a.attnum)
            from pg_attribute a where a.attrelid = c.oid and a.attnum > 0 and not a.attisdropped)
  from pg_class c join pg_namespace n on n.oid = c.relnamespace
  where n.nspname = 'public' and c.relkind in ('r', 'p')
  union all
  select p_phase, format('constraint %s.%s', co.conrelid::regclass, co.conname), pg_get_constraintdef(co.oid)
  from pg_constraint co join pg_namespace n on n.oid = co.connamespace
  where n.nspname = 'public'
  union all
  select p_phase, format('function %s', p.oid::regprocedure),
         md5(pg_get_functiondef(p.oid)) || ' acl=' ||
         coalesce((select string_agg(x::text, ' ' order by x::text) from unnest(p.proacl) x), '<null>')
  from pg_proc p join pg_namespace n on n.oid = p.pronamespace
  where n.nspname = 'public' and p.prokind = 'f'
  union all
  select p_phase, format('policy %s.%s', pol.schemaname || '.' || pol.tablename, pol.policyname),
         pol.cmd || ' ' || array_to_string(pol.roles, ',') || ' ' || coalesce(pol.qual, '') || ' ' ||
         coalesce(pol.with_check, '')
  from pg_policies pol where pol.schemaname = 'public'
  union all
  select p_phase, format('trigger %s.%s', t.tgrelid::regclass, t.tgname), t.tgfoid::regproc::text || ' ' || t.tgenabled::text
  from pg_trigger t join pg_class c on c.oid = t.tgrelid join pg_namespace n on n.oid = c.relnamespace
  where n.nspname = 'public' and not t.tgisinternal
  union all
  select p_phase, format('privilege %s %s %s', r, c.relname, pr),
         has_table_privilege(r, c.oid, pr)::text
  from pg_class c join pg_namespace n on n.oid = c.relnamespace
  cross join unnest(array['public', 'anon', 'authenticated', 'service_role']) r
  cross join unnest(array['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE']) pr
  where n.nspname = 'public' and c.relkind = 'r';
$$;

select pg_temp.snapshot('before');
\i supabase/migrations/0026_vie_alerts.sql
select pg_temp.snapshot('after_0026');
\i supabase/rollback/0026_rollback.sql
select pg_temp.snapshot('after_rollback');

\pset footer off
\echo 'Items that differ between before and after the rollback (empty means none):'
select coalesce(b.item, r.item) item, b.val as before, r.val as after_rollback
from (select * from snap where phase = 'before') b
full join (select * from snap where phase = 'after_rollback') r on r.item = b.item
where b.val is distinct from r.val order by 1;

select ('VIE PARITY FAIL: ' || count(*) || ' items differ after rollback')::uuid
from (select * from snap where phase = 'before') b
full join (select * from snap where phase = 'after_rollback') r on r.item = b.item
where b.val is distinct from r.val having count(*) > 0;

select ('VIE PARITY FAIL: snapshot too small (' || count(*) || ' items)')::uuid
from snap where phase = 'before' having count(*) < 200;

select ('VIE PARITY FAIL: 0026 added only ' || n || ' items, so the comparison is vacuous')::uuid
from (select count(*) n from snap a where a.phase = 'after_0026'
      and not exists (select 1 from snap b where b.phase = 'before' and b.item = a.item)) x
where n < 50;

\echo 'VIE alerts rollback parity passed.'
rollback;
