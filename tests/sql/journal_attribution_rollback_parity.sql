-- ===========================================================================
-- Rollback parity for 0027 (SPR-08: journal attribution, trade times, import batches,
-- journal event log).
--
-- Proves supabase/rollback/0027_rollback.sql returns the public schema to exactly its
-- pre-0027 state, and that 0027 really changed it in between (so the comparison is not
-- vacuous). Same whole-schema snapshot as vie_alerts_rollback_parity.sql: relations,
-- columns, constraints, functions, policies, triggers and table privileges.
--
-- Three passes, all inside one transaction ending in ROLLBACK:
--   1. clean: apply 0027, roll back, compare;
--   2. refusal: with journal data written under 0027 (an attributed trade, an import, the
--      event log), the rollback REFUSES (55000) and changes nothing;
--   3. opt-in: with that data and fortaflow.rollback_discard_journal_attribution = 'on',
--      the rollback runs and the catalog again matches the pre-0027 snapshot, and the
--      pre-0027 journal rows are unchanged.
--
-- Run from the repository root against a database at 0026 AND at 0024 (0027 depends on
-- neither 0025 nor 0026). stack.sh parity runs it at both.
-- ===========================================================================
begin;

select ('JOURNAL PARITY: run this before 0027 is applied; found public.' || relname)::uuid
from pg_class where oid = to_regclass('public.journal_entry_events');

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


-- A pre-0027 journal row whose values must survive every pass byte for byte.
insert into auth.users (id, email) values ('a0270000-0000-4000-8000-0000000000aa', 'parity@attrib.test')
on conflict (id) do nothing;
insert into public.strategies (id, user_id, name, timeframe, version)
values ('a0270000-0000-4000-8000-0000000001aa', 'a0270000-0000-4000-8000-0000000000aa', 'P', 'H1', '1.0');
insert into public.journal_entries (id, user_id, strategy_id, traded_at, instrument, direction, entry_price,
  exit_price, outcome, session, notes)
values ('a0270000-0000-4000-8000-0000000003aa', 'a0270000-0000-4000-8000-0000000000aa',
  'a0270000-0000-4000-8000-0000000001aa', '2024-02-01 10:00+00', 'EURUSD', 'long', 1.1, 1.2, 'win', 'London',
  'pre-0027 row');
create temporary table legacy_row as
  select md5(to_jsonb(j)::text) h from public.journal_entries j where id = 'a0270000-0000-4000-8000-0000000003aa';

select pg_temp.snapshot('before');

-- 1. clean ----------------------------------------------------------------------
\i supabase/migrations/0027_journal_attribution.sql
select pg_temp.snapshot('after_0027');
-- The legacy row was not rewritten by the migration (new columns NULL).
select ('JOURNAL PARITY FAIL: 0027 changed a pre-existing row ' || j.id)::uuid
from public.journal_entries j
where id = 'a0270000-0000-4000-8000-0000000003aa'
  and (strategy_version_id is not null or entered_local is not null or entered_at is not null
       or import_batch_id is not null or actual_risk_pct is not null or stop_price is not null);
\i supabase/rollback/0027_rollback.sql
select pg_temp.snapshot('after_clean_rollback');

-- 2. refusal ----------------------------------------------------------------------
\i supabase/migrations/0027_journal_attribution.sql
insert into public.strategy_versions (id, strategy_id, user_id, version, definition)
values ('a0270000-0000-4000-8000-0000000002aa', 'a0270000-0000-4000-8000-0000000001aa',
  'a0270000-0000-4000-8000-0000000000aa', '1.0', '{"name": "P"}');
insert into public.strategy_version_confirmations (strategy_version_id, user_id, definition_md5, confirmed_at)
select id, user_id, definition_md5, '2024-01-01+00' from public.strategy_versions
where id = 'a0270000-0000-4000-8000-0000000002aa';
insert into public.journal_entries (user_id, strategy_id, strategy_version_id, traded_at, instrument, direction,
  entry_price, exit_price, outcome, session, entered_local, time_zone_kind, time_zone, actual_risk_pct, stop_price)
values ('a0270000-0000-4000-8000-0000000000aa', 'a0270000-0000-4000-8000-0000000001aa',
  'a0270000-0000-4000-8000-0000000002aa', now(), 'EURUSD', 'long', 1.1, 1.2, 'win', 'London',
  '2024-03-01 10:00', 'iana', 'Europe/London', 1, 1.09);
select set_config('request.jwt.claims', json_build_object('sub', 'a0270000-0000-4000-8000-0000000000aa', 'role', 'authenticated')::text, true);
select set_config('request.jwt.claim.sub', 'a0270000-0000-4000-8000-0000000000aa', true);
select public.import_journal_batch(
  '{"file_sha256": "1111111111111111111111111111111111111111111111111111111111111111", "file_name": "p.csv", "byte_size": 10, "account_label": "P", "mapping": {}, "date_order": "year-first", "time_zone_kind": "utc", "time_zone": "UTC"}'::jsonb,
  '[{"row_number": 2, "cells": ["x"], "entry": {"instrument": "EURUSD", "direction": "long", "entry_price": 1.1, "exit_price": 1.2, "pnl": 1, "session": "London", "entered_local": "2024-03-02 10:00"}}]'::jsonb,
  true) is not null as imported;
select pg_temp.snapshot('with_data');

savepoint before_refused_rollback;
\set ON_ERROR_STOP off
\i supabase/rollback/0027_rollback.sql
\set ON_ERROR_STOP on
rollback to savepoint before_refused_rollback;
select pg_temp.snapshot('after_refused_rollback');
select ('JOURNAL PARITY FAIL: the refused rollback changed ' || count(*) || ' catalog items')::uuid
from (select * from snap where phase = 'with_data') b
full join (select * from snap where phase = 'after_refused_rollback') r on r.item = b.item
where b.val is distinct from r.val having count(*) > 0;
select ('JOURNAL PARITY FAIL: the refused rollback lost journal data; events=' || (select count(*) from public.journal_entry_events))::uuid
where (select count(*) from public.journal_entry_events) = 0
   or (select count(*) from public.journal_import_batches) <> 1;

-- 3. opt-in ------------------------------------------------------------------------
select set_config('fortaflow.rollback_discard_journal_attribution', 'on', true);
\i supabase/rollback/0027_rollback.sql
select set_config('fortaflow.rollback_discard_journal_attribution', '', true);
select pg_temp.snapshot('after_optin_rollback');
select ('JOURNAL PARITY FAIL: the pre-0027 row changed ' || j.id)::uuid
from public.journal_entries j where id = 'a0270000-0000-4000-8000-0000000003aa'
  and md5(to_jsonb(j)::text) <> (select h from legacy_row);

\pset footer off
\echo 'Items that differ between before and after each rollback (empty means none):'
select r.phase, coalesce(b.item, r.item) item, b.val as before, r.val as after_rollback
from (select * from snap where phase = 'before') b
full join (select * from snap where phase in ('after_clean_rollback', 'after_optin_rollback')) r on r.item = b.item
where b.val is distinct from r.val order by 1, 2;

select ('JOURNAL PARITY FAIL: ' || count(*) || ' items differ after the clean rollback')::uuid
from (select * from snap where phase = 'before') b
full join (select * from snap where phase = 'after_clean_rollback') r on r.item = b.item
where b.val is distinct from r.val having count(*) > 0;
select ('JOURNAL PARITY FAIL: ' || count(*) || ' items differ after the opt-in rollback')::uuid
from (select * from snap where phase = 'before') b
full join (select * from snap where phase = 'after_optin_rollback') r on r.item = b.item
where b.val is distinct from r.val having count(*) > 0;
select ('JOURNAL PARITY FAIL: 0027 changed nothing (vacuous comparison); snapshot items=' || (select count(*) from snap))::uuid
where not exists (
  select 1 from (select * from snap where phase = 'before') b
  full join (select * from snap where phase = 'after_0027') a on a.item = b.item
  where b.val is distinct from a.val);
select ('JOURNAL PARITY FAIL: the 0027 ledger row survived; rows=' || (select count(*) from supabase_migrations.schema_migrations where version = '0027'))::uuid
where to_regclass('supabase_migrations.schema_migrations') is not null
  and exists (select 1 from supabase_migrations.schema_migrations where version = '0027');

\echo 'Journal attribution rollback parity passed.'
rollback;
