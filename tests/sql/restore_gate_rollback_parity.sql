-- ===========================================================================
-- Rollback parity for 0034 (restore gate, checkpoints seen, upload holds).
--
-- supabase/rollback/0034_rollback.sql returns the public schema, the Storage policies, the triggers on
-- Auth's tables and the API's settings to exactly their state before 0034, armed or not. It refuses
-- while the database is closed or a deletion may still have upload links out, and 0033's refuses first.
-- Also: what 0034 says was wrong before it, was.
--
-- stack.sh parity runs it at 0033, and at 0024 with what else production has: the release order
-- there is 0031, 0029, 0032, 0033, 0034.
-- ===========================================================================
begin;
select ('GATE PARITY: run this before 0034 is applied; found public.' || relname)::uuid
from pg_class where oid = to_regclass('public.database_gate');
select to_regclass('public.account_deletion_receipts') is null as needs_0029 \gset
\if :needs_0029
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
\i supabase/migrations/0033_deletion_history.sql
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
  select p_phase, format('setting of %s', r.rolname), array_to_string(s.setconfig, ' ')
  from pg_db_role_setting s join pg_roles r on r.oid = s.setrole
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
  if v is not null then raise exception 'GATE PARITY FAIL: % and % differ: %', p_a, p_b, left(v, 400); end if;
end; $$;


-- Before: a receipt that is lost lets files in again, and removing Google or a second factor is no change.
savepoint earlier;
insert into auth.users (id, email, encrypted_password) values ('a0340000-0000-4000-8000-00000000000a', 'ann@gate.test', 'x');
insert into auth.identities (id, user_id, provider_id, provider, identity_data, created_at) values
  (gen_random_uuid(), 'a0340000-0000-4000-8000-00000000000a', 'g', 'google', '{}', now());
insert into auth.mfa_factors (id, user_id, factor_type, status, created_at, updated_at, secret) values
  (gen_random_uuid(), 'a0340000-0000-4000-8000-00000000000a', 'totp', 'verified', now(), now(), 'x');
delete from auth.identities where user_id = 'a0340000-0000-4000-8000-00000000000a';
delete from auth.mfa_factors where user_id = 'a0340000-0000-4000-8000-00000000000a';
select pg_temp.must('GATE PARITY FAIL: 0033 did note a removed way to sign in, so 0034 says something untrue',
  public.account_credentials_changed_at('a0340000-0000-4000-8000-00000000000a') is null);
insert into public.account_deletion_receipts (id, subject_digest) values
  ('a0340000-0000-4000-8000-0000000000e1', public.account_subject_digest('a0340000-0000-4000-8000-00000000000a'));
update public.account_deletion_receipts set deleting_at = now() where id = 'a0340000-0000-4000-8000-0000000000e1';
select public.account_end_sessions('a0340000-0000-4000-8000-00000000000a');
delete from public.account_deletion_receipts where id = 'a0340000-0000-4000-8000-0000000000e1';
insert into storage.objects (bucket_id, name) values ('journal-images', 'a0340000-0000-4000-8000-00000000000a/back.png');
rollback to savepoint earlier;

select pg_temp.snapshot('before');
\i supabase/migrations/0034_restore_gate.sql
select pg_temp.snapshot('at_0034');
select pg_temp.must('GATE PARITY FAIL: 0034 changed too little; the comparison is vacuous',
  (select count(*) from (select item, val from snap where phase = 'before') b
     full join (select item, val from snap where phase = 'at_0034') m using (item) where b.val is distinct from m.val) > 15);
select pg_temp.must('GATE PARITY FAIL: unclassified: ' || coalesce(string_agg(place || ' ' || problem, ', '), ''), count(*) = 0)
from public.personal_data_places() where problem is not null;
select pg_temp.must('GATE PARITY FAIL: 0034 alone must close nothing', public.database_gate_state() = 'unarmed');
select public.request_gate();

-- What a rollback must keep: a receipt with the reason that only 0034 knows.
insert into public.account_deletion_receipts (id, subject_digest, status, reason_code, finished_at) values
  ('a0340000-0000-4000-8000-000000000001', repeat('a', 64), 'blocked', 'history_unproven', now());
-- Armed, as gate-arm.sql does it.
\i scripts/ops/gate-arm.sql
select pg_temp.snapshot('armed');
select pg_temp.must('GATE PARITY FAIL: not open after arming', public.database_gate_state() = 'open');

select set_config('fortaflow.rollback_discard_deletion_receipts', 'on', true);
savepoint s0;
\set ON_ERROR_STOP off
\i supabase/rollback/0033_rollback.sql
\set ON_ERROR_STOP on
rollback to savepoint s0;
select pg_temp.snapshot('after_refused_0033');
select pg_temp.same('armed', 'after_refused_0033');
-- Closed: a rollback would open it.
update public.database_gate set identity = 'another';
savepoint s1;
\set ON_ERROR_STOP off
\i supabase/rollback/0034_rollback.sql
\set ON_ERROR_STOP on
rollback to savepoint s1;
select pg_temp.snapshot('after_refused_closed');
select pg_temp.same('armed', 'after_refused_closed');
update public.database_gate set identity = public.database_identity();
-- Links may be out.
insert into public.account_upload_holds (subject_digest) values (repeat('d', 64));
savepoint s2;
\set ON_ERROR_STOP off
\i supabase/rollback/0034_rollback.sql
\set ON_ERROR_STOP on
rollback to savepoint s2;
select pg_temp.snapshot('after_refused_hold');
select pg_temp.same('armed', 'after_refused_hold');
update public.account_upload_holds set began_at = now() - interval '2 hours 11 minutes';

\i supabase/rollback/0034_rollback.sql
select pg_temp.snapshot('after_rollback');
select pg_temp.same('before', 'after_rollback');
select pg_temp.must('GATE PARITY FAIL: the rollback lost a receipt',
  (select status = 'blocked' and reason_code = 'record_failed' from public.account_deletion_receipts where id = 'a0340000-0000-4000-8000-000000000001'));

-- It can be applied again on top.
\i supabase/migrations/0034_restore_gate.sql
select pg_temp.snapshot('again');
select pg_temp.same('at_0034', 'again');
rollback;
