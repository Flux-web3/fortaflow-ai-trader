-- ===========================================================================
-- Rollback parity for 0033 (deletion history).
--
-- supabase/rollback/0033_rollback.sql returns the public schema, the Storage policies and the triggers
-- on auth.users to exactly their state before 0033, refuses while receipts exist, and keeps every
-- receipt when told to go on. 0033 links the receipts that were there before it.
--
-- stack.sh parity runs it at 0032, and at 0024 with what else production has: the release order
-- there is 0031, 0029, 0032, 0033.
-- ===========================================================================
begin;
select ('HISTORY PARITY: run this before 0033 is applied; found public.' || relname)::uuid
from pg_class where oid = to_regclass('public.deletion_replays');
select to_regclass('public.account_deletion_receipts') is null as needs_0029 \gset
\if :needs_0029
-- Columns that hosted projects have and a local stack does not.
alter table supabase_migrations.schema_migrations add created_by text, add idempotency_key text, add rollback text[];
create schema backup_20261213;
create table backup_20261213.schema_migrations as select * from supabase_migrations.schema_migrations;
create table backup_20261213.profiles as select * from public.profiles;
create table backup_20261213.strategies as select * from public.strategies;
create table backup_20261213.strategy_versions as select * from public.strategy_versions;
create table backup_20261213.backtests as select * from public.backtests;
create table backup_20261213.backtest_trades as select * from public.backtest_trades;
\i supabase/migrations/0031_connection_disconnect.sql
\i supabase/migrations/0029_account_deletion.sql
\i supabase/migrations/0032_deletion_coverage.sql
\endif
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
  from pg_policies pol where pol.schemaname in ('public', 'storage')
  union all
  select p_phase, format('trigger %s.%s', t.tgrelid::regclass, t.tgname), t.tgfoid::regproc::text || ' ' || t.tgenabled::text
  from pg_trigger t join pg_class c on c.oid = t.tgrelid join pg_namespace n on n.oid = c.relnamespace
  where n.nspname in ('public', 'storage', 'auth') and not t.tgisinternal
  union all
  select p_phase, format('registry %s %s', kind, name), to_jsonb(r)::text from public.personal_data_registry r
  union all
  select p_phase, format('privilege %s %s %s', r, c.relname, pr),
         has_table_privilege(r, c.oid, pr)::text
  from pg_class c join pg_namespace n on n.oid = c.relnamespace
  cross join unnest(array['public', 'anon', 'authenticated', 'service_role']) r
  cross join unnest(array['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE']) pr
  where n.nspname = 'public' and c.relkind = 'r';
$$;

create function pg_temp.must(p_label text, p_ok boolean) returns void language plpgsql as $$
begin
  if p_ok is not true then raise exception '%', p_label; end if;
end; $$;

create function pg_temp.same(p_a text, p_b text) returns void language plpgsql as $$
declare v text;
begin
  select string_agg(coalesce(a.item, b.item), '; ') into v
  from (select * from pg_temp.snap where phase = p_a) a full join (select * from pg_temp.snap where phase = p_b) b using (item)
  where a.val is distinct from b.val;
  if v is not null then raise exception 'HISTORY PARITY FAIL: % and % differ: %', p_a, p_b, left(v, 400); end if;
end; $$;

select pg_temp.snapshot('before');
-- Receipts made before 0033 get a link each, in the order of their numbers.
savepoint earlier;
insert into public.account_deletion_receipts (id, subject_digest) select ('a0330000-0000-4000-8000-00000000000' || n)::uuid, repeat('b', 64) from generate_series(1, 3) n;
update public.account_deletion_receipts set deleting_at = now() where id::text like 'a0330000%';
update public.account_deletion_receipts set status = 'blocked', finished_at = now(), reason_code = 'storage_failed' where id::text like 'a0330000%';
-- 0032 marked receipts of 0029 as begun and gave them no number.
insert into public.account_deletion_receipts (id, subject_digest, status, finished_at, deleting_at, reason_code) values
  ('a0330000-0000-4000-8000-000000000009', repeat('c', 64), 'incomplete', now(), now(), 'coverage_unknown');
\i supabase/migrations/0033_deletion_history.sql
select pg_temp.must('HISTORY PARITY FAIL: earlier receipts are not all linked: ' || public.deletion_history_check()::text,
  public.deletion_history_check() = '[]' and (select count(*) = 4 from public.account_deletion_receipts where id::text like 'a0330000%' and chain is not null));
rollback to savepoint earlier;
\i supabase/migrations/0033_deletion_history.sql
select pg_temp.snapshot('at_0033');
select pg_temp.must('HISTORY PARITY FAIL: 0033 changed too little; the comparison is vacuous',
  (select count(*) from (select item, val from snap where phase = 'before') b
     full join (select item, val from snap where phase = 'at_0033') m using (item) where b.val is distinct from m.val) > 15);
select pg_temp.must('HISTORY PARITY FAIL: unclassified: ' || coalesce(string_agg(place || ' ' || problem, ', '), ''), count(*) = 0)
from public.personal_data_places() where problem is not null;

insert into public.account_deletion_receipts (id, subject_digest, status, reason_code, finished_at, blockers) values
  ('a0320000-0000-4000-8000-000000000001', repeat('a', 64), 'blocked', 'coverage_unknown', now(), '[{"place": "x", "problem": "unknown_table"}]');
savepoint s0;
\set ON_ERROR_STOP off
\i supabase/rollback/0032_rollback.sql
\set ON_ERROR_STOP on
rollback to savepoint s0;
select pg_temp.snapshot('after_refused_0032');
select pg_temp.same('at_0033', 'after_refused_0032');
savepoint s1;
\set ON_ERROR_STOP off
\i supabase/rollback/0033_rollback.sql
\set ON_ERROR_STOP on
rollback to savepoint s1;
select pg_temp.snapshot('after_refused');
select pg_temp.same('at_0033', 'after_refused');

select set_config('fortaflow.rollback_discard_deletion_receipts', 'on', true);
\i supabase/rollback/0033_rollback.sql
select pg_temp.snapshot('after_rollback');
select pg_temp.same('before', 'after_rollback');
select pg_temp.must('HISTORY PARITY FAIL: the rollback lost a receipt',
  (select status = 'blocked' and reason_code = 'coverage_unknown' from public.account_deletion_receipts where id = 'a0320000-0000-4000-8000-000000000001'));

-- It can be applied again on top.
\i supabase/migrations/0033_deletion_history.sql
select pg_temp.snapshot('again');
select pg_temp.same('at_0033', 'again');
rollback;
