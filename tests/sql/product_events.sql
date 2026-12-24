-- ===========================================================================
-- SPR-09 / 0030: product measurement.
--   A. Off by default; cannot be switched on without the owner's three approvals.
--   B. No consent, no event. Consent is per notice version; revoking stops at once.
--   C. Events come from facts, once each; the automatic starter library is not activity.
--   D. Allow-list: free text and unlisted values are refused; clients cannot claim server facts.
--   E. KPIs: funnel, North Star (zero without approved data rights), return use, coverage.
--   F. Isolation, and measurement failing never fails the user's own write.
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
insert into public.strategies (id, user_id, name, timeframe, version) values
  ('a0280000-0000-4000-8000-0000000001ac', 'a0280000-0000-4000-8000-00000000000a', 'Starter', 'H1', '1.0');
-- A
select pg_temp.expect('A1 off by default', (select not enabled from public.product_measurement_settings));
select pg_temp.expect_error('A2 cannot be enabled without approvals', '23514', $$update public.product_measurement_settings set enabled = true, enabled_at = now()$$);
select pg_temp.expect_error('A3 one settings row only', '23505', $$insert into public.product_measurement_settings default values$$);
set local role authenticated;
select pg_temp.act_as('a0280000-0000-4000-8000-00000000000a');
select pg_temp.expect_error('A4 no consent to a notice that is not in force', '55000', $$select public.record_product_measurement_consent('granted', 'n1')$$);
reset role;
-- B
update public.product_measurement_settings set enabled = true, enabled_at = now() - interval '9 days', notice_version = 'n1', retention_days = 30, privacy_review_ref = 'TEST ONLY';
insert into public.strategy_versions (id, strategy_id, user_id, version, definition) values ('a0280000-0000-4000-8000-0000000002a0', 'a0280000-0000-4000-8000-0000000001aa', 'a0280000-0000-4000-8000-00000000000a', '0.9', '{}');
select pg_temp.expect('B1 enabled but no consent: nothing recorded', (select count(*) from public.product_events) = 0);
set local role authenticated;
select public.record_product_measurement_consent('granted', 'n1');
select pg_temp.expect('B2 status shows my choice', (select enabled and consent = 'granted' and notice_version = 'n1' from public.product_measurement_status()));
reset role;
-- C
insert into public.strategy_versions (id, strategy_id, user_id, version, definition) values ('a0280000-0000-4000-8000-0000000002aa', 'a0280000-0000-4000-8000-0000000001aa', 'a0280000-0000-4000-8000-00000000000a', '1.0', '{"name": "secret rule text"}');
insert into public.strategy_versions (id, strategy_id, user_id, version, definition, request_id, request_operation, request_md5) values ('a0280000-0000-4000-8000-0000000002ac', 'a0280000-0000-4000-8000-0000000001ac', 'a0280000-0000-4000-8000-00000000000a', '1.0', '{}', 'a0280000-0000-8000-8000-0000000000ff', 'create', md5('x'));
select pg_temp.expect('C1 one saved-version event, none for the starter library', (select count(*) from public.product_events where event = 'strategy_version_saved') = 1);
insert into public.strategy_drafts (user_id, method, title, spec) select 'a0280000-0000-4000-8000-00000000000a', m, 'd', '{}'::jsonb from (select (regexp_match(pg_get_constraintdef(oid), '''([a-z_-]+)'''))[1] m from pg_constraint where conrelid = 'public.strategy_drafts'::regclass and contype = 'c' and pg_get_constraintdef(oid) like '%method%' limit 1) x;
insert into public.strategy_version_confirmations (strategy_version_id, user_id, definition_md5) select id, user_id, definition_md5 from public.strategy_versions where id = 'a0280000-0000-4000-8000-0000000002aa';
insert into public.backtests (id, user_id, strategy_id, strategy_version, strategy_version_id, instrument, timeframe, period_start, period_end, initial_capital, risk_per_trade_pct, status, diagnostics)
values ('a0280000-0000-4000-8000-0000000003aa', 'a0280000-0000-4000-8000-00000000000a', 'a0280000-0000-4000-8000-0000000001aa', '1.0', 'a0280000-0000-4000-8000-0000000002aa', 'EUR/USD', 'H1', '2024-01-01', '2024-02-01', 12345.67, 1, 'running',
  '{"sizing": {"indicative": false}, "manifest": {"input": {"hex": "ab"}, "dataset": {"source": "Test source", "retention": "retained-on-device"}, "versions": {"costModel": "c", "fillModel": "f", "dataQuality": "d"}}}');
update public.backtests set status = 'complete' where id = 'a0280000-0000-4000-8000-0000000003aa';
select public.product_event_from_fact('a0280000-0000-4000-8000-00000000000a', 'backtest_completed', 'a0280000-0000-4000-8000-0000000003aa', '{"sizing": "contract"}');
select pg_temp.expect('C2 a replayed fact is stored once', (select count(*) from public.product_events where event = 'backtest_completed') = 1);
insert into public.journal_entries (user_id, traded_at, instrument, direction, entry_price, exit_price, outcome, session, notes)
values ('a0280000-0000-4000-8000-00000000000a', now(), 'EURUSD', 'long', 1.23456, 1.3, 'win', 'London', 'private note');
select pg_temp.expect('C3 no text, symbol, price or balance reached an event',
  not exists (select 1 from public.product_events e where to_jsonb(e)::text ~* 'secret|private|EUR|1\.23|12345'));
-- D
select pg_temp.expect_error('D1 an unlisted property is refused', '22023', $$select public.product_event_write('a0280000-0000-4000-8000-00000000000a', 'backtest_failed', gen_random_uuid(), 'server', gen_random_uuid(), '{"message": "boom"}')$$);
select pg_temp.expect_error('D2 an unlisted value is refused', '22023', $$select public.product_event_write('a0280000-0000-4000-8000-00000000000a', 'backtest_failed', gen_random_uuid(), 'server', gen_random_uuid(), '{"stage": "EUR/USD"}')$$);
set local role authenticated;
select pg_temp.expect_error('D3 a client cannot report a server fact', '22023', $$select public.record_presentation_event('backtest_completed', gen_random_uuid(), 'a0280000-0000-4000-8000-0000000003aa')$$);
select pg_temp.expect_error('D4 nor write the table', '42501', $$insert into public.product_events (event_id, event, event_version, user_id, source, environment, subject_id) values (gen_random_uuid(), 'backtest_completed', 1, 'a0280000-0000-4000-8000-00000000000a', 'server', 'x', gen_random_uuid())$$);
select pg_temp.expect('D5 a view is recorded', public.record_presentation_event('backtest_result_viewed', 'a0280000-0000-4000-8000-0000000007aa', 'a0280000-0000-4000-8000-0000000003aa'));
select pg_temp.expect('D6 and its retry is not counted again', not public.record_presentation_event('backtest_result_viewed', 'a0280000-0000-4000-8000-0000000007aa', 'a0280000-0000-4000-8000-0000000003aa'));
select pg_temp.act_as('a0280000-0000-4000-8000-00000000000b');
select pg_temp.expect_error('D7 nor about another user''s run', 'P0002', $$select public.record_presentation_event('backtest_result_viewed', gen_random_uuid(), 'a0280000-0000-4000-8000-0000000003aa')$$);
select pg_temp.expect('D8 nor see another user''s events', (select count(*) from public.product_events) = 0);
select pg_temp.expect_error('D9 nor run a KPI', '42501', $$select * from public.kpi_activation_funnel('-infinity', 'infinity')$$);
select pg_temp.act_as('a0280000-0000-4000-8000-00000000000a');
reset role;
-- E
select pg_temp.expect('E1 one person reached all five steps; the denominator is only who consented',
  (select bool_and(reached = 1 and reached_all_previous = 1 and eligible = 1 and cohort_signups = 2) and count(*) = 5
   from public.kpi_activation_funnel(now() - interval '11 days', now() - interval '9 days')));
select pg_temp.expect('E2 North Star is zero without approved data rights and a stress review',
  (select strategies = 0 from public.kpi_reproducibly_evaluated_strategies() where measure = 'reproducibly_evaluated')
  and (select strategies >= 1 from public.kpi_reproducibly_evaluated_strategies() where measure = 'missing_approved_data_rights'));
insert into public.approved_evaluation_sources values ('Test source', 'TEST ONLY', now());
select pg_temp.expect('E3 still zero: the stress review is missing', (select strategies = 0 from public.kpi_reproducibly_evaluated_strategies() where measure = 'reproducibly_evaluated'));
set local role authenticated;
select public.record_presentation_event('stress_scenario_completed', gen_random_uuid(), 'a0280000-0000-4000-8000-0000000003aa');
reset role;
select pg_temp.expect('E4 one, once every requirement is met on one run', (select strategies = 1 from public.kpi_reproducibly_evaluated_strategies() where measure = 'reproducibly_evaluated'));
select pg_temp.expect('E5 return use reports who cannot be measured yet',
  (select eligible = 1 and returned = 0 and not_yet_measurable = 0 from public.kpi_return_use(now() - interval '11 days', now() - interval '9 days', 7))
  and (select eligible = 0 and not_yet_measurable = 1 from public.kpi_return_use(now() - interval '11 days', now() - interval '9 days', 30)));
-- now() is one instant in this transaction and consent uses the wall clock: move it back.
update public.product_measurement_consents set recorded_at = now() - interval '1 day';
select pg_temp.expect('E6 a lost event is reported as missing', (select bool_and(missing = 0) from public.product_event_coverage(now() - interval '1 hour', now() + interval '1 hour') where event in ('backtest_completed', 'journal_trade_created')));
delete from public.product_events where event = 'journal_trade_created';
select pg_temp.expect('E7 ... and counted', (select missing = 1 from public.product_event_coverage(now() - interval '1 hour', now() + interval '1 hour') where event = 'journal_trade_created'));
-- F
alter table public.product_events add constraint spr09_break check (event <> 'strategy_version_saved') not valid;
insert into public.strategy_versions (strategy_id, user_id, version, definition) values ('a0280000-0000-4000-8000-0000000001aa', 'a0280000-0000-4000-8000-00000000000a', '1.1', '{}');
select pg_temp.expect('F1 a measurement failure does not fail the save', exists (select 1 from public.strategy_versions where strategy_id = 'a0280000-0000-4000-8000-0000000001aa' and version = '1.1'));
set local role authenticated;
select public.record_product_measurement_consent('revoked', 'n1');
select pg_temp.expect('F2 after revoking, nothing more is recorded', not public.record_presentation_event('backtest_result_viewed', gen_random_uuid(), 'a0280000-0000-4000-8000-0000000003aa'));
reset role;
delete from auth.users where id = 'a0280000-0000-4000-8000-00000000000a';
select pg_temp.expect('F3 events and consents go with the account', (select count(*) from public.product_events) = 0 and (select count(*) from public.product_measurement_consents) = 0);
rollback;
