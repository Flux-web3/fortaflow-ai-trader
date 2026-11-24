-- ===========================================================================
-- Rollback parity for 0024 (Strategy Builder V1: spec, workflow, drafts, imports).
--
-- Proves supabase/rollback/0024_rollback.sql returns the catalog to exactly its pre-0024
-- state on everything 0024 touches, and that 0024 really changed it in between (so the
-- comparison is not vacuous). Compared for PUBLIC, anon, authenticated and service_role:
--   * table and column privileges on strategies and strategy_versions, and raw ACLs;
--   * columns, constraints and user triggers of strategies;
--   * the full definition (md5 of pg_get_functiondef) and ACL of version_write_guard,
--     strategy_definition_of, create_strategy and save_strategy_version (0023 signature);
--   * whether strategy_drafts / strategy_imports exist.
--
-- Run from the repository root against a database AT 0023 (before 0024). One transaction
-- ending in ROLLBACK. scripts/local-supabase/stack.sh parity does this.
-- ===========================================================================
begin;

select ('SPEC PARITY: run this before 0024 is applied; found ' || attname)::uuid
from pg_attribute where attrelid = 'public.strategies'::regclass and attname = 'spec' and not attisdropped;

create temporary table snap (phase text, item text, val text);

create function pg_temp.snapshot(p_phase text) returns void language sql as $$
  insert into pg_temp.snap (phase, item, val)
  select p_phase, format('table %s %s %s', r, t, p), has_table_privilege(r, format('public.%I', t), p)::text
  from unnest(array['public','anon','authenticated','service_role']) r,
       unnest(array['strategies','strategy_versions']) t,
       unnest(array['SELECT','INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER']) p
  union all
  select p_phase, format('column %s %s.%s %s', r, c.relname, a.attname, p),
         has_column_privilege(r, c.oid, a.attnum, p)::text
  from unnest(array['public','anon','authenticated','service_role']) r
  cross join pg_class c
  join pg_attribute a on a.attrelid = c.oid and a.attnum > 0 and not a.attisdropped
  cross join unnest(array['SELECT','INSERT','UPDATE','REFERENCES']) p
  where c.oid in ('public.strategies'::regclass, 'public.strategy_versions'::regclass)
  union all
  select p_phase, format('relacl %s', c.relname),
         coalesce((select string_agg(x::text, ' ' order by x::text) from unnest(c.relacl) x), '<null>')
  from pg_class c
  where c.oid in ('public.strategies'::regclass, 'public.strategy_versions'::regclass)
  union all
  select p_phase, 'strategies columns',
         (select string_agg(attname || ':' || format_type(atttypid, atttypmod), ',' order by attnum)
          from pg_attribute where attrelid = 'public.strategies'::regclass and attnum > 0 and not attisdropped)
  union all
  select p_phase, 'strategies constraints',
         (select string_agg(conname || '=' || pg_get_constraintdef(oid), ' | ' order by conname)
          from pg_constraint where conrelid = 'public.strategies'::regclass)
  union all
  select p_phase, 'user triggers',
         coalesce((select string_agg(t.tgrelid::regclass || '.' || t.tgname || ':' || t.tgfoid::regproc, ',' order by 1)
                   from pg_trigger t
                   where not t.tgisinternal
                     and t.tgrelid in ('public.strategies'::regclass, 'public.strategy_versions'::regclass)), '<none>')
  union all
  select p_phase, format('function %s definition', f),
         coalesce(md5(pg_get_functiondef(to_regprocedure(f))), '<missing>')
  from unnest(array[
    'public.version_write_guard()',
    'public.strategy_definition_of(public.strategies)',
    'public.create_strategy(jsonb, text, jsonb, uuid)',
    'public.save_strategy_version(uuid, jsonb, text, uuid, uuid, jsonb)']) f
  union all
  select p_phase, format('function %s acl', f),
         coalesce((select string_agg(x::text, ' ' order by x::text) from pg_proc p, unnest(p.proacl) x
                   where p.oid = to_regprocedure(f)), '<null>')
  from unnest(array[
    'public.version_write_guard()',
    'public.strategy_definition_of(public.strategies)',
    'public.create_strategy(jsonb, text, jsonb, uuid)',
    'public.save_strategy_version(uuid, jsonb, text, uuid, uuid, jsonb)']) f
  union all
  select p_phase, format('table %s exists', t), (to_regclass(format('public.%I', t)) is not null)::text
  from unnest(array['strategy_drafts', 'strategy_imports']) t;
$$;

select pg_temp.snapshot('before');
\i supabase/migrations/0024_strategy_builder_spec.sql
select pg_temp.snapshot('after_0024');
\i supabase/rollback/0024_rollback.sql
select pg_temp.snapshot('after_rollback');

\pset footer off
\echo 'Items that differ between before and after the rollback (empty means none):'
select b.item, b.val as before, r.val as after_rollback
from snap b join snap r on r.item = b.item and r.phase = 'after_rollback'
where b.phase = 'before' and b.val is distinct from r.val order by b.item;

select ('SPEC PARITY FAIL: ' || count(*) || ' items differ after rollback')::uuid
from snap b join snap r on r.item = b.item and r.phase = 'after_rollback'
where b.phase = 'before' and b.val is distinct from r.val having count(*) > 0;

select ('SPEC PARITY FAIL: snapshots incomplete: before ' || b || ', after ' || r)::uuid
from (select (select count(*) from snap where phase = 'before') b,
             (select count(*) from snap where phase = 'after_rollback') r) x
where b <> r or b < 100;

select ('SPEC PARITY FAIL: 0024 changed only ' || n || ' items, so the comparison is vacuous')::uuid
from (select count(*) n from snap b join snap a on a.item = b.item and a.phase = 'after_0024'
      where b.phase = 'before' and b.val is distinct from a.val) x
where n < 5;

\echo 'Spec rollback parity passed.'
rollback;
