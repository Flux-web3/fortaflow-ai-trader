-- ===========================================================================
-- Strategy version lineage tests for migration 0023 (FFB-006, FFR-003, FFR-014).
--
--   A. Snapshots: a save creates a new snapshot; earlier snapshots never change; the
--      generated definition_md5 always equals md5(definition).
--   B. Lineage: root -> child -> child, each pointing at the version it was edited from;
--      a parent must belong to the same strategy.
--   C. Exact attribution: a run of an older version keeps that version after later edits;
--      trade -> run -> version resolves; a mislabelled run is refused (0021).
--   D. Retry idempotency: the same request id returns the same version, writes nothing;
--      a request id reused for another strategy is refused.
--   E. Stale conflict: a save from a version that is no longer current is refused (PT409)
--      and writes nothing; a no-op save is refused.
--   F. Confirmation binding: confirming with a definition other than the stored one is
--      refused (0022); the stored confirmation hash equals the version's definition_md5;
--      a new version does not inherit confirmation.
--   G. Write guards: API roles cannot insert versions or strategies directly, cannot
--      change a strategy's rules outside the save, and cannot label a row reconstructed;
--      status/tags still update directly; the 0009 save signature refuses.
--   H. Tenancy: another user's strategy cannot be saved, read or backtested.
--   I. Legacy rows: rows from before 0023 keep lineage NULL (not guessed); reconstructed
--      labels are kept.
--   J. Cascades: deleting the strategy removes the whole chain; a single version cannot be
--      deleted.
--   K. Catalog: grants and triggers.
-- Concurrency (two sessions) is tests/sql/version_lineage_concurrency.sh.
--
--   psql "$DATABASE_URL" -X -v ON_ERROR_STOP=1 -f tests/sql/version_lineage.sql
-- Needs a database at 0023. One transaction, ending in ROLLBACK. Never production.
-- ===========================================================================

begin;

\set alice '11111111-1111-4111-8111-111111111111'
\set bob   '22222222-2222-4222-8222-222222222222'

create temporary table results (seq serial primary key, label text not null, ok boolean not null, detail text not null);
grant select, insert on results to anon, authenticated, service_role;
grant usage on sequence results_seq_seq to anon, authenticated, service_role;
create temporary table ids (k text primary key, v uuid);
grant select, insert, update on ids to anon, authenticated, service_role;

create function pg_temp.expect_error(label text, want text, stmt text)
returns void language plpgsql as $$
declare got text; msg text;
begin
  begin
    execute stmt;
    raise exception using errcode = 'PT001', message = 'succeeded (not refused)';
  exception when others then got := sqlstate; msg := sqlerrm;
  end;
  insert into pg_temp.results (label, ok, detail)
  values (label, got = want, case when got = 'PT001' then msg else format('sqlstate %s (wanted %s): %s', got, want, msg) end);
end; $$;
create function pg_temp.expect_true(label text, ok boolean, detail text default '')
returns void language sql as $$
  insert into pg_temp.results (label, ok, detail) values (label, coalesce(ok, false), detail);
$$;
grant execute on function pg_temp.expect_error(text, text, text) to anon, authenticated, service_role;
grant execute on function pg_temp.expect_true(text, boolean, text) to anon, authenticated, service_role;

-- ---------------------------------------------------------------------------
-- SEED (owner): users, and one LEGACY strategy with a pre-0023 reconstructed version.
-- ---------------------------------------------------------------------------
insert into auth.users (id, email) values (:'alice', 'alice@lineage.test'), (:'bob', 'bob@lineage.test')
on conflict (id) do nothing;
insert into public.strategies (id, user_id, name, timeframe, version) values
  ('d2300000-0000-4000-8000-0000000000aa', :'alice', 'Legacy', 'H1', '1.0');
insert into public.strategy_versions (id, strategy_id, user_id, version, definition, definition_source) values
  ('d2300000-0000-4000-8000-0000000000ab', 'd2300000-0000-4000-8000-0000000000aa', :'alice', '1.0',
   '{"name": "Legacy"}', 'reconstructed');

-- ---------------------------------------------------------------------------
-- AS ALICE
-- ---------------------------------------------------------------------------
select set_config('request.jwt.claim.sub', :'alice', true);
select set_config('request.jwt.claims', json_build_object('sub', :'alice', 'role', 'authenticated')::text, true);
set local role authenticated;

-- A/B. Create (root) and two edits (children).
insert into ids select 'create1', (public.create_strategy(
  '{"name": "Lineage", "timeframe": "H1", "instruments": ["EUR/USD"],
    "entry_conditions": [{"id": "a", "category": "indicator", "subject": "RSI(14)", "operator": "above", "value": "60", "join": "IF"}],
    "risk": {"stopLoss": "20 pips", "takeProfit": "2R"}}'::jsonb,
  'created', '{"mode": "guided"}'::jsonb, 'aaaaaaaa-0000-4000-8000-000000000001') ->> 'version_id')::uuid;
insert into ids select 'strategy', strategy_id from public.strategy_versions where id = (select v from ids where k = 'create1');
insert into ids select 'v1_def_md5', null;  -- placeholder row, filled below
create temporary table v1_def as select definition from public.strategy_versions where id = (select v from ids where k = 'create1');
grant select on v1_def to authenticated;

select pg_temp.expect_true('A create writes the strategy and its first version together (root, v1.0)',
  (select s.version = '1.0' and v.version = '1.0' and v.lineage = 'root' and v.parent_version_id is null
          and v.definition_source = 'snapshot' and v.authoring ->> 'mode' = 'guided'
   from public.strategy_versions v join public.strategies s on s.id = v.strategy_id
   where v.id = (select v from ids where k = 'create1')));

insert into ids select 'save1', (public.save_strategy_version(
  (select v from ids where k = 'strategy'), '{"entry_conditions": [{"id": "a", "category": "indicator", "subject": "RSI(14)", "operator": "above", "value": "65", "join": "IF"}]}'::jsonb,
  'tighter RSI', (select v from ids where k = 'create1'), 'aaaaaaaa-0000-4000-8000-000000000002') ->> 'version_id')::uuid;
insert into ids select 'save2', (public.save_strategy_version(
  (select v from ids where k = 'strategy'), '{"risk": {"stopLoss": "25 pips", "takeProfit": "2R"}}'::jsonb,
  'wider stop', (select v from ids where k = 'save1'), 'aaaaaaaa-0000-4000-8000-000000000003') ->> 'version_id')::uuid;

select pg_temp.expect_true('A each edit created a new snapshot (three rows, 1.0 / 1.1 / 1.2)',
  (select array_agg(version order by version) = array['1.0','1.1','1.2'] from public.strategy_versions
   where strategy_id = (select v from ids where k = 'strategy')));
select pg_temp.expect_true('A the historical v1.0 snapshot is unchanged after both edits',
  (select definition = (select definition from v1_def) from public.strategy_versions where id = (select v from ids where k = 'create1')));
select pg_temp.expect_true('A each snapshot holds its own rules (v1.1 RSI 65, v1.2 stop 25 pips)',
  (select definition -> 'entryConditions' -> 0 ->> 'value' = '65' from public.strategy_versions where id = (select v from ids where k = 'save1'))
  and (select definition -> 'risk' ->> 'stopLoss' = '25 pips' from public.strategy_versions where id = (select v from ids where k = 'save2')));
select pg_temp.expect_true('A definition_md5 equals md5(definition) on every row',
  (select bool_and(definition_md5 = md5(definition::text)) from public.strategy_versions));
select pg_temp.expect_error('A a snapshot cannot be rewritten (0021)', '42501', $s$
  update public.strategy_versions set definition = '{"forged": true}' where id = (select v from pg_temp.ids where k = 'create1')
$s$);
select pg_temp.expect_true('A the strategy row equals its latest snapshot',
  (select public.strategy_definition_of(s) = v.definition from public.strategies s
   join public.strategy_versions v on v.strategy_id = s.id and v.version = s.version
   where s.id = (select v from ids where k = 'strategy')));

select pg_temp.expect_true('B lineage: v1.1 -> v1.0 and v1.2 -> v1.1, both children',
  (select parent_version_id = (select v from ids where k = 'create1') and lineage = 'child'
   from public.strategy_versions where id = (select v from ids where k = 'save1'))
  and (select parent_version_id = (select v from ids where k = 'save1') and lineage = 'child'
       from public.strategy_versions where id = (select v from ids where k = 'save2')));
select pg_temp.expect_true('B each version records its author and creation time',
  (select bool_and(user_id = '11111111-1111-4111-8111-111111111111' and created_at is not null)
   from public.strategy_versions where strategy_id = (select v from ids where k = 'strategy')));

-- C. Exact attribution: confirm v1.0, run it, and check later edits do not move the run.
select public.confirm_strategy_version((select v from ids where k = 'create1'), (select definition from v1_def), '[]'::jsonb);
with r as (
  insert into public.backtests (user_id, strategy_id, strategy_version_id, strategy_version, status,
    instrument, timeframe, period_start, period_end)
  values (:'alice', (select v from ids where k = 'strategy'), (select v from ids where k = 'create1'), '1.0',
          'running', 'EURUSD', 'H1', '2025-01-01', '2025-06-30')
  returning id)
insert into ids select 'run1', id from r;
insert into public.backtest_trades (backtest_id, user_id, traded_at, instrument, direction, entry_price, exit_price, r_multiple, pnl, session)
values ((select v from ids where k = 'run1'), :'alice', '2025-02-03T10:00:00Z', 'EURUSD', 'long', 1.08, 1.09, 1.5, 150, 'London');
select pg_temp.expect_true('C a run of v1.0 still names v1.0 after v1.1 and v1.2 exist',
  (select strategy_version_id = (select v from ids where k = 'create1') and strategy_version = '1.0'
   from public.backtests where id = (select v from ids where k = 'run1')));
select pg_temp.expect_true('C trade -> run -> exact version (and that version''s own rules)',
  (select v.version = '1.0' and v.definition -> 'entryConditions' -> 0 ->> 'value' = '60'
   from public.backtest_trades t join public.backtests b on b.id = t.backtest_id
   join public.strategy_versions v on v.id = b.strategy_version_id
   where t.backtest_id = (select v from ids where k = 'run1')));
select pg_temp.expect_error('C a run labelled with another version than the row it names is refused (0021)', '23514', $s$
  insert into public.backtests (user_id, strategy_id, strategy_version_id, strategy_version, status,
    instrument, timeframe, period_start, period_end)
  values ('11111111-1111-4111-8111-111111111111', (select v from pg_temp.ids where k = 'strategy'),
          (select v from pg_temp.ids where k = 'create1'), '1.2', 'running', 'EURUSD', 'H1', '2025-01-01', '2025-06-30')
$s$);
select pg_temp.expect_error('C a run naming no version is refused (0021)', '23502', $s$
  insert into public.backtests (user_id, strategy_id, strategy_version_id, strategy_version, status,
    instrument, timeframe, period_start, period_end)
  values ('11111111-1111-4111-8111-111111111111', (select v from pg_temp.ids where k = 'strategy'),
          null, '1.0', 'running', 'EURUSD', 'H1', '2025-01-01', '2025-06-30')
$s$);

-- D. Retry idempotency.
select pg_temp.expect_true('D a retried save (same request id) returns the same version and writes nothing',
  (select (public.save_strategy_version((select v from ids where k = 'strategy'), '{"name": "ignored"}'::jsonb, 'retry',
      (select v from ids where k = 'save1'), 'aaaaaaaa-0000-4000-8000-000000000003') ->> 'version_id')::uuid
     = (select v from ids where k = 'save2'))
  and (select count(*) = 3 from public.strategy_versions where strategy_id = (select v from ids where k = 'strategy'))
  and (select name = 'Lineage' from public.strategies where id = (select v from ids where k = 'strategy')));
select pg_temp.expect_true('D a retried create returns the same strategy, no second one',
  ((public.create_strategy('{"name": "Lineage", "timeframe": "H1"}'::jsonb, 'created', null,
     'aaaaaaaa-0000-4000-8000-000000000001') ->> 'replayed')::boolean)
  and (select count(*) = 1 from public.strategies where name = 'Lineage'));
select pg_temp.expect_error('D a request id reused for a different strategy is refused', '22023', $s$
  select public.save_strategy_version('d2300000-0000-4000-8000-0000000000aa'::uuid, '{"name": "x"}'::jsonb, 'reuse',
    'd2300000-0000-4000-8000-0000000000ab'::uuid, 'aaaaaaaa-0000-4000-8000-000000000002')
$s$);
select pg_temp.expect_error('D a save without a request id is refused', '22023', $s$
  select public.save_strategy_version((select v from pg_temp.ids where k = 'strategy'), '{"name": "x"}'::jsonb, 's',
    (select v from pg_temp.ids where k = 'save2'), null)
$s$);

-- E. Stale conflict and no-op.
select pg_temp.expect_error('E a save edited from v1.1 while v1.2 is current is a conflict', 'PT409', $s$
  select public.save_strategy_version((select v from pg_temp.ids where k = 'strategy'), '{"name": "lost update"}'::jsonb,
    'stale tab', (select v from pg_temp.ids where k = 'save1'), gen_random_uuid())
$s$);
select pg_temp.expect_true('E the conflicting save wrote nothing',
  (select count(*) = 3 from public.strategy_versions where strategy_id = (select v from ids where k = 'strategy'))
  and (select name = 'Lineage' and version = '1.2' from public.strategies where id = (select v from ids where k = 'strategy')));
select pg_temp.expect_error('E a save that changes no rule is refused (no empty version)', '22023', $s$
  select public.save_strategy_version((select v from pg_temp.ids where k = 'strategy'), '{"tags": ["x"]}'::jsonb,
    'nothing', (select v from pg_temp.ids where k = 'save2'), gen_random_uuid())
$s$);

-- F. Confirmation binding.
select pg_temp.expect_true('F the v1.0 confirmation hash equals that version''s definition_md5',
  (select c.definition_md5 = v.definition_md5 from public.strategy_version_confirmations c
   join public.strategy_versions v on v.id = c.strategy_version_id where v.id = (select v from ids where k = 'create1')));
select pg_temp.expect_error('F confirming v1.2 with v1.0''s definition is refused (stale review)', '55000', $s$
  select public.confirm_strategy_version((select v from pg_temp.ids where k = 'save2'), (select definition from pg_temp.v1_def), '[]'::jsonb)
$s$);
select pg_temp.expect_error('F v1.2 does not inherit v1.0''s confirmation: its run is refused', '55000', $s$
  insert into public.backtests (user_id, strategy_id, strategy_version_id, strategy_version, status,
    instrument, timeframe, period_start, period_end)
  values ('11111111-1111-4111-8111-111111111111', (select v from pg_temp.ids where k = 'strategy'),
          (select v from pg_temp.ids where k = 'save2'), '1.2', 'running', 'EURUSD', 'H1', '2025-01-01', '2025-06-30')
$s$);

-- G. Write guards.
select pg_temp.expect_error('G a direct version insert is refused', '42501', $s$
  insert into public.strategy_versions (strategy_id, user_id, version, definition)
  values ((select v from pg_temp.ids where k = 'strategy'), '11111111-1111-4111-8111-111111111111', '9.9', '{}')
$s$);
select pg_temp.expect_error('G a client cannot label a row reconstructed', '42501', $s$
  insert into public.strategy_versions (strategy_id, user_id, version, definition, definition_source)
  values ((select v from pg_temp.ids where k = 'strategy'), '11111111-1111-4111-8111-111111111111', '9.8', '{}', 'reconstructed')
$s$);
select pg_temp.expect_error('G a direct strategy insert (no first version) is refused', '42501', $s$
  insert into public.strategies (user_id, name, timeframe) values ('11111111-1111-4111-8111-111111111111', 'bare', 'H1')
$s$);
select pg_temp.expect_error('G changing a strategy''s rules outside the save is refused', '42501', $s$
  update public.strategies set entry_conditions = '[]' where id = (select v from pg_temp.ids where k = 'strategy')
$s$);
select pg_temp.expect_error('G moving the version pointer directly is refused', '42501', $s$
  update public.strategies set version = '1.0' where id = (select v from pg_temp.ids where k = 'strategy')
$s$);
update public.strategies set status = 'archived', tags = array['kept']
where id = (select v from ids where k = 'strategy');
select pg_temp.expect_true('G status and tags still update directly (filing is not a version)',
  (select status = 'archived' and tags = array['kept'] and version = '1.2'
   from public.strategies where id = (select v from ids where k = 'strategy')));
select pg_temp.expect_error('G the 0009 save signature refuses (cannot be stale-safe)', '0A000', $s$
  select public.save_strategy_version((select v from pg_temp.ids where k = 'strategy'), '{"name": "old path"}'::jsonb, 'old')
$s$);
select pg_temp.expect_error('G create rejects keys it does not own (id, user_id, version...)', '22023', $s$
  select public.create_strategy('{"name": "x", "timeframe": "H1", "user_id": "22222222-2222-4222-8222-222222222222"}'::jsonb,
    'c', null, gen_random_uuid())
$s$);

-- I. Legacy (seeded before 0023 by the owner).
select pg_temp.expect_true('I a legacy row keeps lineage NULL (ancestry not recorded, not guessed)',
  (select lineage is null and parent_version_id is null and definition_source = 'reconstructed'
   from public.strategy_versions where id = 'd2300000-0000-4000-8000-0000000000ab'));
select public.save_strategy_version('d2300000-0000-4000-8000-0000000000aa'::uuid, '{"name": "Legacy edited"}'::jsonb,
  'first save after 0023', 'd2300000-0000-4000-8000-0000000000ab'::uuid, gen_random_uuid());
select pg_temp.expect_true('I the first save of a legacy strategy is a child of its legacy row',
  (select parent_version_id = 'd2300000-0000-4000-8000-0000000000ab' and lineage = 'child' and definition_source = 'snapshot'
       from public.strategy_versions where strategy_id = 'd2300000-0000-4000-8000-0000000000aa' and version = '1.1'));

reset role;

-- H. Tenancy (as Bob).
select set_config('request.jwt.claim.sub', :'bob', true);
select set_config('request.jwt.claims', json_build_object('sub', :'bob', 'role', 'authenticated')::text, true);
set local role authenticated;
select pg_temp.expect_error('H Bob cannot save Alice''s strategy (not found, no oracle)', 'P0002', $s$
  select public.save_strategy_version((select v from pg_temp.ids where k = 'strategy'), '{"name": "hijack"}'::jsonb, 'x',
    (select v from pg_temp.ids where k = 'save2'), gen_random_uuid())
$s$);
select pg_temp.expect_true('H Bob sees none of Alice''s versions or lineage',
  (select count(*) = 0 from public.strategy_versions where strategy_id = (select v from ids where k = 'strategy')));
select pg_temp.expect_error('H Bob cannot run Alice''s confirmed version', '23503', $s$
  insert into public.backtests (user_id, strategy_id, strategy_version_id, strategy_version, status,
    instrument, timeframe, period_start, period_end)
  values ('22222222-2222-4222-8222-222222222222', (select v from pg_temp.ids where k = 'strategy'),
          (select v from pg_temp.ids where k = 'create1'), '1.0', 'running', 'EURUSD', 'H1', '2025-01-01', '2025-06-30')
$s$);
select pg_temp.expect_true('H Bob replaying Alice''s request id creates his own strategy, never returns hers',
  (select (r ->> 'replayed')::boolean = false and (r -> 'strategy' ->> 'user_id') = '22222222-2222-4222-8222-222222222222'
   from public.create_strategy('{"name": "Bob''s", "timeframe": "H1"}'::jsonb, 'c', null,
     'aaaaaaaa-0000-4000-8000-000000000001') r));
reset role;

-- J. Cascades (owner, as the platform's account deletion would be).
select pg_temp.expect_error('J a single version cannot be deleted, even by the owner (0021)', '55000', $s$
  delete from public.strategy_versions where id = (select v from pg_temp.ids where k = 'save1')
$s$);
delete from public.strategies where id = (select v from ids where k = 'strategy');
select pg_temp.expect_true('J deleting the strategy removes the whole chain, its runs, trades and confirmations',
  (select count(*) = 0 from public.strategy_versions where strategy_id = (select v from ids where k = 'strategy'))
  and (select count(*) = 0 from public.backtests where id = (select v from ids where k = 'run1'))
  and (select count(*) = 0 from public.backtest_trades where backtest_id = (select v from ids where k = 'run1'))
  and (select count(*) = 0 from public.strategy_version_confirmations where strategy_version_id = (select v from ids where k = 'create1')));

-- K. Catalog.
select pg_temp.expect_true('K create_strategy / save (0023 form): authenticated only',
  has_function_privilege('authenticated', 'public.create_strategy(jsonb,text,jsonb,uuid)', 'EXECUTE')
  and not has_function_privilege('anon', 'public.create_strategy(jsonb,text,jsonb,uuid)', 'EXECUTE')
  and has_function_privilege('authenticated', 'public.save_strategy_version(uuid,jsonb,text,uuid,uuid,jsonb)', 'EXECUTE')
  and not has_function_privilege('anon', 'public.save_strategy_version(uuid,jsonb,text,uuid,uuid,jsonb)', 'EXECUTE'));
select pg_temp.expect_true('K the write-guard function is not callable by API roles',
  not has_function_privilege('authenticated', 'public.version_write_guard()', 'EXECUTE')
  and not has_function_privilege('anon', 'public.version_write_guard()', 'EXECUTE'));
select pg_temp.expect_true('K both write-guard triggers are present and enabled',
  (select count(*) = 2 from pg_trigger where not tgisinternal and tgenabled = 'O'
   and tgname in ('strategy_versions_write_guard', 'strategies_version_write_guard')));
-- PostgREST retries a transaction that fails with 40001 or 40P01, so an RPC that raises
-- either deliberately never answers (the 0023 stale conflict once did; found by journey I).
select pg_temp.expect_true('K no 0023 RPC raises a SQLSTATE that PostgREST retries (40001/40P01)',
  not exists (select 1 from pg_proc p where p.pronamespace = 'public'::regnamespace
              and p.proname in ('create_strategy', 'save_strategy_version', 'version_write_guard')
              and p.prosrc ~ $re$errcode\s*=\s*'40(001|P01)'$re$));

\pset footer off
\echo 'Failed checks (empty means none):'
select label, detail from results where not ok order by seq;

select ('LINEAGE FAIL: ' || count(*) filter (where not ok) || ' of ' || count(*) || ' checks failed')::uuid
from results having count(*) filter (where not ok) > 0;
select ('LINEAGE FAIL: only ' || count(*) || ' checks recorded, expected 43')::uuid
from results having count(*) <> 43;

\echo 'Version lineage tests passed.'
rollback;
