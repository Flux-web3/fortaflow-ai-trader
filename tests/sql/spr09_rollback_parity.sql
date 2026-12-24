-- ===========================================================================
-- Rollback parity for 0028, 0029 and 0030 (SPR-09).
--
-- Applies the three, rolls them back in reverse, and compares the whole public catalog with
-- the snapshot taken before (same snapshot as journal_attribution_rollback_parity.sql).
-- Also: 0028 refuses to roll back under 0030, and 0029/0030 refuse to discard receipts or
-- consent records without the explicit opt-in. Existing rows are byte-identical throughout.
--
-- stack.sh parity runs it at 0027 (main), 0026 and 0024 (production).
-- ===========================================================================
begin;
select ('SPR09 PARITY: run this before 0028 is applied; found public.' || relname)::uuid
from pg_class where oid = to_regclass('public.backtest_attempts');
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
  if v is not null then raise exception 'SPR09 PARITY FAIL: % and % differ: %', p_a, p_b, left(v, 400); end if;
end; $$;

insert into auth.users (id, email) values ('a0280000-0000-4000-8000-0000000000aa', 'parity@spr09.test');
insert into public.strategies (id, user_id, name, timeframe, version) values ('a0280000-0000-4000-8000-0000000001aa', 'a0280000-0000-4000-8000-0000000000aa', 'P', 'H1', '1.0');
create temporary table legacy as select md5(to_jsonb(s)::text) h from public.strategies s where id = 'a0280000-0000-4000-8000-0000000001aa';

select pg_temp.snapshot('before');
\i supabase/migrations/0028_backtest_attempts_and_ops_health.sql
select pg_temp.snapshot('at_0028');
\i supabase/migrations/0029_account_deletion.sql
select pg_temp.snapshot('at_0029');
\i supabase/migrations/0030_product_events.sql
select pg_temp.snapshot('at_0030');
do $$ begin
  if (select count(distinct phase) from (select phase, md5(string_agg(item || val, '|' order by item)) h from pg_temp.snap group by phase) x) <> 4
     or (select count(distinct h) from (select md5(string_agg(item || val, '|' order by item)) h from pg_temp.snap group by phase) x) <> 4 then
    raise exception 'SPR09 PARITY FAIL: a migration changed nothing, so the comparison would be vacuous';
  end if;
end $$;

-- 0028 under 0030 -----------------------------------------------------------
savepoint s1;
\set ON_ERROR_STOP off
\i supabase/rollback/0028_rollback.sql
\set ON_ERROR_STOP on
rollback to savepoint s1;
select pg_temp.snapshot('after_refused_0028');
select pg_temp.same('at_0030', 'after_refused_0028');

-- 0030 with consent records --------------------------------------------------
insert into public.product_measurement_consents (user_id, notice_version, state) values ('a0280000-0000-4000-8000-0000000000aa', 'n', 'revoked');
savepoint s2;
\set ON_ERROR_STOP off
\i supabase/rollback/0030_rollback.sql
\set ON_ERROR_STOP on
rollback to savepoint s2;
select pg_temp.must('SPR09 PARITY FAIL: the refused 0030 rollback lost consent records', (select count(*) from public.product_measurement_consents) = 1);
select set_config('fortaflow.rollback_discard_measurement', 'on', true);
\i supabase/rollback/0030_rollback.sql
select pg_temp.snapshot('back_to_0029');
select pg_temp.same('at_0029', 'back_to_0029');

-- 0029 with receipts ---------------------------------------------------------
insert into public.account_deletion_receipts (subject_digest) values (repeat('a', 64));
savepoint s3;
\set ON_ERROR_STOP off
\i supabase/rollback/0029_rollback.sql
\set ON_ERROR_STOP on
rollback to savepoint s3;
select pg_temp.must('SPR09 PARITY FAIL: the refused 0029 rollback lost receipts', (select count(*) from public.account_deletion_receipts) = 1);
select set_config('fortaflow.rollback_discard_deletion_receipts', 'on', true);
\i supabase/rollback/0029_rollback.sql
select pg_temp.snapshot('back_to_0028');
select pg_temp.same('at_0028', 'back_to_0028');

\i supabase/rollback/0028_rollback.sql
select pg_temp.snapshot('back_to_start');
select pg_temp.same('before', 'back_to_start');
select ('SPR09 PARITY FAIL: an existing strategy changed ' || s.id)::uuid from public.strategies s
where s.id = 'a0280000-0000-4000-8000-0000000001aa' and md5(to_jsonb(s)::text) <> (select h from legacy);
rollback;
