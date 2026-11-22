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
--   L. Legacy version prefix (G9): a strategy at 'v1.0' whose reconstructed row is '1.0'
--      resolves, confirms, backtests, and saves canonical '1.1' with the right parent;
--      old snapshot and old run untouched; the new version resolves for a new run.
--   M. Request-id scope (G10): a request id never replays a different operation or a
--      different request; identical retries still replay.
--   N. The label rule: accepted and refused spellings; new rows canonical; constraints.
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
-- The legacy PREFIX case (G9), as a pre-0023 database really holds it: the strategy took
-- the 0001 column default 'v1.0'; 0009's backfill stored its version row as '1.0' with a
-- RECONSTRUCTED definition built from the row; no ancestry was ever recorded.
insert into public.strategies (id, user_id, name, timeframe, instruments, version,
    entry_conditions, risk) values
  ('d2300000-0000-4000-8000-0000000000ba', :'alice', 'Prefixed', 'H1', '{EUR/USD}', 'v1.0',
   '[{"id": "p", "category": "indicator", "subject": "RSI(14)", "operator": "above", "value": "55", "join": "IF"}]',
   '{"stopLoss": "20 pips", "takeProfit": "2R"}');
insert into public.strategy_versions (id, strategy_id, user_id, version, definition, definition_source)
select 'd2300000-0000-4000-8000-0000000000bb', s.id, s.user_id, '1.0', public.strategy_definition_of(s), 'reconstructed'
from public.strategies s where s.id = 'd2300000-0000-4000-8000-0000000000ba';
create temporary table prefixed_v10 as
  select definition, definition_md5 from public.strategy_versions where id = 'd2300000-0000-4000-8000-0000000000bb';
grant select on prefixed_v10 to authenticated;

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
-- A retry is the IDENTICAL request (same arguments, same id). The same id with different
-- arguments is a different request and is refused (section M).
select pg_temp.expect_true('D a retried save (identical request, same id) returns the same version and writes nothing',
  (select (public.save_strategy_version((select v from ids where k = 'strategy'), '{"risk": {"stopLoss": "25 pips", "takeProfit": "2R"}}'::jsonb,
      'wider stop', (select v from ids where k = 'save1'), 'aaaaaaaa-0000-4000-8000-000000000003') ->> 'version_id')::uuid
     = (select v from ids where k = 'save2'))
  and (select count(*) = 3 from public.strategy_versions where strategy_id = (select v from ids where k = 'strategy'))
  and (select name = 'Lineage' from public.strategies where id = (select v from ids where k = 'strategy')));
select pg_temp.expect_true('D a retried create (identical request) returns the same strategy, no second one',
  ((public.create_strategy('{"name": "Lineage", "timeframe": "H1", "instruments": ["EUR/USD"],
    "entry_conditions": [{"id": "a", "category": "indicator", "subject": "RSI(14)", "operator": "above", "value": "60", "join": "IF"}],
    "risk": {"stopLoss": "20 pips", "takeProfit": "2R"}}'::jsonb, 'created', '{"mode": "guided"}'::jsonb,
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

-- L. Legacy version prefix (G9).
select pg_temp.expect_true('L fixture is real: strategy labelled v1.0, its only row 1.0, reconstructed, no lineage',
  (select s.version = 'v1.0' and v.version = '1.0' and v.definition_source = 'reconstructed'
          and v.lineage is null and v.parent_version_id is null
   from public.strategies s join public.strategy_versions v on v.strategy_id = s.id
   where s.id = 'd2300000-0000-4000-8000-0000000000ba'));
select pg_temp.expect_true('L the label rule resolves the legacy strategy to its 1.0 row',
  (select count(*) = 1 from public.strategies s join public.strategy_versions v on v.strategy_id = s.id
   where s.id = 'd2300000-0000-4000-8000-0000000000ba'
     and public.strategy_version_label(v.version) = public.strategy_version_label(s.version)));
select public.confirm_strategy_version('d2300000-0000-4000-8000-0000000000bb'::uuid,
  (select definition from prefixed_v10), '[]'::jsonb);
select pg_temp.expect_true('L the reconstructed 1.0 row is confirmed, bound to its exact hash',
  (select c.definition_md5 = (select definition_md5 from prefixed_v10) from public.strategy_version_confirmations c
   where c.strategy_version_id = 'd2300000-0000-4000-8000-0000000000bb'));
with r as (
  insert into public.backtests (user_id, strategy_id, strategy_version_id, strategy_version, status,
    instrument, timeframe, period_start, period_end)
  values (:'alice', 'd2300000-0000-4000-8000-0000000000ba', 'd2300000-0000-4000-8000-0000000000bb', '1.0',
          'running', 'EURUSD', 'H1', '2025-01-01', '2025-06-30')
  returning id)
insert into ids select 'prefixed_run', id from r;
select pg_temp.expect_true('L a run of the legacy strategy is attributed to the exact 1.0 row',
  (select strategy_version_id = 'd2300000-0000-4000-8000-0000000000bb' and strategy_version = '1.0'
   from public.backtests where id = (select v from ids where k = 'prefixed_run')));
insert into ids select 'prefixed_save', (public.save_strategy_version('d2300000-0000-4000-8000-0000000000ba'::uuid,
  '{"entry_conditions": [{"id": "p", "category": "indicator", "subject": "RSI(14)", "operator": "above", "value": "60", "join": "IF"}]}'::jsonb,
  'raised RSI', 'd2300000-0000-4000-8000-0000000000bb'::uuid, 'bbbbbbbb-0000-4000-8000-0000000000b1') ->> 'version_id')::uuid;
select pg_temp.expect_true('L saving an edit creates canonical 1.1 (not v1.1) on both the strategy and the new row',
  (select s.version = '1.1' and v.version = '1.1'
   from public.strategies s join public.strategy_versions v on v.id = (select v from ids where k = 'prefixed_save')
   where s.id = 'd2300000-0000-4000-8000-0000000000ba'));
select pg_temp.expect_true('L the new 1.1 is a child of the legacy 1.0 row; the legacy row keeps lineage NULL',
  (select parent_version_id = 'd2300000-0000-4000-8000-0000000000bb' and lineage = 'child' and definition_source = 'snapshot'
   from public.strategy_versions where id = (select v from ids where k = 'prefixed_save'))
  and (select lineage is null and parent_version_id is null from public.strategy_versions
       where id = 'd2300000-0000-4000-8000-0000000000bb'));
select pg_temp.expect_true('L the legacy 1.0 snapshot is byte-identical and still reconstructed after the save',
  (select v.definition = p.definition and v.definition_md5 = p.definition_md5 and v.definition_source = 'reconstructed'
   from public.strategy_versions v, prefixed_v10 p where v.id = 'd2300000-0000-4000-8000-0000000000bb'));
select pg_temp.expect_true('L the old run still names the legacy 1.0 row',
  (select strategy_version_id = 'd2300000-0000-4000-8000-0000000000bb' and strategy_version = '1.0'
   from public.backtests where id = (select v from ids where k = 'prefixed_run')));
select pg_temp.expect_true('L the label rule now resolves the strategy to the new 1.1 row, exactly one',
  (select count(*) = 1 and bool_and(v.id = (select v from ids where k = 'prefixed_save'))
   from public.strategies s join public.strategy_versions v on v.strategy_id = s.id
   where s.id = 'd2300000-0000-4000-8000-0000000000ba'
     and public.strategy_version_label(v.version) = public.strategy_version_label(s.version)));
select pg_temp.expect_error('L the new 1.1 is unconfirmed, so a run of it is refused (0022)', '55000', $s$
  insert into public.backtests (user_id, strategy_id, strategy_version_id, strategy_version, status,
    instrument, timeframe, period_start, period_end)
  values ('11111111-1111-4111-8111-111111111111', 'd2300000-0000-4000-8000-0000000000ba',
          (select v from pg_temp.ids where k = 'prefixed_save'), '1.1', 'running', 'EURUSD', 'H1', '2025-01-01', '2025-06-30')
$s$);
select public.confirm_strategy_version((select v from ids where k = 'prefixed_save'),
  (select definition from public.strategy_versions where id = (select v from ids where k = 'prefixed_save')), '[]'::jsonb);
with r as (
  insert into public.backtests (user_id, strategy_id, strategy_version_id, strategy_version, status,
    instrument, timeframe, period_start, period_end)
  values (:'alice', 'd2300000-0000-4000-8000-0000000000ba', (select v from ids where k = 'prefixed_save'), '1.1',
          'running', 'EURUSD', 'H1', '2025-01-01', '2025-06-30') returning id)
insert into ids select 'prefixed_run2', id from r;
select pg_temp.expect_true('L once confirmed, a run of 1.1 is attributed to the 1.1 row',
  (select strategy_version_id = (select v from ids where k = 'prefixed_save') and strategy_version = '1.1'
   from public.backtests where id = (select v from ids where k = 'prefixed_run2')));

-- M. Request-id scope (G10).
select pg_temp.expect_error('M a save''s request id sent to create is refused, not replayed as a create', '22023', $s$
  select public.create_strategy('{"name": "Hijack", "timeframe": "H1"}'::jsonb, 'c', null,
    'aaaaaaaa-0000-4000-8000-000000000002')
$s$);
select pg_temp.expect_error('M a create''s request id sent to save (same strategy) is refused, not replayed as a save', '22023', $s$
  select public.save_strategy_version((select v from pg_temp.ids where k = 'strategy'), '{"name": "x"}'::jsonb, 'x',
    (select v from pg_temp.ids where k = 'save2'), 'aaaaaaaa-0000-4000-8000-000000000001')
$s$);
select pg_temp.expect_error('M a save retried with the same id but a DIFFERENT patch is refused', '22023', $s$
  select public.save_strategy_version('d2300000-0000-4000-8000-0000000000ba'::uuid,
    '{"entry_conditions": [{"id": "p", "category": "indicator", "subject": "RSI(14)", "operator": "above", "value": "70", "join": "IF"}]}'::jsonb,
    'raised RSI', 'd2300000-0000-4000-8000-0000000000bb'::uuid, 'bbbbbbbb-0000-4000-8000-0000000000b1')
$s$);
select pg_temp.expect_error('M a create retried with the same id but a DIFFERENT payload is refused', '22023', $s$
  select public.create_strategy('{"name": "Lineage (renamed)", "timeframe": "H1"}'::jsonb, 'created',
    '{"mode": "guided"}'::jsonb, 'aaaaaaaa-0000-4000-8000-000000000001')
$s$);
select pg_temp.expect_true('M the identical save retried replays the original version',
  (select (r ->> 'replayed')::boolean and (r ->> 'version_id')::uuid = (select v from ids where k = 'prefixed_save')
   from public.save_strategy_version('d2300000-0000-4000-8000-0000000000ba'::uuid,
     '{"entry_conditions": [{"id": "p", "category": "indicator", "subject": "RSI(14)", "operator": "above", "value": "60", "join": "IF"}]}'::jsonb,
     'raised RSI', 'd2300000-0000-4000-8000-0000000000bb'::uuid, 'bbbbbbbb-0000-4000-8000-0000000000b1') r));
select pg_temp.expect_true('M every RPC-written row records its operation and request fingerprint',
  (select bool_and(request_operation in ('create', 'save') and request_md5 is not null)
   from public.strategy_versions where request_id is not null));

-- N. The label rule.
select pg_temp.expect_true('N accepted: 1.0, 1.10, 12.3, 0.1, v1.0 -> 1.0; refused: vv1.0, V1.0, 1.01, 01.0, 1, 1.0.0, v, empty, " 1.0"',
  public.strategy_version_label('1.0') = '1.0' and public.strategy_version_label('1.10') = '1.10'
  and public.strategy_version_label('12.3') = '12.3' and public.strategy_version_label('0.1') = '0.1'
  and public.strategy_version_label('v1.0') = '1.0'
  and public.strategy_version_label('vv1.0') is null and public.strategy_version_label('V1.0') is null
  and public.strategy_version_label('1.01') is null and public.strategy_version_label('01.0') is null
  and public.strategy_version_label('1') is null and public.strategy_version_label('1.0.0') is null
  and public.strategy_version_label('v') is null and public.strategy_version_label('') is null
  and public.strategy_version_label(' 1.0') is null and public.strategy_version_label(null) is null);
select pg_temp.expect_true('N every version row this suite created through the RPCs is canonical',
  (select bool_and(public.strategy_version_label(version) = version) from public.strategy_versions where request_id is not null));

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

-- B (owner). A parent must belong to the SAME strategy: tested as an operator, who is not
-- subject to the API write guard, so only the composite FK can refuse it.
select pg_temp.expect_error('B a parent from another strategy is refused by the same-strategy FK', '23503', $s$
  insert into public.strategy_versions (strategy_id, user_id, version, definition, definition_source, lineage, parent_version_id)
  values ('d2300000-0000-4000-8000-0000000000aa', '11111111-1111-4111-8111-111111111111', '7.0', '{}', 'snapshot',
          'child', (select v from pg_temp.ids where k = 'create1'))
$s$);
select pg_temp.expect_error('B a child without a parent (or a root with one) is refused by the lineage shape', '23514', $s$
  insert into public.strategy_versions (strategy_id, user_id, version, definition, definition_source, lineage)
  values ('d2300000-0000-4000-8000-0000000000aa', '11111111-1111-4111-8111-111111111111', '7.1', '{}', 'snapshot', 'child')
$s$);

-- N (owner). The constraints hold for operators too; the next-version guard refuses.
select pg_temp.expect_error('N a version row labelled v1.0 is refused (versions are canonical)', '23514', $s$
  insert into public.strategy_versions (strategy_id, user_id, version, definition, definition_source)
  values ('d2300000-0000-4000-8000-0000000000aa', '11111111-1111-4111-8111-111111111111', 'v9.0', '{}', 'reconstructed')
$s$);
select pg_temp.expect_error('N a strategy label that is not N.N / vN.N is refused', '23514', $s$
  update public.strategies set version = 'vv1.1' where id = 'd2300000-0000-4000-8000-0000000000aa'
$s$);
select pg_temp.expect_error('N a request id without its operation and fingerprint is refused', '23514', $s$
  insert into public.strategy_versions (strategy_id, user_id, version, definition, definition_source, request_id)
  values ('d2300000-0000-4000-8000-0000000000aa', '11111111-1111-4111-8111-111111111111', '9.9', '{}', 'reconstructed', gen_random_uuid())
$s$);
select pg_temp.expect_true('N the column defaults are canonical 1.0 now',
  (select pg_get_expr(d.adbin, d.adrelid) = '''1.0''::text' from pg_attrdef d join pg_attribute a
     on a.attrelid = d.adrelid and a.attnum = d.adnum
   where d.adrelid = 'public.strategies'::regclass and a.attname = 'version')
  and (select pg_get_expr(d.adbin, d.adrelid) = '''1.0''::text' from pg_attrdef d join pg_attribute a
     on a.attrelid = d.adrelid and a.attnum = d.adnum
   where d.adrelid = 'public.backtests'::regclass and a.attname = 'strategy_version'));
-- A pre-existing row for the NEXT label (operator-made) blocks the save instead of a duplicate.
insert into public.strategy_versions (strategy_id, user_id, version, definition, definition_source)
values ('d2300000-0000-4000-8000-0000000000aa', '11111111-1111-4111-8111-111111111111', '1.2', '{"name": "operator"}', 'reconstructed');
select set_config('request.jwt.claim.sub', :'alice', true);
select set_config('request.jwt.claims', json_build_object('sub', :'alice', 'role', 'authenticated')::text, true);
set local role authenticated;
select pg_temp.expect_error('N a save whose next label already exists is refused (no second 1.2)', '55000', $s$
  select public.save_strategy_version('d2300000-0000-4000-8000-0000000000aa'::uuid, '{"name": "Legacy again"}'::jsonb, 'x',
    (select id from public.strategy_versions where strategy_id = 'd2300000-0000-4000-8000-0000000000aa' and version = '1.1'),
    gen_random_uuid())
$s$);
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
select ('LINEAGE FAIL: only ' || count(*) || ' checks recorded, expected 69')::uuid
from results having count(*) <> 69;

\echo 'Version lineage tests passed.'
rollback;
