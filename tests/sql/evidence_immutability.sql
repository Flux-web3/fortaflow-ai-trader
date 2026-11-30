-- ===========================================================================
-- Evidence immutability tests for migration 0021 (FFB-090, R-60).
--
-- WHAT IT ASSERTS
--   A. The app's own lifecycle still works through the Data API, as a signed-in
--      trader: insert a run as `running`, add its trades, finish it `complete`; a
--      second run finishing `failed`; a label written with a leading "v".
--   B. Creating a run any other way is refused: born finalized, `queued`, with no
--      version, with a version of another strategy, with a label that disagrees
--      with the version row, or with another tenant's version.
--   C. A finalized run cannot be changed by its owner over the Data API: no column
--      but `status` is updatable at all, and `status` cannot leave complete/failed.
--      A running run may only move to complete or failed.
--   D. Trades are written once: no insert into a finalized run, no update, no
--      delete; no insert into another tenant's run.
--   E. Versions are append-only: no update, no delete; a new version (direct insert
--      or save_strategy_version) still works.
--   F. Retention: the owner can delete a whole run (its trades go with it); not
--      another tenant's.
--   G. Operators (database owner, service_role) are held to immutability too: a
--      finalized run, a version and a trade cannot be updated by them either, and no
--      trade can be added to a finalized run. They may still seed rows in any state.
--   H. Deletion paths keep working: deleting a version nulls only the run's link
--      (the FK action the trigger lets through), deleting a strategy and deleting a
--      user cascade through finalized runs and their trades.
--   I. Catalog: the triggers are present and enabled; the grants are exactly as 0021
--      promises; the trigger functions are not callable by API roles.
--   J. The delete boundary, role by role (anon, authenticated, service_role, owner):
--      no role can DELETE one version or one trade, or TRUNCATE either table; the
--      targets are shown to exist before and after, so no check passes on zero rows.
--      service_role may still delete a whole run, and its trades go with it.
--
-- HOW TO RUN IT
--   psql "$DATABASE_URL" -X -v ON_ERROR_STOP=1 -f tests/sql/evidence_immutability.sql
-- against a database at 0021 (local, or staging). One transaction ending in ROLLBACK.
-- It writes before it rolls back: never against production.
-- ===========================================================================

begin;

\set alice '11111111-1111-4111-8111-111111111111'
\set bob   '22222222-2222-4222-8222-222222222222'

create temporary table results (
  seq    serial primary key,
  label  text not null,
  ok     boolean not null,
  detail text not null
);
grant select, insert on results to anon, authenticated, service_role;
grant usage on sequence results_seq_seq to anon, authenticated, service_role;

create function pg_temp.expect_error(label text, want text, stmt text)
returns void language plpgsql as $$
declare
  got text;
  msg text;
begin
  begin
    execute stmt;
    raise exception using errcode = 'PT001', message = 'succeeded (not refused)';
  exception when others then
    got := sqlstate;
    msg := sqlerrm;
  end;
  insert into pg_temp.results (label, ok, detail)
  values (label, got = want,
          case when got = 'PT001' then msg
               else format('sqlstate %s (wanted %s): %s', got, want, msg) end);
end;
$$;

create function pg_temp.expect_ok(label text, stmt text, rows int default 1)
returns void language plpgsql as $$
declare
  n int;
begin
  execute stmt;
  get diagnostics n = row_count;
  insert into pg_temp.results (label, ok, detail)
  values (label, n = rows, format('%s row(s), wanted %s', n, rows));
exception when others then
  insert into pg_temp.results (label, ok, detail)
  values (label, false, format('refused: sqlstate %s: %s', sqlstate, sqlerrm));
end;
$$;

create function pg_temp.expect_true(label text, ok boolean, detail text default '')
returns void language sql as $$
  insert into pg_temp.results (label, ok, detail) values (label, coalesce(ok, false), detail);
$$;

grant execute on function pg_temp.expect_error(text, text, text) to anon, authenticated, service_role;
grant execute on function pg_temp.expect_ok(text, text, int) to anon, authenticated, service_role;
grant execute on function pg_temp.expect_true(text, boolean, text) to anon, authenticated, service_role;

-- Saves a new version with whichever save_strategy_version this database has: the 0023
-- form (edited-from version + request id) or the 0009 form. So the suite runs at
-- 0021, 0022 and 0023.
create function pg_temp.save_version(p_strategy uuid, p_patch jsonb, p_summary text)
returns void language plpgsql as $f$
begin
  if to_regprocedure('public.create_strategy(jsonb,text,jsonb,uuid)') is not null then
    perform public.save_strategy_version(p_strategy, p_patch, p_summary,
      (select v.id from public.strategy_versions v join public.strategies s on s.id = v.strategy_id
       where s.id = p_strategy
         and public.strategy_version_label(v.version) = public.strategy_version_label(s.version)),
      gen_random_uuid(), null::jsonb);
  else
    perform public.save_strategy_version(p_strategy, p_patch, p_summary);
  end if;
end; $f$;
grant execute on function pg_temp.save_version(uuid, jsonb, text) to anon, authenticated, service_role;

-- ---------------------------------------------------------------------------
-- SEED (as the owning role)
-- ---------------------------------------------------------------------------
-- Alice: S1 with versions 1.0 (V1) and 1.1 (V2); S2 with 1.0 (V3); S3 with 1.0 (V4)
-- and a finalized run R4 on V4, used for the SET NULL path. Bob: SB with VB and a
-- finalized run RB with one trade.

insert into auth.users (id, email)
values (:'alice', 'alice@evidence.test'), (:'bob', 'bob@evidence.test')
on conflict (id) do nothing;

-- S1 is AT 1.1, its latest row (V2): a strategy's label names its current version. It
-- used to take the column default, so it claimed 1.0 while holding a 1.1 row, and the
-- pre-0023 raw bump of 'v1.0' then wrote a divergent third row 'v1.1'.
insert into public.strategies (id, user_id, name, timeframe, version) values
  ('e2100000-0000-4000-8000-000000000001', :'alice', 'S1', 'H1', '1.1')
;
insert into public.strategies (id, user_id, name, timeframe) values
  ('e2100000-0000-4000-8000-000000000002', :'alice', 'S2', 'H1'),
  ('e2100000-0000-4000-8000-000000000003', :'alice', 'S3', 'H1'),
  ('e2100000-0000-4000-8000-0000000000b1', :'bob',   'SB', 'H1');

insert into public.strategy_versions (id, strategy_id, user_id, version, definition) values
  ('e2100000-0000-4000-8000-000000000011', 'e2100000-0000-4000-8000-000000000001', :'alice', '1.0', '{"rules":"v1"}'),
  ('e2100000-0000-4000-8000-000000000012', 'e2100000-0000-4000-8000-000000000001', :'alice', '1.1', '{"rules":"v2"}'),
  ('e2100000-0000-4000-8000-000000000013', 'e2100000-0000-4000-8000-000000000002', :'alice', '1.0', '{}'),
  ('e2100000-0000-4000-8000-000000000014', 'e2100000-0000-4000-8000-000000000003', :'alice', '1.0', '{}'),
  ('e2100000-0000-4000-8000-0000000000b2', 'e2100000-0000-4000-8000-0000000000b1', :'bob',   '1.0', '{}');

-- Since 0022 an API-role backtest needs a confirmed version. Every seeded version is
-- confirmed here, as the owner, so this suite keeps testing what it tests; the
-- confirmation rules themselves are tests/sql/version_confirmation.sql.
-- Conditional, so the suite also runs on a database at 0021 (the staging runner's level).
do $$
begin
  if to_regclass('public.strategy_version_confirmations') is not null then
    insert into public.strategy_version_confirmations (strategy_version_id, user_id, definition_md5)
    select v.id, v.user_id, md5(v.definition::text) from public.strategy_versions v
    where not exists (
      select 1 from public.strategy_version_confirmations c where c.strategy_version_id = v.id
    );
  end if;
end $$;

-- Operators may seed any state (G): R4 and RB are born complete.
insert into public.backtests
  (id, user_id, strategy_id, strategy_version_id, strategy_version, instrument, timeframe,
   period_start, period_end, status, metrics)
values
  ('e2100000-0000-4000-8000-000000000024', :'alice', 'e2100000-0000-4000-8000-000000000003',
   'e2100000-0000-4000-8000-000000000014', '1.0', 'EURUSD', 'H1', '2025-01-01', '2025-06-30',
   'complete', '{"netReturnPct": 4.2}'),
  ('e2100000-0000-4000-8000-0000000000b3', :'bob', 'e2100000-0000-4000-8000-0000000000b1',
   'e2100000-0000-4000-8000-0000000000b2', '1.0', 'EURUSD', 'H1', '2025-01-01', '2025-06-30',
   'running', '{}');
insert into public.backtest_trades
  (id, backtest_id, user_id, direction, entry_price, exit_price, instrument, pnl, r_multiple, session, traded_at)
values
  ('e2100000-0000-4000-8000-0000000000b4', 'e2100000-0000-4000-8000-0000000000b3', :'bob',
   'long', 1, 1.1, 'EURUSD', 10, 1, 'London', '2025-02-01');
update public.backtests set status = 'complete' where id = 'e2100000-0000-4000-8000-0000000000b3';

-- ---------------------------------------------------------------------------
-- AS ALICE (authenticated: the browser's path)
-- ---------------------------------------------------------------------------
select set_config('request.jwt.claim.sub', :'alice', true);
select set_config('request.jwt.claims',
  json_build_object('sub', :'alice', 'role', 'authenticated')::text, true);
set local role authenticated;

select ('EVIDENCE FAIL: not authenticated as alice; auth.uid() is ' ||
  coalesce(auth.uid()::text, 'null'))::uuid
where auth.uid() is distinct from :'alice'::uuid;

-- A. The app's lifecycle, statement for statement as backtestService.run issues it.
select pg_temp.expect_ok('A insert run as running with its exact version', $s$
  insert into public.backtests (id, user_id, strategy_id, strategy_version_id, strategy_version,
    instrument, timeframe, period_start, period_end, status, metrics)
  values ('e2100000-0000-4000-8000-000000000021', '11111111-1111-4111-8111-111111111111',
    'e2100000-0000-4000-8000-000000000001', 'e2100000-0000-4000-8000-000000000012', '1.1',
    'EURUSD', 'H1', '2025-01-01', '2025-06-30', 'running', '{"netReturnPct": 12.5}')
$s$);
select pg_temp.expect_ok('A insert its trades while running', $s$
  insert into public.backtest_trades (id, backtest_id, user_id, direction, entry_price, exit_price,
    instrument, pnl, r_multiple, session, traded_at)
  values
    ('e2100000-0000-4000-8000-000000000031', 'e2100000-0000-4000-8000-000000000021',
     '11111111-1111-4111-8111-111111111111', 'long', 1, 1.2, 'EURUSD', 20, 2, 'London', '2025-03-01'),
    ('e2100000-0000-4000-8000-000000000032', 'e2100000-0000-4000-8000-000000000021',
     '11111111-1111-4111-8111-111111111111', 'short', 1.2, 1.25, 'EURUSD', -5, -0.5, 'Asia', '2025-03-02')
$s$, 2);
select pg_temp.expect_ok('A finish the run: running -> complete', $s$
  update public.backtests set status = 'complete' where id = 'e2100000-0000-4000-8000-000000000021'
$s$);
select pg_temp.expect_true('A the finished run still has both trades',
  (select count(*) = 2 from public.backtest_trades where backtest_id = 'e2100000-0000-4000-8000-000000000021'));
select pg_temp.expect_ok('A second run inserted running', $s$
  insert into public.backtests (id, user_id, strategy_id, strategy_version_id, strategy_version,
    instrument, timeframe, period_start, period_end, status)
  values ('e2100000-0000-4000-8000-000000000022', '11111111-1111-4111-8111-111111111111',
    'e2100000-0000-4000-8000-000000000001', 'e2100000-0000-4000-8000-000000000011', '1.0',
    'EURUSD', 'H1', '2025-01-01', '2025-06-30', 'running')
$s$);
select pg_temp.expect_ok('A trade into the second run', $s$
  insert into public.backtest_trades (id, backtest_id, user_id, direction, entry_price, exit_price,
    instrument, pnl, r_multiple, session, traded_at)
  values ('e2100000-0000-4000-8000-000000000033', 'e2100000-0000-4000-8000-000000000022',
    '11111111-1111-4111-8111-111111111111', 'long', 1, 0.9, 'EURUSD', -10, -1, 'London', '2025-03-03')
$s$);
select pg_temp.expect_ok('A finish the second run: running -> failed', $s$
  update public.backtests set status = 'failed' where id = 'e2100000-0000-4000-8000-000000000022'
$s$);
select pg_temp.expect_ok('A label with a leading v matches its version row', $s$
  insert into public.backtests (id, user_id, strategy_id, strategy_version_id, strategy_version,
    instrument, timeframe, period_start, period_end, status)
  values ('e2100000-0000-4000-8000-000000000023', '11111111-1111-4111-8111-111111111111',
    'e2100000-0000-4000-8000-000000000001', 'e2100000-0000-4000-8000-000000000012', 'v1.1',
    'EURUSD', 'H1', '2025-01-01', '2025-06-30', 'running')
$s$);

-- B. Creating a run any other way.
select pg_temp.expect_error('B insert born complete', '55000', $s$
  insert into public.backtests (user_id, strategy_id, strategy_version_id, strategy_version,
    instrument, timeframe, period_start, period_end, status)
  values ('11111111-1111-4111-8111-111111111111', 'e2100000-0000-4000-8000-000000000001',
    'e2100000-0000-4000-8000-000000000012', '1.1', 'EURUSD', 'H1', '2025-01-01', '2025-06-30', 'complete')
$s$);
select pg_temp.expect_error('B insert as queued (default status)', '55000', $s$
  insert into public.backtests (user_id, strategy_id, strategy_version_id, strategy_version,
    instrument, timeframe, period_start, period_end)
  values ('11111111-1111-4111-8111-111111111111', 'e2100000-0000-4000-8000-000000000001',
    'e2100000-0000-4000-8000-000000000012', '1.1', 'EURUSD', 'H1', '2025-01-01', '2025-06-30')
$s$);
select pg_temp.expect_error('B insert with no version', '23502', $s$
  insert into public.backtests (user_id, strategy_id, strategy_version_id, strategy_version,
    instrument, timeframe, period_start, period_end, status)
  values ('11111111-1111-4111-8111-111111111111', 'e2100000-0000-4000-8000-000000000001',
    null, '1.1', 'EURUSD', 'H1', '2025-01-01', '2025-06-30', 'running')
$s$);
select pg_temp.expect_error('B insert with a label that disagrees with the version row', '23514', $s$
  insert into public.backtests (user_id, strategy_id, strategy_version_id, strategy_version,
    instrument, timeframe, period_start, period_end, status)
  values ('11111111-1111-4111-8111-111111111111', 'e2100000-0000-4000-8000-000000000001',
    'e2100000-0000-4000-8000-000000000011', '1.1', 'EURUSD', 'H1', '2025-01-01', '2025-06-30', 'running')
$s$);
select pg_temp.expect_error('B insert with a version of another of her strategies', '23514', $s$
  insert into public.backtests (user_id, strategy_id, strategy_version_id, strategy_version,
    instrument, timeframe, period_start, period_end, status)
  values ('11111111-1111-4111-8111-111111111111', 'e2100000-0000-4000-8000-000000000001',
    'e2100000-0000-4000-8000-000000000013', '1.0', 'EURUSD', 'H1', '2025-01-01', '2025-06-30', 'running')
$s$);
select pg_temp.expect_error('B insert with another tenant''s version', '23503', $s$
  insert into public.backtests (user_id, strategy_id, strategy_version_id, strategy_version,
    instrument, timeframe, period_start, period_end, status)
  values ('11111111-1111-4111-8111-111111111111', 'e2100000-0000-4000-8000-000000000001',
    'e2100000-0000-4000-8000-0000000000b2', '1.0', 'EURUSD', 'H1', '2025-01-01', '2025-06-30', 'running')
$s$);

-- C. A finalized run, and a running one, over the Data API.
select pg_temp.expect_error('C update a finalized run''s metrics', '42501', $s$
  update public.backtests set metrics = '{"netReturnPct": 99}' where id = 'e2100000-0000-4000-8000-000000000021'
$s$);
select pg_temp.expect_error('C update a finalized run''s AI summary', '42501', $s$
  update public.backtests set ai_summary = 'rewritten' where id = 'e2100000-0000-4000-8000-000000000021'
$s$);
select pg_temp.expect_error('C null a finalized run''s version link', '42501', $s$
  update public.backtests set strategy_version_id = null where id = 'e2100000-0000-4000-8000-000000000021'
$s$);
select pg_temp.expect_error('C reopen a complete run', '55000', $s$
  update public.backtests set status = 'running' where id = 'e2100000-0000-4000-8000-000000000021'
$s$);
select pg_temp.expect_error('C complete -> failed', '55000', $s$
  update public.backtests set status = 'failed' where id = 'e2100000-0000-4000-8000-000000000021'
$s$);
select pg_temp.expect_error('C failed -> complete', '55000', $s$
  update public.backtests set status = 'complete' where id = 'e2100000-0000-4000-8000-000000000022'
$s$);
select pg_temp.expect_error('C running -> queued', '55000', $s$
  update public.backtests set status = 'queued' where id = 'e2100000-0000-4000-8000-000000000023'
$s$);
select pg_temp.expect_ok('C another tenant''s run is invisible to update (0 rows)', $s$
  update public.backtests set status = 'failed' where id = 'e2100000-0000-4000-8000-0000000000b3'
$s$, 0);
select pg_temp.expect_true('C finalized run unchanged after every attempt',
  (select status = 'complete' and metrics = '{"netReturnPct": 12.5}'::jsonb
          and strategy_version_id = 'e2100000-0000-4000-8000-000000000012'
   from public.backtests where id = 'e2100000-0000-4000-8000-000000000021'));

-- D. Trades.
select pg_temp.expect_error('D add a trade to a complete run', '55000', $s$
  insert into public.backtest_trades (backtest_id, user_id, direction, entry_price, exit_price,
    instrument, pnl, r_multiple, session, traded_at)
  values ('e2100000-0000-4000-8000-000000000021', '11111111-1111-4111-8111-111111111111',
    'long', 1, 2, 'EURUSD', 1000, 10, 'London', '2025-04-01')
$s$);
select pg_temp.expect_error('D add a trade to a failed run', '55000', $s$
  insert into public.backtest_trades (backtest_id, user_id, direction, entry_price, exit_price,
    instrument, pnl, r_multiple, session, traded_at)
  values ('e2100000-0000-4000-8000-000000000022', '11111111-1111-4111-8111-111111111111',
    'long', 1, 2, 'EURUSD', 1000, 10, 'London', '2025-04-01')
$s$);
select pg_temp.expect_error('D update a trade', '42501', $s$
  update public.backtest_trades set pnl = 1000 where id = 'e2100000-0000-4000-8000-000000000032'
$s$);
select pg_temp.expect_error('D delete a losing trade', '42501', $s$
  delete from public.backtest_trades where id = 'e2100000-0000-4000-8000-000000000032'
$s$);
select pg_temp.expect_error('D add a trade to another tenant''s run', '23503', $s$
  insert into public.backtest_trades (backtest_id, user_id, direction, entry_price, exit_price,
    instrument, pnl, r_multiple, session, traded_at)
  values ('e2100000-0000-4000-8000-0000000000b3', '11111111-1111-4111-8111-111111111111',
    'long', 1, 2, 'EURUSD', 1, 1, 'London', '2025-04-01')
$s$);
select pg_temp.expect_ok('D add a trade to her running run', $s$
  insert into public.backtest_trades (backtest_id, user_id, direction, entry_price, exit_price,
    instrument, pnl, r_multiple, session, traded_at)
  values ('e2100000-0000-4000-8000-000000000023', '11111111-1111-4111-8111-111111111111',
    'long', 1, 1.1, 'EURUSD', 10, 1, 'London', '2025-04-02')
$s$);
select pg_temp.expect_true('D another tenant''s trades are invisible',
  (select count(*) = 0 from public.backtest_trades where backtest_id = 'e2100000-0000-4000-8000-0000000000b3'));

-- E. Versions.
select pg_temp.expect_error('E rewrite a past version''s definition', '42501', $s$
  update public.strategy_versions set definition = '{"rules":"forged"}' where id = 'e2100000-0000-4000-8000-000000000011'
$s$);
select pg_temp.expect_error('E delete a version', '42501', $s$
  delete from public.strategy_versions where id = 'e2100000-0000-4000-8000-000000000011'
$s$);
-- Before 0023 a direct append was allowed; since 0023 versions come only from the RPCs.
select case when to_regprocedure('public.create_strategy(jsonb,text,jsonb,uuid)') is null
  then pg_temp.expect_ok('E append a version directly', $s$
    insert into public.strategy_versions (strategy_id, user_id, version, definition)
    values ('e2100000-0000-4000-8000-000000000002', '11111111-1111-4111-8111-111111111111', '1.1', '{}')
  $s$)
  else pg_temp.expect_error('E append a version directly (refused since 0023)', '42501', $s$
    insert into public.strategy_versions (strategy_id, user_id, version, definition)
    values ('e2100000-0000-4000-8000-000000000002', '11111111-1111-4111-8111-111111111111', '1.1', '{}')
  $s$)
end;
select pg_temp.expect_ok('E append a version through save_strategy_version', $s$
  select pg_temp.save_version('e2100000-0000-4000-8000-000000000001'::uuid,
    '{"name": "S1 renamed"}'::jsonb, 'renamed')
$s$);
select pg_temp.expect_true('E S1 now has three versions, the first two unchanged',
  (select count(*) = 3 from public.strategy_versions where strategy_id = 'e2100000-0000-4000-8000-000000000001')
  and (select definition = '{"rules":"v1"}'::jsonb from public.strategy_versions
       where id = 'e2100000-0000-4000-8000-000000000011'));

-- F. Retention.
select pg_temp.expect_ok('F delete her own failed run', $s$
  delete from public.backtests where id = 'e2100000-0000-4000-8000-000000000022'
$s$);
select pg_temp.expect_true('F its trade went with it',
  (select count(*) = 0 from public.backtest_trades where backtest_id = 'e2100000-0000-4000-8000-000000000022'));
select pg_temp.expect_ok('F another tenant''s run is invisible to delete (0 rows)', $s$
  delete from public.backtests where id = 'e2100000-0000-4000-8000-0000000000b3'
$s$, 0);

-- ---------------------------------------------------------------------------
-- G. Operators
-- ---------------------------------------------------------------------------
reset role;

select pg_temp.expect_error('G owner: update a finalized run', '55000', $s$
  update public.backtests set metrics = '{}' where id = 'e2100000-0000-4000-8000-000000000021'
$s$);
select pg_temp.expect_error('G owner: rewrite a version', '55000', $s$
  update public.strategy_versions set definition = '{}' where id = 'e2100000-0000-4000-8000-000000000011'
$s$);
select pg_temp.expect_error('G owner: update a trade', '55000', $s$
  update public.backtest_trades set pnl = 0 where id = 'e2100000-0000-4000-8000-000000000031'
$s$);
select pg_temp.expect_error('G owner: add a trade to a finalized run', '55000', $s$
  insert into public.backtest_trades (backtest_id, user_id, direction, entry_price, exit_price,
    instrument, pnl, r_multiple, session, traded_at)
  values ('e2100000-0000-4000-8000-000000000021', '11111111-1111-4111-8111-111111111111',
    'long', 1, 2, 'EURUSD', 1, 1, 'London', '2025-04-01')
$s$);

set local role service_role;
select pg_temp.expect_error('G service_role: update a finalized run', '55000', $s$
  update public.backtests set metrics = '{}' where id = 'e2100000-0000-4000-8000-000000000021'
$s$);
select pg_temp.expect_error('G service_role: rewrite a version', '55000', $s$
  update public.strategy_versions set definition = '{}' where id = 'e2100000-0000-4000-8000-000000000011'
$s$);
select pg_temp.expect_ok('G service_role: may still finish a stuck running run', $s$
  update public.backtests set status = 'failed' where id = 'e2100000-0000-4000-8000-000000000023'
$s$);
reset role;

-- ---------------------------------------------------------------------------
-- J. The delete boundary, role by role
-- ---------------------------------------------------------------------------
select pg_temp.expect_true('J targets exist before the attempts (no vacuous pass)',
  exists (select 1 from public.strategy_versions where id = 'e2100000-0000-4000-8000-000000000011')
  and exists (select 1 from public.backtests where id = 'e2100000-0000-4000-8000-000000000021' and status = 'complete')
  and exists (select 1 from public.backtest_trades where id = 'e2100000-0000-4000-8000-000000000031')
  and exists (select 1 from public.backtest_trades where backtest_id = 'e2100000-0000-4000-8000-000000000023'));

select set_config('request.jwt.claim.sub', '', true);
select set_config('request.jwt.claims', json_build_object('role', 'anon')::text, true);
set local role anon;
select pg_temp.expect_error('J anon: delete a version', '42501', $s$
  delete from public.strategy_versions where id = 'e2100000-0000-4000-8000-000000000011'
$s$);
select pg_temp.expect_error('J anon: delete a trade', '42501', $s$
  delete from public.backtest_trades where id = 'e2100000-0000-4000-8000-000000000031'
$s$);
select pg_temp.expect_error('J anon: truncate trades', '42501', $s$
  truncate public.backtest_trades
$s$);
select pg_temp.expect_error('J anon: update a run''s status', '42501', $s$
  update public.backtests set status = 'failed' where id = 'e2100000-0000-4000-8000-000000000021'
$s$);
reset role;

select set_config('request.jwt.claim.sub', :'alice', true);
select set_config('request.jwt.claims',
  json_build_object('sub', :'alice', 'role', 'authenticated')::text, true);
set local role authenticated;
select pg_temp.expect_error('J authenticated: truncate versions', '42501', $s$
  truncate public.strategy_versions cascade
$s$);
select pg_temp.expect_error('J authenticated: truncate trades', '42501', $s$
  truncate public.backtest_trades
$s$);
reset role;

set local role service_role;
select pg_temp.expect_error('J service_role: delete one version (strategy still exists)', '55000', $s$
  delete from public.strategy_versions where id = 'e2100000-0000-4000-8000-000000000011'
$s$);
select pg_temp.expect_error('J service_role: delete one trade (run still exists)', '55000', $s$
  delete from public.backtest_trades where id = 'e2100000-0000-4000-8000-000000000031'
$s$);
select pg_temp.expect_error('J service_role: truncate versions', '55000', $s$
  truncate public.strategy_versions cascade
$s$);
select pg_temp.expect_error('J service_role: truncate trades', '55000', $s$
  truncate public.backtest_trades
$s$);
select pg_temp.expect_ok('J service_role: delete a whole run', $s$
  delete from public.backtests where id = 'e2100000-0000-4000-8000-000000000023'
$s$);
reset role;
select pg_temp.expect_true('J the whole run''s trades went with it (cascade)',
  not exists (select 1 from public.backtest_trades where backtest_id = 'e2100000-0000-4000-8000-000000000023'));

select pg_temp.expect_error('J owner: delete one version (strategy still exists)', '55000', $s$
  delete from public.strategy_versions where id = 'e2100000-0000-4000-8000-000000000011'
$s$);
select pg_temp.expect_error('J owner: delete one trade (run still exists)', '55000', $s$
  delete from public.backtest_trades where id = 'e2100000-0000-4000-8000-000000000031'
$s$);
select pg_temp.expect_error('J owner: truncate versions', '55000', $s$
  truncate public.strategy_versions cascade
$s$);
select pg_temp.expect_error('J owner: truncate trades', '55000', $s$
  truncate public.backtest_trades
$s$);
select pg_temp.expect_true('J targets still exist after every attempt',
  exists (select 1 from public.strategy_versions where id = 'e2100000-0000-4000-8000-000000000011')
  and exists (select 1 from public.backtests where id = 'e2100000-0000-4000-8000-000000000021')
  and (select count(*) = 2 from public.backtest_trades where backtest_id = 'e2100000-0000-4000-8000-000000000021'));

-- ---------------------------------------------------------------------------
-- H. Deletion paths that must keep working (the cascades)
-- ---------------------------------------------------------------------------
-- S3's finalized run R4 points at V4. Deleting S3 removes V4 by cascade, which fires
-- the run's SET NULL action (allowed through the finalized-run trigger) and removes the
-- run by cascade; whichever order Postgres takes, the delete must succeed.
select pg_temp.expect_ok('H owner deletes strategy S3 (its version is the parent of a finalized run)', $s$
  delete from public.strategies where id = 'e2100000-0000-4000-8000-000000000003'
$s$);
select pg_temp.expect_true('H S3''s version and finalized run are gone',
  not exists (select 1 from public.strategy_versions where id = 'e2100000-0000-4000-8000-000000000014')
  and not exists (select 1 from public.backtests where id = 'e2100000-0000-4000-8000-000000000024'));

select set_config('request.jwt.claim.sub', :'alice', true);
set local role authenticated;
select pg_temp.expect_ok('H alice deletes strategy S1 (cascades through finalized runs)', $s$
  delete from public.strategies where id = 'e2100000-0000-4000-8000-000000000001'
$s$);
reset role;
select pg_temp.expect_true('H S1''s versions, runs and trades are gone',
  not exists (select 1 from public.strategy_versions where strategy_id = 'e2100000-0000-4000-8000-000000000001')
  and not exists (select 1 from public.backtests where strategy_id = 'e2100000-0000-4000-8000-000000000001')
  and not exists (select 1 from public.backtest_trades where id in
    ('e2100000-0000-4000-8000-000000000031', 'e2100000-0000-4000-8000-000000000032')));

select pg_temp.expect_ok('H delete bob''s user (cascades through his finalized run)', $s$
  delete from auth.users where id = '22222222-2222-4222-8222-222222222222'
$s$);
select pg_temp.expect_true('H bob''s run and trade are gone',
  not exists (select 1 from public.backtests where id = 'e2100000-0000-4000-8000-0000000000b3')
  and not exists (select 1 from public.backtest_trades where id = 'e2100000-0000-4000-8000-0000000000b4'));

-- ---------------------------------------------------------------------------
-- I. Catalog
-- ---------------------------------------------------------------------------
select pg_temp.expect_true('I the three triggers are present and enabled',
  (select count(*) = 3 from pg_trigger
   where tgname in ('strategy_versions_immutable', 'backtests_lifecycle', 'backtest_trades_immutable')
     and not tgisinternal and tgenabled = 'O'));
select pg_temp.expect_true('I authenticated: no UPDATE/DELETE on versions or trades',
  not has_table_privilege('authenticated', 'public.strategy_versions', 'UPDATE')
  and not has_table_privilege('authenticated', 'public.strategy_versions', 'DELETE')
  and not has_table_privilege('authenticated', 'public.backtest_trades', 'UPDATE')
  and not has_table_privilege('authenticated', 'public.backtest_trades', 'DELETE'));
select pg_temp.expect_true('I authenticated: UPDATE on backtests is status only; DELETE kept',
  has_column_privilege('authenticated', 'public.backtests', 'status', 'UPDATE')
  and not has_column_privilege('authenticated', 'public.backtests', 'metrics', 'UPDATE')
  and not has_column_privilege('authenticated', 'public.backtests', 'user_id', 'UPDATE')
  and not has_column_privilege('authenticated', 'public.backtests', 'strategy_version_id', 'UPDATE')
  and has_table_privilege('authenticated', 'public.backtests', 'DELETE'));
select pg_temp.expect_true('I anon: no write on any evidence table',
  not has_table_privilege('anon', 'public.strategy_versions', 'UPDATE')
  and not has_table_privilege('anon', 'public.backtest_trades', 'DELETE')
  and not has_column_privilege('anon', 'public.backtests', 'status', 'UPDATE'));
select pg_temp.expect_true('I trigger functions are not executable by API roles',
  to_regprocedure('public.backtests_lifecycle()') is not null
   and to_regprocedure('public.strategy_versions_immutable()') is not null
   and to_regprocedure('public.backtest_trades_immutable()') is not null
   and not coalesce(has_function_privilege('authenticated', to_regprocedure('public.backtests_lifecycle()'), 'EXECUTE'), true)
  and not coalesce(has_function_privilege('anon', to_regprocedure('public.backtests_lifecycle()'), 'EXECUTE'), true)
  and not coalesce(has_function_privilege('authenticated', to_regprocedure('public.strategy_versions_immutable()'), 'EXECUTE'), true)
  and not coalesce(has_function_privilege('authenticated', to_regprocedure('public.backtest_trades_immutable()'), 'EXECUTE'), true));
select pg_temp.expect_true('I trigger functions pin search_path',
  (select bool_and(proconfig @> array['search_path=""']) from pg_proc
   where proname in ('strategy_versions_immutable', 'backtests_lifecycle', 'backtest_trades_immutable')
     and pronamespace = 'public'::regnamespace));

-- ---------------------------------------------------------------------------
-- VERDICT
-- ---------------------------------------------------------------------------
\pset footer off
\echo 'Failed checks (empty means none):'
select label, detail from results where not ok order by seq;

select ('EVIDENCE FAIL: ' || count(*) filter (where not ok) || ' of ' || count(*) ||
        ' checks failed; see the list above')::uuid
from results
having count(*) filter (where not ok) > 0;

select ('EVIDENCE FAIL: only ' || count(*) || ' checks recorded, expected 75')::uuid
from results
having count(*) <> 75;

\echo 'Evidence immutability tests passed.'

rollback;
