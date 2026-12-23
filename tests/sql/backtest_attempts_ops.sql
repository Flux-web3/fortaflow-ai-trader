-- ===========================================================================
-- SPR-09 / 0028: backtest attempts and operational health.
--   A. Attempt lifecycle: idempotent begin, no reopening, terminal once, server-checked success.
--   B. Isolation: another user cannot see or change an attempt; direct writes are refused.
--   C. Health: definitional failures need action; an unapproved threshold never reads "ok".
-- Inside one transaction ending in ROLLBACK. Run at the latest migration.
-- ===========================================================================
begin;
create function pg_temp.act_as(p_user uuid, p_role text default 'authenticated') returns void language plpgsql as $$
begin
  perform set_config('request.jwt.claims', json_build_object('sub', p_user, 'role', p_role)::text, true);
  perform set_config('request.jwt.claim.sub', coalesce(p_user::text, ''), true);
end; $$;
create function pg_temp.expect_error(p_label text, p_state text, p_sql text) returns void language plpgsql as $$
begin
  begin
    execute p_sql;
  exception when others then
    if sqlstate <> p_state then raise exception 'FAIL: % (expected %, got % %)', p_label, p_state, sqlstate, sqlerrm; end if;
    return;
  end;
  raise exception 'FAIL: % (expected %, but it succeeded)', p_label, p_state;
end; $$;
create function pg_temp.expect(p_label text, p_ok boolean) returns void language plpgsql as $$
begin
  if p_ok is not true then raise exception 'FAIL: %', p_label; end if;
end; $$;
grant execute on all functions in schema pg_temp to public;

insert into auth.users (id, email, created_at) values
  ('a0280000-0000-4000-8000-00000000000a', 'spr09-a@example.test', now() - interval '10 days'),
  ('a0280000-0000-4000-8000-00000000000b', 'spr09-b@example.test', now() - interval '10 days') on conflict (id) do nothing;
insert into public.strategies (id, user_id, name, timeframe, version) values
  ('a0280000-0000-4000-8000-0000000001aa', 'a0280000-0000-4000-8000-00000000000a', 'A', 'H1', '1.0'),
  ('a0280000-0000-4000-8000-0000000001bb', 'a0280000-0000-4000-8000-00000000000b', 'B', 'H1', '1.0');
insert into public.strategy_versions (id, strategy_id, user_id, version, definition) values
  ('a0280000-0000-4000-8000-0000000002aa', 'a0280000-0000-4000-8000-0000000001aa', 'a0280000-0000-4000-8000-00000000000a', '1.0', '{"name": "A"}');
insert into public.strategy_version_confirmations (strategy_version_id, user_id, definition_md5)
  select id, user_id, definition_md5 from public.strategy_versions where id = 'a0280000-0000-4000-8000-0000000002aa';
insert into public.backtests (id, user_id, strategy_id, strategy_version, strategy_version_id, instrument, timeframe, period_start, period_end, initial_capital, risk_per_trade_pct, status)
values ('a0280000-0000-4000-8000-0000000003aa', 'a0280000-0000-4000-8000-00000000000a', 'a0280000-0000-4000-8000-0000000001aa', '1.0', 'a0280000-0000-4000-8000-0000000002aa', 'EUR/USD', 'H1', '2024-01-01', '2024-02-01', 10000, 1, 'running');

set local role authenticated;
select pg_temp.act_as('a0280000-0000-4000-8000-00000000000a');
-- A ------------------------------------------------------------------------
select pg_temp.expect('A1 begin accepts', public.begin_backtest_attempt('a0280000-0000-4000-8000-0000000004aa', 'H1') = 'accepted');
select pg_temp.expect('A2 the same id again changes nothing', public.begin_backtest_attempt('a0280000-0000-4000-8000-0000000004aa', 'H1') = 'accepted'
  and (select count(*) from public.backtest_attempts) = 1);
select pg_temp.expect('A3 advance runs', public.advance_backtest_attempt('a0280000-0000-4000-8000-0000000004aa', 'replay', 'yahoo', 500) = 'running');
select pg_temp.expect('A4 a late stage report does not move it back', public.advance_backtest_attempt('a0280000-0000-4000-8000-0000000004aa', 'data') = 'running'
  and (select stage from public.backtest_attempts) = 'replay');
select pg_temp.expect_error('A5 success without a completed run is refused', '55000',
  $$select public.finish_backtest_attempt('a0280000-0000-4000-8000-0000000004aa', 'succeeded', null, 'a0280000-0000-4000-8000-0000000003aa')$$);
update public.backtests set status = 'complete' where id = 'a0280000-0000-4000-8000-0000000003aa';
select pg_temp.expect('A6 success with it', public.finish_backtest_attempt('a0280000-0000-4000-8000-0000000004aa', 'succeeded', null, 'a0280000-0000-4000-8000-0000000003aa') = 'succeeded');
select pg_temp.expect('A7 finishing again the same way is a no-op', public.finish_backtest_attempt('a0280000-0000-4000-8000-0000000004aa', 'succeeded') = 'succeeded');
select pg_temp.expect_error('A8 a finished attempt cannot change outcome', '55000',
  $$select public.finish_backtest_attempt('a0280000-0000-4000-8000-0000000004aa', 'failed', 'network')$$);
select pg_temp.expect('A9 advance never reopens', public.advance_backtest_attempt('a0280000-0000-4000-8000-0000000004aa', 'save') = 'succeeded');
select public.begin_backtest_attempt('a0280000-0000-4000-8000-0000000004ab', 'M1');
select pg_temp.expect_error('A10 an unlisted reason is refused', '23514',
  $$select public.finish_backtest_attempt('a0280000-0000-4000-8000-0000000004ab', 'failed', 'my strategy text')$$);
select public.finish_backtest_attempt('a0280000-0000-4000-8000-0000000004ab', 'failed', 'provider_timeout');
select pg_temp.expect_error('A11 an invented outcome is refused', '22023',
  $$select public.finish_backtest_attempt('a0280000-0000-4000-8000-0000000004ab', 'paused')$$);
-- B ------------------------------------------------------------------------
select pg_temp.expect_error('B1 no direct insert', '42501', $$insert into public.backtest_attempts (id, user_id, timeframe) values (gen_random_uuid(), 'a0280000-0000-4000-8000-00000000000a', 'H1')$$);
select pg_temp.expect_error('B2 no direct update', '42501', $$update public.backtest_attempts set state = 'succeeded'$$);
select pg_temp.expect_error('B3 no direct delete', '42501', $$delete from public.backtest_attempts$$);
select pg_temp.act_as('a0280000-0000-4000-8000-00000000000b');
select pg_temp.expect('B4 another user sees nothing', (select count(*) from public.backtest_attempts) = 0);
select pg_temp.expect_error('B5 nor finishes it', 'P0002', $$select public.finish_backtest_attempt('a0280000-0000-4000-8000-0000000004ab', 'cancelled', 'cancelled_by_user')$$);
select pg_temp.expect_error('B6 nor claims its id', 'P0002', $$select public.begin_backtest_attempt('a0280000-0000-4000-8000-0000000004ab', 'H1')$$);
select public.begin_backtest_attempt('a0280000-0000-4000-8000-0000000004bb', 'H1');
select pg_temp.expect_error('B7 nor succeeds with another user''s run', '55000',
  $$select public.finish_backtest_attempt('a0280000-0000-4000-8000-0000000004bb', 'succeeded', null, 'a0280000-0000-4000-8000-0000000003aa')$$);
select pg_temp.expect_error('B8 no health data for a signed-in user', '42501', $$select * from public.ops_health_snapshot()$$);
select pg_temp.expect_error('B9 no outcomes either', '42501', $$select * from public.ops_backtest_outcomes(now(), now())$$);
select pg_temp.expect_error('B10 nor thresholds', '42501', $$select * from public.ops_thresholds$$);
set local role anon;
select pg_temp.expect_error('B11 anon cannot begin', '42501', $$select public.begin_backtest_attempt(gen_random_uuid(), 'H1')$$);
reset role;
-- C ------------------------------------------------------------------------
select pg_temp.expect('C1 an open attempt has no approved threshold, and says so',
  (select status = 'no_threshold' and affected = 1 from public.ops_health_snapshot() where signal = 'backtest_attempt_open'));
insert into public.ops_thresholds values ('backtest_attempt_open', interval '1 hour', null, 'test owner', 'test', now());
select pg_temp.expect('C2 within an approved limit: ok', (select status = 'ok' from public.ops_health_snapshot() where signal = 'backtest_attempt_open'));
update public.backtest_attempts set accepted_at = now() - interval '2 hours' where finished_at is null;
select pg_temp.expect('C3 beyond it: action', (select status = 'action' from public.ops_health_snapshot() where signal = 'backtest_attempt_open'));
insert into public.provider_connections (id, user_id, provider_id, label, status) values ('a0280000-0000-4000-8000-0000000005aa', 'a0280000-0000-4000-8000-00000000000a', 'binance', 'x', 'error');
insert into public.provider_sync_jobs (user_id, connection_id, status, locked_until) values ('a0280000-0000-4000-8000-00000000000a', 'a0280000-0000-4000-8000-0000000005aa', 'running', now() - interval '1 minute');
select pg_temp.expect('C4 an expired lease and a broken connection need action without any threshold',
  (select count(*) = 2 from public.ops_health_snapshot() where signal in ('sync_lease_expired', 'provider_connection_error') and status = 'action' and affected >= 1));
select pg_temp.expect('C5 outcomes are counted by reason', (select attempts = 1 and p50_ms is not null from public.ops_backtest_outcomes('-infinity', 'infinity') where reason_code = 'provider_timeout'));
select pg_temp.expect_error('C6 a threshold needs an owner', '23514', $$insert into public.ops_thresholds values ('x', interval '1 hour', null, ' ', 'y', now())$$);
rollback;
