-- ===========================================================================
-- Tests for migration 0027 (SPR-08: FFB-014..017).
--
--   A  trade times: derivation, DST gaps and repeats refused, zones validated
--   B  attribution: same user, same strategy, confirmed at or before entry; every write
--      path (authenticated, service_role); the foreign keys on their own; cascades
--   C  provenance cannot change; import provenance only through the RPC
--   D  journal_entry_events: written by trigger only, append-only, retained after entry
--      deletion, removed with the account
--   E  import_journal_batch: identity across re-imports, renamed and reordered files,
--      identical rows, overlapping exports, changed columns, tickets, decisions,
--      attribution, atomicity and limits
--   F  catalog: RLS, privileges, triggers
--
-- Run from the repository root against a local database at 0027 (stack.sh test does).
-- One transaction ending in ROLLBACK.
-- ===========================================================================
begin;

\set alice 'a0270000-0000-4000-8000-00000000000a'
\set bob   'a0270000-0000-4000-8000-00000000000b'

create temporary table results (seq serial primary key, label text not null, ok boolean not null, detail text not null);
create temporary table out (label text primary key, res jsonb);
grant select, insert, update on results, out to anon, authenticated, service_role;
grant usage on sequence results_seq_seq to anon, authenticated, service_role;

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

create function pg_temp.expect_ok(label text, stmt text, rows int default 1)
returns void language plpgsql as $$
declare n int;
begin
  execute stmt;
  get diagnostics n = row_count;
  insert into pg_temp.results (label, ok, detail) values (label, n = rows, format('%s row(s), wanted %s', n, rows));
exception when others then
  insert into pg_temp.results (label, ok, detail) values (label, false, format('refused: sqlstate %s: %s', sqlstate, sqlerrm));
end; $$;

create function pg_temp.expect_true(label text, ok boolean, detail text default '')
returns void language sql as $$
  insert into pg_temp.results (label, ok, detail) values (label, coalesce(ok, false), detail);
$$;

-- One import row. cells is the raw line; entered/exited are wall-clock text.
create function pg_temp.r(n int, cells text[], instrument text, dir text, entry numeric, exit numeric, pnl numeric,
                          entered text, exited text default null, decision text default null, stop numeric default null)
returns jsonb language sql as $$
  select jsonb_strip_nulls(jsonb_build_object(
    'row_number', n, 'cells', to_jsonb(cells), 'decision', decision,
    'entry', jsonb_build_object('instrument', instrument, 'direction', dir, 'entry_price', entry,
      'exit_price', exit, 'pnl', pnl, 'session', 'London', 'entered_local', entered,
      'exited_local', exited, 'stop_price', stop)));
$$;

-- Runs the RPC and keeps its result under a label.
create function pg_temp.imp(p_label text, batch jsonb, rows jsonb, do_commit boolean)
returns void language plpgsql as $$
begin
  insert into pg_temp.out as o values (p_label, public.import_journal_batch(batch, rows, do_commit))
  on conflict on constraint out_pkey do update set res = excluded.res;
end; $$;

create function pg_temp.dispositions(label text) returns text language sql as $$
  select string_agg(x ->> 'disposition', ',' order by (x ->> 'row_number')::int)
  from pg_temp.out o, jsonb_array_elements(o.res -> 'rows') x where o.label = $1;
$$;

grant execute on all functions in schema pg_temp to anon, authenticated, service_role;

-- ---------------------------------------------------------------------------
-- SEED (owner)
-- ---------------------------------------------------------------------------
insert into auth.users (id, email) values (:'alice', 'alice@attrib.test'), (:'bob', 'bob@attrib.test')
on conflict (id) do nothing;

insert into public.strategies (id, user_id, name, timeframe, version) values
  ('a0270000-0000-4000-8000-000000000101', :'alice', 'S1', 'H1', '1.0'),
  ('a0270000-0000-4000-8000-000000000102', :'alice', 'S2', 'H1', '1.0'),
  ('a0270000-0000-4000-8000-000000000103', :'alice', 'S3', 'H1', '1.0'),
  ('a0270000-0000-4000-8000-0000000001b1', :'bob',   'SB', 'H1', '1.0');

insert into public.strategy_versions (id, strategy_id, user_id, version, definition) values
  -- V1: confirmed 2024-01-10 12:00 UTC
  ('a0270000-0000-4000-8000-000000000201', 'a0270000-0000-4000-8000-000000000101', :'alice', '1.0', '{"name": "S1"}'),
  -- V1u: never confirmed
  ('a0270000-0000-4000-8000-000000000202', 'a0270000-0000-4000-8000-000000000101', :'alice', '1.1', '{"name": "S1 b"}'),
  -- V1m: confirmation bound to a different definition hash
  ('a0270000-0000-4000-8000-000000000203', 'a0270000-0000-4000-8000-000000000101', :'alice', '1.2', '{"name": "S1 c"}'),
  -- V2: S2, confirmed
  ('a0270000-0000-4000-8000-000000000204', 'a0270000-0000-4000-8000-000000000102', :'alice', '1.0', '{"name": "S2"}'),
  -- V3: S3, confirmed (deleted with its strategy in B)
  ('a0270000-0000-4000-8000-000000000205', 'a0270000-0000-4000-8000-000000000103', :'alice', '1.0', '{"name": "S3"}'),
  -- VB: Bob's, confirmed
  ('a0270000-0000-4000-8000-0000000002b1', 'a0270000-0000-4000-8000-0000000001b1', :'bob', '1.0', '{"name": "SB"}');

insert into public.strategy_version_confirmations (strategy_version_id, user_id, definition_md5, confirmed_at)
select v.id, v.user_id,
       case when v.id = 'a0270000-0000-4000-8000-000000000203' then md5('something else') else v.definition_md5 end,
       timestamptz '2024-01-10 12:00:00+00'
from public.strategy_versions v
where v.id in ('a0270000-0000-4000-8000-000000000201', 'a0270000-0000-4000-8000-000000000203',
               'a0270000-0000-4000-8000-000000000204', 'a0270000-0000-4000-8000-000000000205',
               'a0270000-0000-4000-8000-0000000002b1');

-- Bob's own trade, for the cross-tenant and account-deletion checks.
insert into public.journal_entries (id, user_id, strategy_id, traded_at, instrument, direction, entry_price,
  exit_price, outcome, session, entered_local, time_zone_kind, time_zone, strategy_version_id)
values ('a0270000-0000-4000-8000-0000000003b1', :'bob', 'a0270000-0000-4000-8000-0000000001b1', now(), 'EURUSD',
  'long', 1.1, 1.2, 'win', 'London', '2024-02-01 10:00', 'utc', 'UTC', 'a0270000-0000-4000-8000-0000000002b1');

-- Bob creates, corrects and deletes an entry: 3 events remain under its id (used in D8).
insert into public.journal_entries (id, user_id, traded_at, instrument, direction, entry_price, exit_price, outcome, session)
values ('a0270000-0000-4000-8000-0000000003b2', :'bob', now(), 'EURUSD', 'long', 1.1, 1.2, 'win', 'London');
update public.journal_entries set notes = 'x' where id = 'a0270000-0000-4000-8000-0000000003b2';
delete from public.journal_entries where id = 'a0270000-0000-4000-8000-0000000003b2';

-- Probe for the canonical row hash, shared with tests/journalAttribution/fingerprint.test.ts.
select pg_temp.expect_true('E0 row hash and fingerprint match the vectors shared with fingerprint.test.ts',
  public.journal_row_source_hash(array['1001', ' EURUSD ', E'buy\r', '']) = '4a7947835841d7330d5124f3a6a694da35e3b7a4499c619a5f3f96b4e9c90323'
  and public.journal_row_source_hash(array['é', 'a"b']) = 'c85606eb3e126d7847bf8a144ad460801126765d8111d2c542128bc9fc8e7775'
  and public.journal_import_fingerprint('row|demo 1|abc', 2, null) = 'b7a5fb5e07098824d5fbc5b31cdc4493103ce23250e6fe37271af1a00ad86f59'
  and public.journal_import_fingerprint('ticket|mt5 123|t1', 1, 'b1') = 'e22f1e25c2ee013a67afa1e9b006984f0375c9aa6ca797061faf6a726493b62f');

-- ---------------------------------------------------------------------------
-- AS ALICE
-- ---------------------------------------------------------------------------
select set_config('request.jwt.claim.sub', :'alice', true);
select set_config('request.jwt.claims', json_build_object('sub', :'alice', 'role', 'authenticated')::text, true);
set local role authenticated;

-- A. Times -------------------------------------------------------------------
select pg_temp.expect_ok('A1 entry in Europe/London (BST) is stored', $s$
  insert into public.journal_entries (id, user_id, traded_at, instrument, direction, entry_price, exit_price,
    outcome, session, entered_local, exited_local, time_zone_kind, time_zone)
  values ('a0270000-0000-4000-8000-000000000301', 'a0270000-0000-4000-8000-00000000000a', '1999-01-01', 'EURUSD',
    'long', 1.1, 1.2, 'win', 'London', '2024-06-03 09:30', '2024-06-03 15:45', 'iana', 'Europe/London')
$s$);
select pg_temp.expect_true('A1 entered_at, exited_at and traded_at are derived (BST = UTC+1)',
  (select entered_at = '2024-06-03 08:30+00' and exited_at = '2024-06-03 14:45+00' and traded_at = exited_at
     and entered_offset_seconds = 3600 and exited_offset_seconds = 3600
   from public.journal_entries where id = 'a0270000-0000-4000-8000-000000000301'));
select pg_temp.expect_error('A2 a local time in the spring-forward gap is refused', '22007', $s$
  insert into public.journal_entries (user_id, traded_at, instrument, direction, entry_price, exit_price, outcome,
    session, entered_local, time_zone_kind, time_zone)
  values ('a0270000-0000-4000-8000-00000000000a', now(), 'EURUSD', 'long', 1.1, 1.2, 'win', 'London',
    '2024-03-31 01:30', 'iana', 'Europe/London')
$s$);
select pg_temp.expect_error('A3 a local time in the repeated fall-back hour is refused', '22007', $s$
  insert into public.journal_entries (user_id, traded_at, instrument, direction, entry_price, exit_price, outcome,
    session, entered_local, time_zone_kind, time_zone)
  values ('a0270000-0000-4000-8000-00000000000a', now(), 'EURUSD', 'long', 1.1, 1.2, 'win', 'London',
    '2024-11-03 01:30', 'iana', 'America/New_York')
$s$);
select pg_temp.expect_true('A3 the boundary instants either side of both transitions resolve uniquely',
  (select bool_and(problem is null) from (values
     ('2024-03-31 00:59:59'::timestamp), ('2024-03-31 02:00'), ('2024-10-27 00:59:59'), ('2024-10-27 02:00')) v(l)
   cross join lateral public.journal_resolve_local_time(l, 'iana', 'Europe/London', null)));
select pg_temp.expect_true('A3 half-hour DST (Lord Howe) gap and repeat are both detected',
  (select string_agg(problem, ',' order by l) from (values ('2024-10-06 02:15'::timestamp), ('2024-04-07 01:45')) v(l)
   cross join lateral public.journal_resolve_local_time(l, 'iana', 'Australia/Lord_Howe', null))
  = 'local-time-ambiguous,local-time-nonexistent');
select pg_temp.expect_true('A3 a skipped calendar day (Pacific/Apia 2011-12-30) is nonexistent',
  (select problem from public.journal_resolve_local_time('2011-12-30 10:00', 'iana', 'Pacific/Apia', null))
  = 'local-time-nonexistent');
select pg_temp.expect_ok('A4 a fixed offset is applied with the right sign', $s$
  insert into public.journal_entries (id, user_id, traded_at, instrument, direction, entry_price, exit_price,
    outcome, session, entered_local, time_zone_kind, time_zone)
  values ('a0270000-0000-4000-8000-000000000302', 'a0270000-0000-4000-8000-00000000000a', now(), 'EURUSD',
    'long', 1.1, 1.2, 'win', 'London', '2024-06-03 12:00', 'fixed-offset', '+03:00')
$s$);
select pg_temp.expect_true('A4 12:00 at +03:00 is 09:00 UTC',
  (select entered_at = '2024-06-03 09:00+00' from public.journal_entries where id = 'a0270000-0000-4000-8000-000000000302'));
select pg_temp.expect_error('A5 a POSIX-style offset string is not an offset', '22007', $s$
  insert into public.journal_entries (user_id, traded_at, instrument, direction, entry_price, exit_price, outcome,
    session, entered_local, time_zone_kind, time_zone)
  values ('a0270000-0000-4000-8000-00000000000a', now(), 'EURUSD', 'long', 1.1, 1.2, 'win', 'London',
    '2024-06-03 12:00', 'fixed-offset', 'UTC+3')
$s$);
select pg_temp.expect_error('A6 an Etc/ zone (inverted sign) is refused', '22007', $s$
  insert into public.journal_entries (user_id, traded_at, instrument, direction, entry_price, exit_price, outcome,
    session, entered_local, time_zone_kind, time_zone)
  values ('a0270000-0000-4000-8000-00000000000a', now(), 'EURUSD', 'long', 1.1, 1.2, 'win', 'London',
    '2024-06-03 12:00', 'iana', 'Etc/GMT+3')
$s$);
select pg_temp.expect_error('A7 a wall-clock time without a zone is refused', '22023', $s$
  insert into public.journal_entries (user_id, traded_at, instrument, direction, entry_price, exit_price, outcome,
    session, entered_local)
  values ('a0270000-0000-4000-8000-00000000000a', now(), 'EURUSD', 'long', 1.1, 1.2, 'win', 'London', '2024-06-03 12:00')
$s$);
select pg_temp.expect_error('A8 entered_at cannot be written directly', '22023', $s$
  insert into public.journal_entries (user_id, traded_at, instrument, direction, entry_price, exit_price, outcome,
    session, entered_at)
  values ('a0270000-0000-4000-8000-00000000000a', now(), 'EURUSD', 'long', 1.1, 1.2, 'win', 'London', now())
$s$);
select pg_temp.expect_ok('A9 a client-sent entered_at is replaced by the derived value', $s$
  update public.journal_entries set entered_at = '2030-01-01+00'
  where id = 'a0270000-0000-4000-8000-000000000302'
$s$);
select pg_temp.expect_true('A9 still derived',
  (select entered_at = '2024-06-03 09:00+00' from public.journal_entries where id = 'a0270000-0000-4000-8000-000000000302'));
select pg_temp.expect_error('A10 an exit before the entry is refused', '23514', $s$
  insert into public.journal_entries (user_id, traded_at, instrument, direction, entry_price, exit_price, outcome,
    session, entered_local, exited_local, time_zone_kind, time_zone)
  values ('a0270000-0000-4000-8000-00000000000a', now(), 'EURUSD', 'long', 1.1, 1.2, 'win', 'London',
    '2024-06-03 12:00', '2024-06-03 11:00', 'utc', 'UTC')
$s$);
select pg_temp.expect_error('A11 a stop on the profit side of entry is refused', '23514', $s$
  insert into public.journal_entries (user_id, traded_at, instrument, direction, entry_price, exit_price, outcome,
    session, stop_price)
  values ('a0270000-0000-4000-8000-00000000000a', now(), 'EURUSD', 'short', 1.1, 1.0, 'win', 'London', 1.05)
$s$);
select pg_temp.expect_error('A11 actual risk must be above 0 and at most 100', '23514', $s$
  insert into public.journal_entries (user_id, traded_at, instrument, direction, entry_price, exit_price, outcome,
    session, actual_risk_pct)
  values ('a0270000-0000-4000-8000-00000000000a', now(), 'EURUSD', 'long', 1.1, 1.2, 'win', 'London', 0)
$s$);

-- B. Attribution ----------------------------------------------------------------
select pg_temp.expect_ok('B1 a confirmed version of the same strategy, entered after confirmation', $s$
  insert into public.journal_entries (id, user_id, strategy_id, strategy_version_id, traded_at, instrument, direction,
    entry_price, exit_price, outcome, session, entered_local, time_zone_kind, time_zone)
  values ('a0270000-0000-4000-8000-000000000311', 'a0270000-0000-4000-8000-00000000000a',
    'a0270000-0000-4000-8000-000000000101', 'a0270000-0000-4000-8000-000000000201', now(), 'EURUSD', 'long',
    1.1, 1.2, 'win', 'London', '2024-01-10 13:00', 'utc', 'UTC')
$s$);
select pg_temp.expect_ok('B2 entered exactly at confirmed_at is accepted', $s$
  insert into public.journal_entries (user_id, strategy_id, strategy_version_id, traded_at, instrument, direction,
    entry_price, exit_price, outcome, session, entered_local, time_zone_kind, time_zone)
  values ('a0270000-0000-4000-8000-00000000000a', 'a0270000-0000-4000-8000-000000000101',
    'a0270000-0000-4000-8000-000000000201', now(), 'EURUSD', 'long', 1.1, 1.2, 'win', 'London',
    '2024-01-10 12:00', 'utc', 'UTC')
$s$);
select pg_temp.expect_error('B3 entered one second before confirmation is refused', '55000', $s$
  insert into public.journal_entries (user_id, strategy_id, strategy_version_id, traded_at, instrument, direction,
    entry_price, exit_price, outcome, session, entered_local, time_zone_kind, time_zone)
  values ('a0270000-0000-4000-8000-00000000000a', 'a0270000-0000-4000-8000-000000000101',
    'a0270000-0000-4000-8000-000000000201', now(), 'EURUSD', 'long', 1.1, 1.2, 'win', 'London',
    '2024-01-10 11:59:59', 'utc', 'UTC')
$s$);
select pg_temp.expect_error('B3 the comparison uses the derived UTC instant (14:30 at +03:00 is 11:30 UTC)', '55000', $s$
  insert into public.journal_entries (user_id, strategy_id, strategy_version_id, traded_at, instrument, direction,
    entry_price, exit_price, outcome, session, entered_local, time_zone_kind, time_zone)
  values ('a0270000-0000-4000-8000-00000000000a', 'a0270000-0000-4000-8000-000000000101',
    'a0270000-0000-4000-8000-000000000201', now(), 'EURUSD', 'long', 1.1, 1.2, 'win', 'London',
    '2024-01-10 14:30', 'fixed-offset', '+03:00')
$s$);
select pg_temp.expect_error('B4 another user''s version is refused', '55000', $s$
  insert into public.journal_entries (user_id, strategy_id, strategy_version_id, traded_at, instrument, direction,
    entry_price, exit_price, outcome, session, entered_local, time_zone_kind, time_zone)
  values ('a0270000-0000-4000-8000-00000000000a', 'a0270000-0000-4000-8000-000000000101',
    'a0270000-0000-4000-8000-0000000002b1', now(), 'EURUSD', 'long', 1.1, 1.2, 'win', 'London',
    '2024-02-10 12:00', 'utc', 'UTC')
$s$);
select pg_temp.expect_error('B5 a version of another of the user''s strategies is refused', '55000', $s$
  insert into public.journal_entries (user_id, strategy_id, strategy_version_id, traded_at, instrument, direction,
    entry_price, exit_price, outcome, session, entered_local, time_zone_kind, time_zone)
  values ('a0270000-0000-4000-8000-00000000000a', 'a0270000-0000-4000-8000-000000000102',
    'a0270000-0000-4000-8000-000000000201', now(), 'EURUSD', 'long', 1.1, 1.2, 'win', 'London',
    '2024-02-10 12:00', 'utc', 'UTC')
$s$);
select pg_temp.expect_error('B6 a version without its strategy is refused', '55000', $s$
  insert into public.journal_entries (user_id, strategy_version_id, traded_at, instrument, direction,
    entry_price, exit_price, outcome, session, entered_local, time_zone_kind, time_zone)
  values ('a0270000-0000-4000-8000-00000000000a', 'a0270000-0000-4000-8000-000000000201', now(), 'EURUSD',
    'long', 1.1, 1.2, 'win', 'London', '2024-02-10 12:00', 'utc', 'UTC')
$s$);
select pg_temp.expect_error('B7 an unconfirmed version is refused', '55000', $s$
  insert into public.journal_entries (user_id, strategy_id, strategy_version_id, traded_at, instrument, direction,
    entry_price, exit_price, outcome, session, entered_local, time_zone_kind, time_zone)
  values ('a0270000-0000-4000-8000-00000000000a', 'a0270000-0000-4000-8000-000000000101',
    'a0270000-0000-4000-8000-000000000202', now(), 'EURUSD', 'long', 1.1, 1.2, 'win', 'London',
    '2024-02-10 12:00', 'utc', 'UTC')
$s$);
select pg_temp.expect_error('B8 a confirmation of a different definition is refused', '55000', $s$
  insert into public.journal_entries (user_id, strategy_id, strategy_version_id, traded_at, instrument, direction,
    entry_price, exit_price, outcome, session, entered_local, time_zone_kind, time_zone)
  values ('a0270000-0000-4000-8000-00000000000a', 'a0270000-0000-4000-8000-000000000101',
    'a0270000-0000-4000-8000-000000000203', now(), 'EURUSD', 'long', 1.1, 1.2, 'win', 'London',
    '2024-02-10 12:00', 'utc', 'UTC')
$s$);
select pg_temp.expect_error('B9 no entry time (exit only) cannot be attributed', '55000', $s$
  insert into public.journal_entries (user_id, strategy_id, strategy_version_id, traded_at, instrument, direction,
    entry_price, exit_price, outcome, session, exited_local, time_zone_kind, time_zone)
  values ('a0270000-0000-4000-8000-00000000000a', 'a0270000-0000-4000-8000-000000000101',
    'a0270000-0000-4000-8000-000000000201', now(), 'EURUSD', 'long', 1.1, 1.2, 'win', 'London',
    '2024-02-10 12:00', 'utc', 'UTC')
$s$);
select pg_temp.expect_error('B9 a legacy trade (no times at all) cannot be attributed', '55000', $s$
  insert into public.journal_entries (user_id, strategy_id, strategy_version_id, traded_at, instrument, direction,
    entry_price, exit_price, outcome, session)
  values ('a0270000-0000-4000-8000-00000000000a', 'a0270000-0000-4000-8000-000000000101',
    'a0270000-0000-4000-8000-000000000201', now(), 'EURUSD', 'long', 1.1, 1.2, 'win', 'London')
$s$);
select pg_temp.expect_error('B10 a correction moving the entry before confirmation is refused', '55000', $s$
  update public.journal_entries set entered_local = '2024-01-09 13:00'
  where id = 'a0270000-0000-4000-8000-000000000311'
$s$);
select pg_temp.expect_ok('B11 attributing an existing unattributed trade afterwards (UPDATE path)', $s$
  update public.journal_entries set strategy_id = 'a0270000-0000-4000-8000-000000000101',
    strategy_version_id = 'a0270000-0000-4000-8000-000000000201'
  where id = 'a0270000-0000-4000-8000-000000000301'
$s$);
select pg_temp.expect_ok('B12 reattributing to S2''s version together with S2', $s$
  update public.journal_entries set strategy_id = 'a0270000-0000-4000-8000-000000000102',
    strategy_version_id = 'a0270000-0000-4000-8000-000000000204'
  where id = 'a0270000-0000-4000-8000-000000000301'
$s$);
select pg_temp.expect_ok('B13 clearing the attribution', $s$
  update public.journal_entries set strategy_version_id = null
  where id = 'a0270000-0000-4000-8000-000000000301'
$s$);
-- Trade on S3, then delete S3: its versions cascade and the attribution must go cleanly.
select pg_temp.expect_ok('B14 a trade attributed to S3', $s$
  insert into public.journal_entries (id, user_id, strategy_id, strategy_version_id, traded_at, instrument, direction,
    entry_price, exit_price, outcome, session, entered_local, time_zone_kind, time_zone)
  values ('a0270000-0000-4000-8000-000000000313', 'a0270000-0000-4000-8000-00000000000a',
    'a0270000-0000-4000-8000-000000000103', 'a0270000-0000-4000-8000-000000000205', now(), 'EURUSD', 'long',
    1.1, 1.2, 'win', 'London', '2024-03-10 13:00', 'utc', 'UTC')
$s$);
select pg_temp.expect_ok('B14 deleting S3 succeeds', $s$
  delete from public.strategies where id = 'a0270000-0000-4000-8000-000000000103'
$s$);
select pg_temp.expect_true('B14 the trade survives, unattributed, with its times',
  (select strategy_id is null and strategy_version_id is null and entered_at = '2024-03-10 13:00+00'
   from public.journal_entries where id = 'a0270000-0000-4000-8000-000000000313'));
select pg_temp.expect_true('B14 an unattributed event records why',
  (select reason from public.journal_entry_events
   where entry_id = 'a0270000-0000-4000-8000-000000000313' and event_type = 'unattributed') = 'strategy-deleted');

-- B10. Another user's id and an id that does not exist are indistinguishable ------------
-- VB (…2b1) is Bob's confirmed version; …9999 does not exist. The whole answer is compared:
-- the full JSON of the RPC, or sqlstate + message + detail + hint of a refusal.
create function pg_temp.refusal(stmt text) returns jsonb language plpgsql as $$
declare v_detail text; v_hint text;
begin
  execute stmt;
  return jsonb_build_object('state', 'succeeded');
exception when others then
  get stacked diagnostics v_detail = pg_exception_detail, v_hint = pg_exception_hint;
  return jsonb_build_object('state', sqlstate, 'message', sqlerrm, 'detail', v_detail, 'hint', v_hint);
end; $$;
-- One import naming p_version, run in a subtransaction that is always undone. The ids the
-- database generates are removed; everything else is returned.
create function pg_temp.probe_import(p_strategy text, p_version text, p_entered text, p_commit boolean)
returns jsonb language plpgsql as $$
declare v jsonb;
begin
  begin
    v := public.import_journal_batch(jsonb_build_object('file_sha256', repeat('b', 64), 'file_name', 'p.csv',
      'byte_size', 10, 'account_label', 'Probe', 'mapping', '{}'::jsonb, 'date_order', 'year-first',
      'time_zone_kind', 'utc', 'time_zone', 'UTC', 'strategy_id', p_strategy, 'strategy_version_id', p_version),
      jsonb_build_array(
        pg_temp.r(2, array['p1'], 'EURUSD', 'long', 1.1, 1.2, 1, p_entered, '2024-02-10 15:00'),
        pg_temp.r(3, array['p2'], 'EURUSD', 'long', 1.1, 1.2, 2, '2024-01-01 09:00', '2024-02-10 15:00')),
      p_commit);
    raise exception using errcode = 'PT002';
  exception when sqlstate 'PT002' then null;
  end;
  return (v - 'batch_id') || jsonb_build_object('rows',
    (select jsonb_agg(x - 'entry_id' order by (x ->> 'row_number')::int) from jsonb_array_elements(v -> 'rows') x));
end; $$;
\set own_strategy 'a0270000-0000-4000-8000-000000000101'
\set bob_strategy 'a0270000-0000-4000-8000-0000000001b1'
\set bob_version  'a0270000-0000-4000-8000-0000000002b1'
\set no_such      'a0270000-0000-4000-8000-000000009999'

select pg_temp.expect_true('B10 import preview: identical answer, attribution version-not-found',
  a = b and a ->> 'status' = 'preview'
  and (select bool_and(x ->> 'attribution' = 'version-not-found') from jsonb_array_elements(a -> 'rows') x), a::text)
from (select pg_temp.probe_import(:'own_strategy', :'bob_version', '2024-02-10 12:00', false) a,
             pg_temp.probe_import(:'own_strategy', :'no_such', '2024-02-10 12:00', false) b) t;
select pg_temp.expect_true('B10 import preview without an entry time: identical answer',
  a = b and a -> 'rows' -> 0 ->> 'attribution' = 'version-not-found', a::text)
from (select pg_temp.probe_import(:'own_strategy', :'bob_version', null, false) a,
             pg_temp.probe_import(:'own_strategy', :'no_such', null, false) b) t;
select pg_temp.expect_true('B10 import commit: identical answer, imported unattributed',
  a = b and a ->> 'status' = 'committed'
  and (select bool_and(x ->> 'attribution' = 'version-not-found' and x ->> 'disposition' = 'imported')
       from jsonb_array_elements(a -> 'rows') x), a::text)
from (select pg_temp.probe_import(:'own_strategy', :'bob_version', '2024-02-10 12:00', true) a,
             pg_temp.probe_import(:'own_strategy', :'no_such', '2024-02-10 12:00', true) b) t;
select pg_temp.expect_true('B10 control: the same probe with the user''s own version is attributed',
  pg_temp.probe_import(:'own_strategy', 'a0270000-0000-4000-8000-000000000201', '2024-02-10 12:00', false)
    -> 'rows' -> 0 ->> 'attribution' = 'attributed');
select pg_temp.expect_true('B10 import naming another user''s strategy: identical refusal',
  a = b and a ->> 'state' = '42501', a::text)
from (select pg_temp.refusal(format('select pg_temp.probe_import(%L, %L, %L, true)', :'bob_strategy', :'bob_version', '2024-02-10 12:00')) a,
             pg_temp.refusal(format('select pg_temp.probe_import(%L, %L, %L, true)', :'no_such', :'no_such', '2024-02-10 12:00')) b) t;
create function pg_temp.probe_insert(p_strategy text, p_version text) returns jsonb language sql as $$
  select pg_temp.refusal(format('insert into public.journal_entries (user_id, strategy_id, strategy_version_id, traded_at,
    instrument, direction, entry_price, exit_price, outcome, session, entered_local, time_zone_kind, time_zone)
    values (%L, %L, %L, now(), ''EURUSD'', ''long'', 1.1, 1.2, ''win'', ''London'', ''2024-02-10 12:00'', ''utc'', ''UTC'')',
    'a0270000-0000-4000-8000-00000000000a', p_strategy, p_version));
$$;
create function pg_temp.probe_update(p_version text) returns jsonb language sql as $$
  select pg_temp.refusal(format('update public.journal_entries set strategy_version_id = %L where id = %L',
    p_version, 'a0270000-0000-4000-8000-000000000311'));
$$;
select pg_temp.expect_true('B10 direct insert: identical refusal', a = b and a ->> 'hint' = 'version-not-found', a::text)
from (select pg_temp.probe_insert(:'own_strategy', :'bob_version') a, pg_temp.probe_insert(:'own_strategy', :'no_such') b) t;
select pg_temp.expect_true('B10 direct update: identical refusal', a = b and a ->> 'hint' = 'version-not-found', a::text)
from (select pg_temp.probe_update(:'bob_version') a, pg_temp.probe_update(:'no_such') b) t;
-- The refusal quotes the id the caller sent, so that one value is masked before comparing.
select pg_temp.expect_true('B10 direct insert under another user''s strategy: identical refusal',
  replace(a::text, :'bob_strategy', '?') = replace(b::text, :'no_such', '?') and a ->> 'state' = '23503', a::text)
from (select pg_temp.probe_insert(:'bob_strategy', null) a, pg_temp.probe_insert(:'no_such', null) b) t;
select pg_temp.expect_true('B10 calling the check directly, for oneself or posing as the owner, tells nothing',
  (select bool_and(public.journal_attribution_problem(u, v, s, '2024-02-10 12:00+00') = 'version-not-found')
   from unnest(array[:'alice', :'bob']::uuid[]) u, unnest(array[:'bob_version', :'no_such']::uuid[]) v,
        unnest(array[:'own_strategy', :'bob_strategy', null]::uuid[]) s));

-- C. Provenance ----------------------------------------------------------------
select pg_temp.expect_error('C1 source cannot change', '55000', $s$
  update public.journal_entries set source = 'import' where id = 'a0270000-0000-4000-8000-000000000302'
$s$);
select pg_temp.expect_error('C2 a client cannot write an import fingerprint', '42501', $s$
  insert into public.journal_entries (user_id, traded_at, instrument, direction, entry_price, exit_price, outcome,
    session, import_batch_id, import_row_fingerprint)
  values ('a0270000-0000-4000-8000-00000000000a', now(), 'EURUSD', 'long', 1.1, 1.2, 'win', 'London',
    gen_random_uuid(), repeat('a', 64))
$s$);

-- D. Events ----------------------------------------------------------------------
select pg_temp.expect_true('D1 inserts write a created event with the full row',
  (select event_type = 'created' and seq = 1 and snapshot ->> 'instrument' = 'EURUSD'
     and actor = 'a0270000-0000-4000-8000-00000000000a' and actor_role = 'authenticated'
   from public.journal_entry_events where entry_id = 'a0270000-0000-4000-8000-000000000302' and seq = 1));
select pg_temp.expect_ok('D2 a correction', $s$
  update public.journal_entries set exit_price = 1.25, notes = 'fixed exit'
  where id = 'a0270000-0000-4000-8000-000000000302'
$s$);
select pg_temp.expect_true('D2 the correction keeps the original value and only changed columns',
  (select event_type = 'corrected' and (changes -> 'exit_price' ->> 'old')::numeric = 1.2
     and (changes -> 'exit_price' ->> 'new')::numeric = 1.25 and changes ? 'notes' and not changes ? 'instrument'
   from public.journal_entry_events where entry_id = 'a0270000-0000-4000-8000-000000000302'
   order by seq desc limit 1));
select pg_temp.expect_ok('D3 a no-op update', $s$
  update public.journal_entries set notes = notes where id = 'a0270000-0000-4000-8000-000000000302'
$s$);
select pg_temp.expect_true('D3 writes no event',
  (select count(*) = 2 from public.journal_entry_events where entry_id = 'a0270000-0000-4000-8000-000000000302'));
select pg_temp.expect_true('D4 attributed, reattributed and unattributed are recorded in order',
  (select string_agg(event_type, ',' order by seq) from public.journal_entry_events
   where entry_id = 'a0270000-0000-4000-8000-000000000301') = 'created,attributed,reattributed,unattributed');
select pg_temp.expect_error('D5 a user cannot write events', '42501', $s$
  insert into public.journal_entry_events (user_id, entry_id, seq, event_type, actor_role, changes)
  values ('a0270000-0000-4000-8000-00000000000a', gen_random_uuid(), 1, 'corrected', 'authenticated', '{}')
$s$);
select pg_temp.expect_error('D5 a user cannot change events', '42501', $s$
  update public.journal_entry_events set reason = 'x' where user_id = 'a0270000-0000-4000-8000-00000000000a'
$s$);
select pg_temp.expect_error('D5 a user cannot delete events', '42501', $s$
  delete from public.journal_entry_events where user_id = 'a0270000-0000-4000-8000-00000000000a'
$s$);
select pg_temp.expect_ok('D6 deleting an entry', $s$
  delete from public.journal_entries where id = 'a0270000-0000-4000-8000-000000000302'
$s$);
select pg_temp.expect_true('D6 its history is retained, ending in a deleted event holding the last state',
  (select count(*) = 3 and bool_or(event_type = 'deleted' and (snapshot ->> 'exit_price')::numeric = 1.25)
   from public.journal_entry_events where entry_id = 'a0270000-0000-4000-8000-000000000302'));
select pg_temp.expect_true('D7 another user''s events are invisible',
  (select count(*) = 0 from public.journal_entry_events where user_id = 'a0270000-0000-4000-8000-00000000000b'));
-- Bob's entry …3b2 was deleted before this section, leaving 3 events (seeded above).
select pg_temp.expect_ok('D8 Alice may use an entry id Bob once used and deleted', $s$
  insert into public.journal_entries (id, user_id, traded_at, instrument, direction, entry_price, exit_price, outcome, session)
  values ('a0270000-0000-4000-8000-0000000003b2', 'a0270000-0000-4000-8000-00000000000a', now(), 'EURUSD', 'long', 1.1, 1.2, 'win', 'London')
$s$);
select pg_temp.expect_true('D8 her event numbering starts at 1: Bob''s history is not disclosed',
  (select array_agg(seq) = array[1] from public.journal_entry_events where entry_id = 'a0270000-0000-4000-8000-0000000003b2'));

-- E. Imports ----------------------------------------------------------------------
-- Row scheme (no ticket column). Rows 2 and 3 are byte-identical: two real trades.
\set rowbatch '{"file_sha256": "1111111111111111111111111111111111111111111111111111111111111111", "file_name": "jan.csv", "byte_size": 100, "account_label": "Demo 1", "mapping": {}, "date_order": "year-first", "time_zone_kind": "iana", "time_zone": "Europe/Athens"}'
\set rows3 '[]'
select pg_temp.imp('E1 preview', :'rowbatch'::jsonb, jsonb_build_array(
  pg_temp.r(2, array['2024-02-01 10:00', 'EURUSD', 'buy', '1.1', '1.2', '100'], 'EURUSD', 'long', 1.1, 1.2, 100, '2024-02-01 10:00'),
  pg_temp.r(3, array['2024-02-01 11:00', 'GBPUSD', 'sell', '1.3', '1.2', '50'], 'GBPUSD', 'short', 1.3, 1.2, 50, '2024-02-01 11:00'),
  pg_temp.r(4, array['2024-02-01 11:00', 'GBPUSD', 'sell', '1.3', '1.2', '50'], 'GBPUSD', 'short', 1.3, 1.2, 50, '2024-02-01 11:00')),
  false);
select pg_temp.expect_true('E1 a preview writes nothing and numbers identical rows 1 and 2',
  (select res ->> 'status' = 'preview' from pg_temp.out where label = 'E1 preview')
  and pg_temp.dispositions('E1 preview') = 'imported,imported,imported'
  and (select string_agg(x ->> 'occurrence', ',' order by (x ->> 'row_number')::int)
       from pg_temp.out o, jsonb_array_elements(o.res -> 'rows') x where o.label = 'E1 preview') = '1,1,2'
  and (select count(*) = 0 from public.journal_import_batches));
select pg_temp.imp('E2 commit', :'rowbatch'::jsonb, jsonb_build_array(
  pg_temp.r(2, array['2024-02-01 10:00', 'EURUSD', 'buy', '1.1', '1.2', '100'], 'EURUSD', 'long', 1.1, 1.2, 100, '2024-02-01 10:00'),
  pg_temp.r(3, array['2024-02-01 11:00', 'GBPUSD', 'sell', '1.3', '1.2', '50'], 'GBPUSD', 'short', 1.3, 1.2, 50, '2024-02-01 11:00'),
  pg_temp.r(4, array['2024-02-01 11:00', 'GBPUSD', 'sell', '1.3', '1.2', '50'], 'GBPUSD', 'short', 1.3, 1.2, 50, '2024-02-01 11:00')),
  true);
select pg_temp.expect_true('E2 commit imports all three, both identical trades included',
  pg_temp.dispositions('E2 commit') = 'imported,imported,imported'
  and (select count(*) = 3 from public.journal_entries where import_batch_id = ((select res ->> 'batch_id' from pg_temp.out where label = 'E2 commit'))::uuid)
  and (select imported_count = 3 and already_count = 0 and row_count = 3 from public.journal_import_batches
       where id = ((select res ->> 'batch_id' from pg_temp.out where label = 'E2 commit'))::uuid));
select pg_temp.expect_true('E2 broker server time (Europe/Athens, UTC+2 in February) is converted',
  (select entered_at = '2024-02-01 08:00+00' and time_zone_kind = 'iana' and time_zone = 'Europe/Athens'
   from public.journal_entries where instrument = 'EURUSD' and import_batch_id is not null));
select pg_temp.expect_true('E2 every import row is recorded with its raw cells',
  (select count(*) = 3 and bool_and(cardinality(raw_cells) = 6) from public.journal_import_rows));
select pg_temp.imp('E3 same file again', :'rowbatch'::jsonb, jsonb_build_array(
  pg_temp.r(2, array['2024-02-01 10:00', 'EURUSD', 'buy', '1.1', '1.2', '100'], 'EURUSD', 'long', 1.1, 1.2, 100, '2024-02-01 10:00'),
  pg_temp.r(3, array['2024-02-01 11:00', 'GBPUSD', 'sell', '1.3', '1.2', '50'], 'GBPUSD', 'short', 1.3, 1.2, 50, '2024-02-01 11:00'),
  pg_temp.r(4, array['2024-02-01 11:00', 'GBPUSD', 'sell', '1.3', '1.2', '50'], 'GBPUSD', 'short', 1.3, 1.2, 50, '2024-02-01 11:00')),
  true);
select pg_temp.expect_true('E3 re-importing the same file adds nothing and names the earlier batch',
  pg_temp.dispositions('E3 same file again') = 'already-imported,already-imported,already-imported'
  and (select jsonb_array_length(res -> 'same_file_batches') = 1 from pg_temp.out where label = 'E3 same file again')
  and (select count(*) = 3 from public.journal_entries where import_batch_id is not null));
select pg_temp.imp('E4 renamed and reordered', jsonb_set(jsonb_set(:'rowbatch'::jsonb, '{file_name}', '"renamed.csv"'),
    '{file_sha256}', '"2222222222222222222222222222222222222222222222222222222222222222"'),
  jsonb_build_array(
  pg_temp.r(9, array['2024-02-01 11:00', 'GBPUSD', 'sell', '1.3', '1.2', '50'], 'GBPUSD', 'short', 1.3, 1.2, 50, '2024-02-01 11:00'),
  pg_temp.r(10, array['2024-02-01 10:00', 'EURUSD', 'buy', '1.1', '1.2', '100'], 'EURUSD', 'long', 1.1, 1.2, 100, '2024-02-01 10:00'),
  pg_temp.r(11, array['2024-02-01 11:00', 'GBPUSD', 'sell', '1.3', '1.2', '50'], 'GBPUSD', 'short', 1.3, 1.2, 50, '2024-02-01 11:00')),
  true);
select pg_temp.expect_true('E4 a renamed file with the rows in another order adds nothing',
  pg_temp.dispositions('E4 renamed and reordered') = 'already-imported,already-imported,already-imported');
select pg_temp.imp('E5 overlap, unacknowledged', jsonb_set(:'rowbatch'::jsonb, '{file_sha256}',
    '"3333333333333333333333333333333333333333333333333333333333333333"'),
  jsonb_build_array(
  pg_temp.r(2, array['2024-02-01 11:00', 'GBPUSD', 'sell', '1.3', '1.2', '50'], 'GBPUSD', 'short', 1.3, 1.2, 50, '2024-02-01 11:00'),
  pg_temp.r(3, array['2024-02-01 11:00', 'GBPUSD', 'sell', '1.3', '1.2', '50'], 'GBPUSD', 'short', 1.3, 1.2, 50, '2024-02-01 11:00'),
  pg_temp.r(4, array['2024-02-01 11:00', 'GBPUSD', 'sell', '1.3', '1.2', '50'], 'GBPUSD', 'short', 1.3, 1.2, 50, '2024-02-01 11:00'),
  pg_temp.r(5, array['2024-02-05 09:00', 'USDJPY', 'buy', '150', '151', '70'], 'USDJPY', 'long', 150, 151, 70, '2024-02-05 09:00')),
  true);
select pg_temp.expect_true('E5 an extra identical copy inside the period the first export covered needs an acknowledgement',
  (select res ->> 'status' = 'needs-decision' and (res -> 'covered_period' ->> 'rows')::int = 1
   from pg_temp.out where label = 'E5 overlap, unacknowledged')
  and pg_temp.dispositions('E5 overlap, unacknowledged') = 'already-imported,already-imported,imported,imported'
  and (select count(*) = 3 from public.journal_entries where import_batch_id is not null));
select pg_temp.imp('E5 overlap with a third copy and a new trade', jsonb_set(jsonb_set(:'rowbatch'::jsonb, '{file_sha256}',
    '"3333333333333333333333333333333333333333333333333333333333333333"'), '{acknowledge_covered_period}', 'true'),
  jsonb_build_array(
  pg_temp.r(2, array['2024-02-01 11:00', 'GBPUSD', 'sell', '1.3', '1.2', '50'], 'GBPUSD', 'short', 1.3, 1.2, 50, '2024-02-01 11:00'),
  pg_temp.r(3, array['2024-02-01 11:00', 'GBPUSD', 'sell', '1.3', '1.2', '50'], 'GBPUSD', 'short', 1.3, 1.2, 50, '2024-02-01 11:00'),
  pg_temp.r(4, array['2024-02-01 11:00', 'GBPUSD', 'sell', '1.3', '1.2', '50'], 'GBPUSD', 'short', 1.3, 1.2, 50, '2024-02-01 11:00'),
  pg_temp.r(5, array['2024-02-05 09:00', 'USDJPY', 'buy', '150', '151', '70'], 'USDJPY', 'long', 150, 151, 70, '2024-02-05 09:00')),
  true);
select pg_temp.expect_true('E5 acknowledged: an overlapping export imports only the extra identical copy and the new trade',
  pg_temp.dispositions('E5 overlap with a third copy and a new trade') = 'already-imported,already-imported,imported,imported'
  and (select count(*) = 5 from public.journal_entries where import_batch_id is not null));
-- The same trades exported with an extra column: identity cannot link them.
\set wide '{"file_sha256": "4444444444444444444444444444444444444444444444444444444444444444", "file_name": "wide.csv", "byte_size": 100, "account_label": "Demo 1", "mapping": {}, "date_order": "year-first", "time_zone_kind": "iana", "time_zone": "Europe/Athens", "acknowledge_covered_period": true}'
select pg_temp.imp('E6 changed columns', :'wide'::jsonb, jsonb_build_array(
  pg_temp.r(2, array['2024-02-01 10:00', 'EURUSD', 'buy', '1.1', '1.2', '100', '0.00'], 'EURUSD', 'long', 1.1, 1.2, 100, '2024-02-01 10:00')),
  true);
select pg_temp.expect_true('E6 a changed-column re-export needs a decision and writes nothing',
  (select res ->> 'status' = 'needs-decision' from pg_temp.out where label = 'E6 changed columns')
  and pg_temp.dispositions('E6 changed columns') = 'possible-duplicate'
  and (select count(*) = 4 from public.journal_import_batches));
select pg_temp.imp('E7 decided skip', :'wide'::jsonb, jsonb_build_array(
  pg_temp.r(2, array['2024-02-01 10:00', 'EURUSD', 'buy', '1.1', '1.2', '100', '0.00'], 'EURUSD', 'long', 1.1, 1.2, 100, '2024-02-01 10:00', null, 'skip')),
  true);
select pg_temp.expect_true('E7 the decision is applied and recorded',
  pg_temp.dispositions('E7 decided skip') = 'possible-duplicate-skipped'
  and (select count(*) = 5 from public.journal_entries where import_batch_id is not null)
  and (select disposition = 'possible-duplicate-skipped' from public.journal_import_rows
       where batch_id = ((select res ->> 'batch_id' from pg_temp.out where label = 'E7 decided skip'))::uuid));
-- Overlapping period with NEW identities under the same account
select pg_temp.imp('E8 covered period', jsonb_set(:'rowbatch'::jsonb, '{file_sha256}',
    '"5555555555555555555555555555555555555555555555555555555555555555"'),
  jsonb_build_array(
  pg_temp.r(2, array['2024-02-02 10:00', 'EURUSD', 'buy', '1.15', '1.18', '30', 'x'], 'EURUSD', 'long', 1.15, 1.18, 30, '2024-02-02 10:00')),
  true);
select pg_temp.expect_true('E8 new rows inside an already-imported period need an acknowledgement',
  (select res ->> 'status' = 'needs-decision' and (res -> 'covered_period' ->> 'rows')::int = 1
   from pg_temp.out where label = 'E8 covered period'));
select pg_temp.imp('E9 same bytes, other account', jsonb_set(:'rowbatch'::jsonb, '{account_label}', '"Live 2"'),
  jsonb_build_array(
  pg_temp.r(2, array['2024-02-01 10:00', 'EURUSD', 'buy', '1.1', '1.2', '100'], 'EURUSD', 'long', 1.1, 1.2, 100, '2024-02-01 10:00')),
  true);
select pg_temp.expect_true('E9 the same file under another account label needs an acknowledgement',
  (select res ->> 'status' = 'needs-decision' from pg_temp.out where label = 'E9 same bytes, other account'));
-- Ticket scheme
\set tbatch '{"file_sha256": "6666666666666666666666666666666666666666666666666666666666666666", "file_name": "mt5.csv", "byte_size": 100, "account_label": "MT5 123", "mapping": {"ticket": 0}, "date_order": "dmy", "time_zone_kind": "fixed-offset", "time_zone": "+02:00"}'
select pg_temp.imp('E10 tickets', :'tbatch'::jsonb, jsonb_build_array(
  pg_temp.r(2, array['T1', '01.03.2024 10:00', 'EURUSD'], 'EURUSD', 'long', 1.1, 1.2, 10, '2024-03-01 10:00'),
  pg_temp.r(3, array['T2', '01.03.2024 10:00', 'EURUSD'], 'EURUSD', 'long', 1.1, 1.2, 10, '2024-03-01 10:00'),
  pg_temp.r(4, array['T1', '01.03.2024 10:00', 'EURUSD'], 'EURUSD', 'long', 1.1, 1.2, 10, '2024-03-01 10:00')),
  true);
select pg_temp.expect_true('E10 identical values under two tickets are two trades; a repeated ticket is rejected',
  pg_temp.dispositions('E10 tickets') = 'imported,imported,rejected'
  and (select bool_and(entered_at = '2024-03-01 08:00+00') from public.journal_entries
       where import_batch_id = ((select res ->> 'batch_id' from pg_temp.out where label = 'E10 tickets'))::uuid));
select pg_temp.imp('E11 tickets re-exported with a changed comment', jsonb_set(:'tbatch'::jsonb, '{file_sha256}',
    '"7777777777777777777777777777777777777777777777777777777777777777"'),
  jsonb_build_array(
  pg_temp.r(5, array['T2', '01.03.2024 10:00', 'EURUSD', 'edited'], 'EURUSD', 'long', 1.1, 1.2, 10, '2024-03-01 10:00'),
  pg_temp.r(6, array['t1 ', '01.03.2024 10:00', 'EURUSD', 'edited'], 'EURUSD', 'long', 1.1, 1.2, 10, '2024-03-01 10:00')),
  true);
select pg_temp.expect_true('E11 ticket identity survives other cell changes, order and case',
  pg_temp.dispositions('E11 tickets re-exported with a changed comment') = 'already-imported,already-imported');
select pg_temp.imp('E12 import as new', jsonb_set(:'tbatch'::jsonb, '{file_sha256}',
    '"8888888888888888888888888888888888888888888888888888888888888888"'),
  jsonb_build_array(
  pg_temp.r(5, array['T2', '01.03.2024 10:00', 'EURUSD'], 'EURUSD', 'long', 1.1, 1.2, 10, '2024-03-01 10:00', null, 'import-as-new')),
  true);
select pg_temp.expect_true('E12 an explicit import-as-new creates a separate identity',
  pg_temp.dispositions('E12 import as new') = 'override-imported'
  and (select count(*) = 3 from public.journal_entries
       where import_batch_id in (select id from public.journal_import_batches where account_label = 'MT5 123')));
-- Times inside an import
select pg_temp.imp('E13 times', jsonb_set(jsonb_set(:'rowbatch'::jsonb, '{file_sha256}',
    '"9999999999999999999999999999999999999999999999999999999999999999"'), '{account_label}', '"Times"'),
  jsonb_build_array(
  pg_temp.r(2, array['a'], 'EURUSD', 'long', 1.1, 1.2, 1, '2024-03-31 03:30'),
  pg_temp.r(3, array['b'], 'EURUSD', 'long', 1.1, 1.2, 1, '2024-10-27 03:30'),
  pg_temp.r(4, array['c'], 'EURUSD', 'long', 1.1, 1.2, 1, '2024-06-01 12:00', '2024-06-01 11:00'),
  pg_temp.r(5, array['d'], 'EURUSD', 'long', 1.1, 1.2, 1, null),
  pg_temp.r(6, array['e'], 'EURUSD', 'long', 1.1, 1.2, 1, '2024-06-01 12:00')),
  true);
select pg_temp.expect_true('E13 gap, repeat, exit-before-entry and missing times are rejected per row; the rest imports',
  pg_temp.dispositions('E13 times') = 'rejected,rejected,rejected,rejected,imported'
  and (select string_agg(x ->> 'reason', ',' order by (x ->> 'row_number')::int)
       from pg_temp.out o, jsonb_array_elements(o.res -> 'rows') x where o.label = 'E13 times')
     = 'entry-local-time-nonexistent,entry-local-time-ambiguous,exit-before-entry,no-time');
-- Attribution inside an import
select pg_temp.imp('E14 attribution', jsonb_set(jsonb_set(jsonb_set(jsonb_set(:'rowbatch'::jsonb, '{file_sha256}',
    '"aaaa999999999999999999999999999999999999999999999999999999999999"'), '{account_label}', '"Attrib"'),
    '{strategy_id}', '"a0270000-0000-4000-8000-000000000101"'), '{strategy_version_id}', '"a0270000-0000-4000-8000-000000000201"'),
  jsonb_build_array(
  pg_temp.r(2, array['before'], 'EURUSD', 'long', 1.1, 1.2, 1, '2024-01-10 13:00'),
  pg_temp.r(3, array['after'], 'EURUSD', 'long', 1.1, 1.2, 1, '2024-01-10 15:00'),
  pg_temp.r(4, array['exit only'], 'EURUSD', 'long', 1.1, 1.2, 1, null, '2024-01-11 15:00')),
  true);
select pg_temp.expect_true('E14 rows entered before confirmation (Athens 13:00 = 11:00 UTC) or without an entry time import unattributed, and say why',
  (select string_agg(x ->> 'attribution', ',' order by (x ->> 'row_number')::int)
   from pg_temp.out o, jsonb_array_elements(o.res -> 'rows') x where o.label = 'E14 attribution')
    = 'confirmed-after-entry,attributed,no-entry-time'
  and (select count(*) = 1 from public.journal_entries
       where import_batch_id = ((select res ->> 'batch_id' from pg_temp.out where label = 'E14 attribution'))::uuid
         and strategy_version_id is not null)
  and (select attributed_count = 1 from public.journal_import_batches
       where id = ((select res ->> 'batch_id' from pg_temp.out where label = 'E14 attribution'))::uuid));
-- Atomicity and limits
select pg_temp.expect_error('E15 one malformed row aborts the whole import', '22P02', $s$
  select public.import_journal_batch(
    jsonb_set(jsonb_set('{"file_name": "bad.csv", "byte_size": 10, "account_label": "Atomic", "mapping": {}, "date_order": "year-first", "time_zone_kind": "utc", "time_zone": "UTC"}'::jsonb,
      '{file_sha256}', '"bbbb999999999999999999999999999999999999999999999999999999999999"'), '{x}', 'null'),
    jsonb_build_array(
      pg_temp.r(2, array['ok'], 'EURUSD', 'long', 1.1, 1.2, 1, '2024-05-01 10:00'),
      pg_temp.r(3, array['bad'], 'EURUSD', 'sideways', 1.1, 1.2, 1, '2024-05-01 11:00')), true)
$s$);
select pg_temp.expect_true('E15 nothing from it was written',
  (select count(*) = 0 from public.journal_import_batches where account_label = 'Atomic')
  and (select count(*) = 0 from public.journal_entries where traded_at = '2024-05-01 10:00+00'));
select pg_temp.expect_error('E16 more than 5000 rows is refused', '54000', $s$
  select public.import_journal_batch('{"account_label": "x", "time_zone_kind": "utc", "time_zone": "UTC", "date_order": "dmy", "mapping": {}}'::jsonb,
    (select jsonb_agg(jsonb_build_object('row_number', g, 'cells', '["x"]'::jsonb, 'skip', '{"reason": "x"}'::jsonb))
     from generate_series(1, 5001) g), false)
$s$);
select pg_temp.expect_error('E16 a cell holding a separator control character is refused', '22023', $s$
  select public.import_journal_batch('{"account_label": "x", "time_zone_kind": "utc", "time_zone": "UTC", "date_order": "dmy", "mapping": {}}'::jsonb,
    jsonb_build_array(pg_temp.r(2, array[E'a\x1eb'], 'EURUSD', 'long', 1.1, 1.2, 1, '2024-05-01 10:00')), false)
$s$);
select pg_temp.expect_error('E16 an account label is required', '22023', $s$
  select public.import_journal_batch('{"account_label": " ", "time_zone_kind": "utc", "time_zone": "UTC", "date_order": "dmy", "mapping": {}}'::jsonb,
    jsonb_build_array(pg_temp.r(2, array['a'], 'EURUSD', 'long', 1.1, 1.2, 1, '2024-05-01 10:00')), false)
$s$);
select pg_temp.expect_error('E16 the date order must be declared', '22023', $s$
  select public.import_journal_batch('{"account_label": "x", "time_zone_kind": "utc", "time_zone": "UTC", "date_order": "auto", "mapping": {}}'::jsonb,
    jsonb_build_array(pg_temp.r(2, array['a'], 'EURUSD', 'long', 1.1, 1.2, 1, '2024-05-01 10:00')), false)
$s$);
select pg_temp.expect_error('E16 the time zone must be declared and valid', '22023', $s$
  select public.import_journal_batch('{"account_label": "x", "time_zone_kind": "iana", "time_zone": "EST", "date_order": "dmy", "mapping": {}}'::jsonb,
    jsonb_build_array(pg_temp.r(2, array['a'], 'EURUSD', 'long', 1.1, 1.2, 1, '2024-05-01 10:00')), false)
$s$);
select pg_temp.expect_error('E17 import records cannot be changed by their owner', '42501', $s$
  update public.journal_import_rows set reason = 'x' where user_id = 'a0270000-0000-4000-8000-00000000000a'
$s$);
select pg_temp.expect_error('E17 batches cannot be created directly', '42501', $s$
  insert into public.journal_import_batches (user_id, file_sha256, file_name, byte_size, account_label, mapping,
    date_order, time_zone_kind, time_zone, row_count)
  values ('a0270000-0000-4000-8000-00000000000a', repeat('c', 64), 'x', 1, 'x', '{}', 'dmy', 'utc', 'UTC', 1)
$s$);
select pg_temp.expect_true('E18 imported rows write imported events tagged with their batch',
  (select bool_and(e.batch_id = j.import_batch_id and e.actor_role = 'authenticated')
   from public.journal_entries j join public.journal_entry_events e on e.entry_id = j.id and e.event_type = 'created'
   where j.import_batch_id is not null));
select pg_temp.expect_error('E19 an import fingerprint cannot be changed afterwards', '55000', $s$
  update public.journal_entries set import_row_fingerprint = repeat('d', 64) where import_batch_id is not null
$s$);

-- ---------------------------------------------------------------------------
-- AS BOB: isolation
-- ---------------------------------------------------------------------------
reset role;
select set_config('request.jwt.claim.sub', :'bob', true);
select set_config('request.jwt.claims', json_build_object('sub', :'bob', 'role', 'authenticated')::text, true);
set local role authenticated;
-- Bob's own events: 1 for his trade 3b1, 3 for the entry he created, corrected and deleted (3b2).
select pg_temp.expect_true('F1 Bob sees none of Alice''s events, batches or import rows',
  (select count(*) = 0 from public.journal_entry_events where user_id = 'a0270000-0000-4000-8000-00000000000a')
  and (select count(*) = 0 from public.journal_import_batches)
  and (select count(*) = 0 from public.journal_import_rows)
  and (select count(*) = 4 from public.journal_entry_events));
select pg_temp.expect_true('F1 Bob''s identical file is not "already imported" by Alice''s rows',
  (select public.import_journal_batch('{"file_sha256": "1111111111111111111111111111111111111111111111111111111111111111", "file_name": "jan.csv", "byte_size": 100, "account_label": "Demo 1", "mapping": {}, "date_order": "year-first", "time_zone_kind": "iana", "time_zone": "Europe/Athens"}'::jsonb,
     jsonb_build_array(pg_temp.r(2, array['2024-02-01 10:00', 'EURUSD', 'buy', '1.1', '1.2', '100'], 'EURUSD', 'long', 1.1, 1.2, 100, '2024-02-01 10:00')),
     false) -> 'rows' -> 0 ->> 'disposition') = 'imported');

reset role;
-- anon
select set_config('request.jwt.claims', json_build_object('role', 'anon')::text, true);
set local role anon;
select pg_temp.expect_error('F2 anon cannot call the import', '42501', $s$
  select public.import_journal_batch('{}'::jsonb, '[]'::jsonb, false)
$s$);
select pg_temp.expect_error('F2 anon cannot read events', '42501', $s$
  select count(*) from public.journal_entry_events
$s$);
reset role;

-- ---------------------------------------------------------------------------
-- AS service_role and the owner: guards still apply
-- ---------------------------------------------------------------------------
set local role service_role;
select pg_temp.expect_error('G1 service_role cannot attribute a trade entered before confirmation', '55000', $s$
  insert into public.journal_entries (user_id, strategy_id, strategy_version_id, traded_at, instrument, direction,
    entry_price, exit_price, outcome, session, entered_local, time_zone_kind, time_zone)
  values ('a0270000-0000-4000-8000-00000000000a', 'a0270000-0000-4000-8000-000000000101',
    'a0270000-0000-4000-8000-000000000201', now(), 'EURUSD', 'long', 1.1, 1.2, 'win', 'London',
    '2023-01-10 12:00', 'utc', 'UTC')
$s$);
reset role;
select pg_temp.expect_error('G2 the owner cannot change an event', '55000', $s$
  update public.journal_entry_events set reason = 'x'
$s$);
select pg_temp.expect_error('G2 the owner cannot delete an event of a live account', '55000', $s$
  delete from public.journal_entry_events where user_id = 'a0270000-0000-4000-8000-00000000000a'
$s$);
select pg_temp.expect_error('G2 the owner cannot truncate the event log', '55000', $s$
  truncate public.journal_entry_events
$s$);
select pg_temp.expect_error('G2 the owner cannot truncate import rows', '55000', $s$
  truncate public.journal_import_rows
$s$);
select pg_temp.expect_error('G2 the owner cannot change an import batch', '55000', $s$
  update public.journal_import_batches set file_name = 'x'
$s$);
-- The foreign keys prove ownership and strategy on their own (guard trigger disabled).
alter table public.journal_entries disable trigger journal_entries_guard;
select pg_temp.expect_error('G3 FK: a version of another user is refused without the trigger', '23503', $s$
  insert into public.journal_entries (user_id, strategy_id, strategy_version_id, traded_at, instrument, direction,
    entry_price, exit_price, outcome, session)
  values ('a0270000-0000-4000-8000-00000000000a', 'a0270000-0000-4000-8000-000000000101',
    'a0270000-0000-4000-8000-0000000002b1', now(), 'EURUSD', 'long', 1.1, 1.2, 'win', 'London')
$s$);
select pg_temp.expect_error('G3 FK: a version of another strategy is refused without the trigger', '23503', $s$
  insert into public.journal_entries (user_id, strategy_id, strategy_version_id, traded_at, instrument, direction,
    entry_price, exit_price, outcome, session)
  values ('a0270000-0000-4000-8000-00000000000a', 'a0270000-0000-4000-8000-000000000102',
    'a0270000-0000-4000-8000-000000000201', now(), 'EURUSD', 'long', 1.1, 1.2, 'win', 'London')
$s$);
alter table public.journal_entries enable trigger journal_entries_guard;

-- Account deletion removes everything, the append-only log included.
select pg_temp.expect_ok('G4 deleting Bob''s account succeeds', $s$
  delete from auth.users where id = 'a0270000-0000-4000-8000-00000000000b'
$s$);
select pg_temp.expect_true('G4 Bob''s entries and events are gone',
  (select count(*) = 0 from public.journal_entries where user_id = 'a0270000-0000-4000-8000-00000000000b')
  and (select count(*) = 0 from public.journal_entry_events where user_id = 'a0270000-0000-4000-8000-00000000000b'));
select pg_temp.expect_ok('G4 deleting Alice''s account (entries, batches, rows, events) succeeds', $s$
  delete from auth.users where id = 'a0270000-0000-4000-8000-00000000000a'
$s$);
select pg_temp.expect_true('G4 Alice''s batches, rows and events are gone',
  (select count(*) = 0 from public.journal_import_batches where user_id = 'a0270000-0000-4000-8000-00000000000a')
  and (select count(*) = 0 from public.journal_import_rows where user_id = 'a0270000-0000-4000-8000-00000000000a')
  and (select count(*) = 0 from public.journal_entry_events where user_id = 'a0270000-0000-4000-8000-00000000000a'));

-- ---------------------------------------------------------------------------
-- Catalog
-- ---------------------------------------------------------------------------
select pg_temp.expect_true('H1 RLS on, authenticated may only SELECT the three new tables, anon nothing',
  (select bool_and(c.relrowsecurity) from pg_class c
   where c.oid in ('public.journal_entry_events'::regclass, 'public.journal_import_batches'::regclass, 'public.journal_import_rows'::regclass))
  and (select bool_and(has_table_privilege('authenticated', t, 'SELECT')
          and not has_table_privilege('authenticated', t, 'INSERT')
          and not has_table_privilege('authenticated', t, 'UPDATE')
          and not has_table_privilege('authenticated', t, 'DELETE')
          and not has_table_privilege('authenticated', t, 'TRUNCATE')
          and not has_table_privilege('anon', t, 'SELECT'))
       from unnest(array['public.journal_entry_events', 'public.journal_import_batches', 'public.journal_import_rows']) t));
select pg_temp.expect_true('H2 trigger functions and hash helpers are not callable over the API',
  (select bool_and(not has_function_privilege(r, f, 'EXECUTE'))
   from unnest(array['anon', 'authenticated']) r,
        unnest(array['public.journal_entries_guard()', 'public.journal_entries_log()', 'public.journal_append_only()',
                     'public.journal_no_truncate()', 'public.journal_row_source_hash(text[])',
                     'public.journal_import_fingerprint(text,integer,text)']) f)
  and has_function_privilege('authenticated', 'public.import_journal_batch(jsonb,jsonb,boolean)', 'EXECUTE')
  and not has_function_privilege('anon', 'public.import_journal_batch(jsonb,jsonb,boolean)', 'EXECUTE'));
select pg_temp.expect_true('H3 every SECURITY DEFINER function of 0027 pins search_path',
  (select bool_and(p.proconfig @> array['search_path=""'])
   from pg_proc p where p.pronamespace = 'public'::regnamespace and p.prosecdef
     and p.proname in ('journal_entries_log', 'journal_append_only', 'import_journal_batch')));
select pg_temp.expect_true('H4 all 8 triggers present and enabled',
  (select count(*) = 8 from pg_trigger where not tgisinternal and tgenabled = 'O' and tgname in (
     'journal_entries_guard', 'journal_entries_log', 'journal_entry_events_append_only',
     'journal_import_batches_append_only', 'journal_import_rows_append_only', 'journal_entry_events_no_truncate',
     'journal_import_batches_no_truncate', 'journal_import_rows_no_truncate')));

select pg_temp.expect_true('H5 no 0027 table uses a sequence (a shared counter shows other accounts'' activity)',
  (select count(*) = 0 from pg_attribute a where a.attnum > 0 and not a.attisdropped
     and a.attrelid in ('public.journal_entry_events'::regclass, 'public.journal_import_batches'::regclass, 'public.journal_import_rows'::regclass)
     and (a.attidentity <> '' or pg_get_serial_sequence(a.attrelid::regclass::text, a.attname) is not null)));

\pset footer off
\echo 'Failed checks (empty means none):'
select label, detail from results where not ok order by seq;

select ('ATTRIBUTION FAIL: ' || count(*) filter (where not ok) || ' of ' || count(*) || ' checks failed')::uuid
from results having count(*) filter (where not ok) > 0;
select ('ATTRIBUTION FAIL: only ' || count(*) || ' checks recorded, expected 112')::uuid
from results having count(*) <> 112;

\echo 'Journal attribution tests passed.'
rollback;
