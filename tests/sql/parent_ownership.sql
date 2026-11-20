-- ===========================================================================
-- Parent-ownership tests: a child row may only reference a parent that belongs
-- to the same user. Covers the seven relationships migration 0016 tightened.
--
-- WHY THIS FILE EXISTS
-- `tests/sql/rls_core.sql` proves each core table's own `auth.uid() = user_id`
-- policy, and says plainly that it does not cover referential ownership: a
-- policy on the child cannot see the parent's owner. Before 0016, seven foreign
-- keys referenced their parent by id alone, so a trader could create a row of
-- their own pointing at another trader's strategy, version, backtest or journal
-- entry. This file asserts that is now refused, and that tightening the keys
-- did not change any of the behaviour the app depends on.
--
-- WHAT IT ASSERTS, for all seven relationships
--   1. A same-tenant reference is accepted (as the tenant, through RLS).
--   2. A NULL reference is still accepted where the column is nullable.
--   3. A reference to another tenant's parent is refused on INSERT (23503).
--   4. A reference to a parent that does not exist is refused (23503).
--   5. An UPDATE re-pointing an own row at another tenant's parent is refused.
--   6. An UPDATE moving a child's user_id away from its parent's is refused,
--      even for the owning role, which bypasses RLS like the service role does —
--      and so is moving a parent's user_id away from its children.
--   7. Deleting a parent keeps the SET NULL children with only the reference
--      nulled (user_id untouched), and deletes the CASCADE children. Other
--      parents' children are untouched.
--   8. Deleting a user from auth.users still cascades cleanly through all of it.
--   9. The catalog carries exactly the expected composite keys, delete actions
--      and (id, user_id) parent keys, and none of the old single-column keys.
--
-- Every check is recorded rather than raised on the spot, and the run fails at
-- the end with the full list. On a schema without 0016 that list is the
-- evidence: every cross-tenant and re-point check reports "succeeded (not
-- refused)".
--
-- SCHEMA: written for a database at 0021 or later. Five assertions record 0021's
-- tighter rules (§2 null version, §5 re-point by update, §7 version delete as the
-- trader and as the owner, §7 the run keeping its version link). On a 0016–0020
-- schema exactly the four refusals fail, by design; the link check passes there too,
-- because the harness rolls back a statement that unexpectedly succeeds.
--
-- HOW TO RUN IT
-- Same as rls_core.sql: against a staging project after 0016, or any Postgres
-- carrying the Supabase `auth` objects and roles, with ON_ERROR_STOP:
--
--   psql "$STAGING_DATABASE_URL" -X -v ON_ERROR_STOP=1 -f tests/sql/parent_ownership.sql
--
-- One transaction, ending in ROLLBACK; it leaves nothing behind. It writes before
-- it rolls back, so like the other two suites it is not for production.
-- ===========================================================================

begin;

-- Tenant ids shared with rls.sql / rls_core.sql; carol exists only to be deleted.
\set alice '11111111-1111-4111-8111-111111111111'
\set bob   '22222222-2222-4222-8222-222222222222'
\set carol '33333333-3333-4333-8333-333333333333'

-- ---------------------------------------------------------------------------
-- HARNESS
-- ---------------------------------------------------------------------------

create temporary table results (
  seq    serial primary key,
  label  text not null,
  ok     boolean not null,
  detail text not null
);
grant select, insert on results to authenticated;
grant usage on sequence results_seq_seq to authenticated;

-- Runs `stmt` and records whether it failed with `want` (a SQLSTATE). A statement
-- that unexpectedly succeeds is undone (its subtransaction is rolled back by the
-- sentinel raise) so one failed check cannot change the data a later one sees.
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

-- Runs `stmt` and records whether it succeeded and touched exactly `rows` rows.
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

-- ---------------------------------------------------------------------------
-- SEED (as the owning role, which bypasses RLS)
-- ---------------------------------------------------------------------------
-- Alice: two strategies (sa1 kept, sa2 deleted in §7), two versions of sa1
-- (va1 kept, va2 deleted), two backtests (ba1 kept, ba2 deleted), two journal
-- entries (ja1 kept, ja2 deleted). Bob: one of each, the "other tenant" every
-- cross-tenant check aims at. Carol: a full chain, deleted with her user in §8.

insert into auth.users (id, email)
values (:'alice', 'alice@parent-ownership.test'),
       (:'bob',   'bob@parent-ownership.test'),
       (:'carol', 'carol@parent-ownership.test')
on conflict (id) do nothing;

insert into public.strategies (id, user_id, name, timeframe) values
  ('a1600000-0000-4000-8000-000000000001', :'alice', 'Alice kept',    'H1'),
  ('a1600000-0000-4000-8000-000000000002', :'alice', 'Alice deleted', 'H1'),
  ('b1600000-0000-4000-8000-000000000001', :'bob',   'Bob',           'H1'),
  ('c1600000-0000-4000-8000-000000000001', :'carol', 'Carol',         'H1');

insert into public.strategy_versions (id, strategy_id, user_id, version, definition) values
  ('a1600000-0000-4000-8000-000000000003', 'a1600000-0000-4000-8000-000000000001', :'alice', '1.0', '{}'),
  ('a1600000-0000-4000-8000-000000000004', 'a1600000-0000-4000-8000-000000000001', :'alice', '1.1', '{}'),
  ('b1600000-0000-4000-8000-000000000002', 'b1600000-0000-4000-8000-000000000001', :'bob',   '1.0', '{}'),
  ('c1600000-0000-4000-8000-000000000002', 'c1600000-0000-4000-8000-000000000001', :'carol', '1.0', '{}');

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

insert into public.backtests
  (id, user_id, strategy_id, strategy_version_id, instrument, timeframe, period_start, period_end)
values
  ('a1600000-0000-4000-8000-000000000005', :'alice', 'a1600000-0000-4000-8000-000000000001',
   'a1600000-0000-4000-8000-000000000003', 'EURUSD', 'H1', '2025-01-01', '2025-06-30'),
  -- No version: §7 deletes this run, and its removal must not move the count of
  -- runs on the kept version va1.
  ('a1600000-0000-4000-8000-000000000006', :'alice', 'a1600000-0000-4000-8000-000000000001',
   null, 'EURUSD', 'H1', '2025-01-01', '2025-06-30'),
  ('b1600000-0000-4000-8000-000000000003', :'bob',   'b1600000-0000-4000-8000-000000000001',
   'b1600000-0000-4000-8000-000000000002', 'EURUSD', 'H1', '2025-01-01', '2025-06-30'),
  ('c1600000-0000-4000-8000-000000000003', :'carol', 'c1600000-0000-4000-8000-000000000001',
   'c1600000-0000-4000-8000-000000000002', 'EURUSD', 'H1', '2025-01-01', '2025-06-30');

insert into public.journal_entries
  (id, user_id, strategy_id, direction, entry_price, exit_price, instrument, outcome, session, traded_at)
values
  ('a1600000-0000-4000-8000-000000000007', :'alice', null, 'long', 1, 1, 'EURUSD', 'win', 'London', now()),
  ('a1600000-0000-4000-8000-000000000008', :'alice', null, 'long', 1, 1, 'EURUSD', 'win', 'London', now()),
  ('b1600000-0000-4000-8000-000000000004', :'bob',   null, 'long', 1, 1, 'EURUSD', 'win', 'London', now()),
  ('c1600000-0000-4000-8000-000000000004', :'carol', 'c1600000-0000-4000-8000-000000000001',
   'long', 1, 1, 'EURUSD', 'win', 'London', now());

-- Carol's remaining children, so §8 deletes a user whose rows exercise every
-- SET NULL and CASCADE path at once.
insert into public.alerts (user_id, strategy_id, name, instrument, timeframe)
values (:'carol', 'c1600000-0000-4000-8000-000000000001', 'Carol alert', 'EURUSD', 'H1');
insert into public.stress_tests (user_id, backtest_id)
values (:'carol', 'c1600000-0000-4000-8000-000000000003');
insert into public.trade_adherence (entry_id, user_id)
values ('c1600000-0000-4000-8000-000000000004', :'carol');
insert into public.adherence_violations (entry_id, user_id, category, type)
values ('c1600000-0000-4000-8000-000000000004', :'carol', 'risk', 'oversized');
insert into public.journal_entry_images (entry_id, user_id, storage_path, content_type, byte_size)
values ('c1600000-0000-4000-8000-000000000004', :'carol', :'carol' || '/c/chart.png', 'image/png', 1);

-- ---------------------------------------------------------------------------
-- AS ALICE (authenticated, through RLS — the path the browser takes)
-- ---------------------------------------------------------------------------

select set_config('request.jwt.claim.sub', :'alice', true);
select set_config('request.jwt.claims',
  json_build_object('sub', :'alice', 'role', 'authenticated')::text, true);
set local role authenticated;

select ('PARENT-OWNERSHIP FAIL: the harness is not authenticated as alice; auth.uid() is ' ||
  coalesce(auth.uid()::text, 'null'))::uuid
where auth.uid() is distinct from :'alice'::uuid;

-- 1. Same-tenant references are accepted. Two of each where §7 needs a row on
--    the parent it deletes as well as one on the parent it keeps.
select pg_temp.expect_ok('1 own ref: journal_entries.strategy_id', $s$
  insert into public.journal_entries
    (id, user_id, strategy_id, direction, entry_price, exit_price, instrument, outcome, session, traded_at)
  values
    ('a1600000-0000-4000-8000-000000000101', '11111111-1111-4111-8111-111111111111',
     'a1600000-0000-4000-8000-000000000001', 'long', 1, 1, 'EURUSD', 'win', 'London', now()),
    ('a1600000-0000-4000-8000-000000000102', '11111111-1111-4111-8111-111111111111',
     'a1600000-0000-4000-8000-000000000002', 'long', 1, 1, 'EURUSD', 'win', 'London', now())
$s$, 2);

select pg_temp.expect_ok('1 own ref: alerts.strategy_id', $s$
  insert into public.alerts (id, user_id, strategy_id, name, instrument, timeframe) values
    ('a1600000-0000-4000-8000-000000000201', '11111111-1111-4111-8111-111111111111',
     'a1600000-0000-4000-8000-000000000001', 'kept', 'EURUSD', 'H1'),
    ('a1600000-0000-4000-8000-000000000202', '11111111-1111-4111-8111-111111111111',
     'a1600000-0000-4000-8000-000000000002', 'detached', 'EURUSD', 'H1')
$s$, 2);

-- Since 0021 an API-role run is inserted `running` with the label of the version
-- row it names (backtestService.run does exactly this), so both are given here.
select pg_temp.expect_ok('1 own ref: backtests.strategy_version_id', $s$
  insert into public.backtests
    (id, user_id, strategy_id, strategy_version_id, strategy_version, status,
     instrument, timeframe, period_start, period_end)
  values
    ('a1600000-0000-4000-8000-000000000301', '11111111-1111-4111-8111-111111111111',
     'a1600000-0000-4000-8000-000000000001', 'a1600000-0000-4000-8000-000000000003', '1.0', 'running',
     'EURUSD', 'H1', '2025-01-01', '2025-06-30'),
    ('a1600000-0000-4000-8000-000000000302', '11111111-1111-4111-8111-111111111111',
     'a1600000-0000-4000-8000-000000000001', 'a1600000-0000-4000-8000-000000000004', '1.1', 'running',
     'EURUSD', 'H1', '2025-01-01', '2025-06-30')
$s$, 2);

select pg_temp.expect_ok('1 own ref: stress_tests.backtest_id', $s$
  insert into public.stress_tests (id, user_id, backtest_id) values
    ('a1600000-0000-4000-8000-000000000401', '11111111-1111-4111-8111-111111111111',
     'a1600000-0000-4000-8000-000000000005'),
    ('a1600000-0000-4000-8000-000000000402', '11111111-1111-4111-8111-111111111111',
     'a1600000-0000-4000-8000-000000000006')
$s$, 2);

select pg_temp.expect_ok('1 own ref: trade_adherence.entry_id', $s$
  insert into public.trade_adherence (entry_id, user_id) values
    ('a1600000-0000-4000-8000-000000000007', '11111111-1111-4111-8111-111111111111'),
    ('a1600000-0000-4000-8000-000000000008', '11111111-1111-4111-8111-111111111111')
$s$, 2);

select pg_temp.expect_ok('1 own ref: adherence_violations.entry_id', $s$
  insert into public.adherence_violations (id, entry_id, user_id, category, type) values
    ('a1600000-0000-4000-8000-000000000601', 'a1600000-0000-4000-8000-000000000007',
     '11111111-1111-4111-8111-111111111111', 'risk', 'oversized'),
    ('a1600000-0000-4000-8000-000000000602', 'a1600000-0000-4000-8000-000000000008',
     '11111111-1111-4111-8111-111111111111', 'risk', 'oversized')
$s$, 2);

select pg_temp.expect_ok('1 own ref: journal_entry_images.entry_id', $s$
  insert into public.journal_entry_images
    (id, entry_id, user_id, storage_path, content_type, byte_size)
  values
    ('a1600000-0000-4000-8000-000000000701', 'a1600000-0000-4000-8000-000000000007',
     '11111111-1111-4111-8111-111111111111',
     '11111111-1111-4111-8111-111111111111/ja1/chart.png', 'image/png', 1024),
    ('a1600000-0000-4000-8000-000000000702', 'a1600000-0000-4000-8000-000000000008',
     '11111111-1111-4111-8111-111111111111',
     '11111111-1111-4111-8111-111111111111/ja2/chart.png', 'image/png', 1024)
$s$, 2);

-- 2. NULL references are still accepted on the three nullable columns.
select pg_temp.expect_ok('2 null ref: journal_entries.strategy_id', $s$
  insert into public.journal_entries
    (user_id, strategy_id, direction, entry_price, exit_price, instrument, outcome, session, traded_at)
  values ('11111111-1111-4111-8111-111111111111', null, 'long', 1, 1, 'EURUSD', 'win', 'London', now())
$s$);

select pg_temp.expect_ok('2 null ref: alerts.strategy_id', $s$
  insert into public.alerts (user_id, strategy_id, name, instrument, timeframe)
  values ('11111111-1111-4111-8111-111111111111', null, 'no strategy', 'EURUSD', 'H1')
$s$);

-- Changed by 0021: a NEW run from an API role must name its exact version, so a
-- null reference is refused (23502). The column itself stays nullable — legacy
-- pre-0009 runs and the SET NULL path in §7 depend on it, and §7 still proves it.
select pg_temp.expect_error('2 null ref: backtests.strategy_version_id (refused since 0021)', '23502', $s$
  insert into public.backtests
    (user_id, strategy_id, strategy_version_id, status, instrument, timeframe, period_start, period_end)
  values ('11111111-1111-4111-8111-111111111111', 'a1600000-0000-4000-8000-000000000001', null,
          'running', 'EURUSD', 'H1', '2025-01-01', '2025-06-30')
$s$);

-- 3. Another tenant's parent is refused on INSERT. The row's own user_id is
--    Alice's, so RLS `with check` passes it; only the foreign key can refuse.
select pg_temp.expect_error('3 cross-tenant insert: journal_entries.strategy_id', '23503', $s$
  insert into public.journal_entries
    (user_id, strategy_id, direction, entry_price, exit_price, instrument, outcome, session, traded_at)
  values ('11111111-1111-4111-8111-111111111111', 'b1600000-0000-4000-8000-000000000001',
          'long', 1, 1, 'EURUSD', 'win', 'London', now())
$s$);

select pg_temp.expect_error('3 cross-tenant insert: alerts.strategy_id', '23503', $s$
  insert into public.alerts (user_id, strategy_id, name, instrument, timeframe)
  values ('11111111-1111-4111-8111-111111111111', 'b1600000-0000-4000-8000-000000000001',
          'planted', 'EURUSD', 'H1')
$s$);

select pg_temp.expect_error('3 cross-tenant insert: backtests.strategy_version_id', '23503', $s$
  insert into public.backtests
    (user_id, strategy_id, strategy_version_id, status, instrument, timeframe, period_start, period_end)
  values ('11111111-1111-4111-8111-111111111111', 'a1600000-0000-4000-8000-000000000001',
          'b1600000-0000-4000-8000-000000000002', 'running', 'EURUSD', 'H1', '2025-01-01', '2025-06-30')
$s$);

select pg_temp.expect_error('3 cross-tenant insert: stress_tests.backtest_id', '23503', $s$
  insert into public.stress_tests (user_id, backtest_id)
  values ('11111111-1111-4111-8111-111111111111', 'b1600000-0000-4000-8000-000000000003')
$s$);

select pg_temp.expect_error('3 cross-tenant insert: trade_adherence.entry_id', '23503', $s$
  insert into public.trade_adherence (entry_id, user_id)
  values ('b1600000-0000-4000-8000-000000000004', '11111111-1111-4111-8111-111111111111')
$s$);

select pg_temp.expect_error('3 cross-tenant insert: adherence_violations.entry_id', '23503', $s$
  insert into public.adherence_violations (entry_id, user_id, category, type)
  values ('b1600000-0000-4000-8000-000000000004', '11111111-1111-4111-8111-111111111111',
          'risk', 'planted')
$s$);

select pg_temp.expect_error('3 cross-tenant insert: journal_entry_images.entry_id', '23503', $s$
  insert into public.journal_entry_images (entry_id, user_id, storage_path, content_type, byte_size)
  values ('b1600000-0000-4000-8000-000000000004', '11111111-1111-4111-8111-111111111111',
          '11111111-1111-4111-8111-111111111111/planted.png', 'image/png', 1)
$s$);

-- 4. A parent that does not exist is refused.
select pg_temp.expect_error('4 missing parent: journal_entries.strategy_id', '23503', $s$
  insert into public.journal_entries
    (user_id, strategy_id, direction, entry_price, exit_price, instrument, outcome, session, traded_at)
  values ('11111111-1111-4111-8111-111111111111', gen_random_uuid(),
          'long', 1, 1, 'EURUSD', 'win', 'London', now())
$s$);

select pg_temp.expect_error('4 missing parent: alerts.strategy_id', '23503', $s$
  insert into public.alerts (user_id, strategy_id, name, instrument, timeframe)
  values ('11111111-1111-4111-8111-111111111111', gen_random_uuid(), 'x', 'EURUSD', 'H1')
$s$);

select pg_temp.expect_error('4 missing parent: backtests.strategy_version_id', '23503', $s$
  insert into public.backtests
    (user_id, strategy_id, strategy_version_id, status, instrument, timeframe, period_start, period_end)
  values ('11111111-1111-4111-8111-111111111111', 'a1600000-0000-4000-8000-000000000001',
          gen_random_uuid(), 'running', 'EURUSD', 'H1', '2025-01-01', '2025-06-30')
$s$);

select pg_temp.expect_error('4 missing parent: stress_tests.backtest_id', '23503', $s$
  insert into public.stress_tests (user_id, backtest_id)
  values ('11111111-1111-4111-8111-111111111111', gen_random_uuid())
$s$);

select pg_temp.expect_error('4 missing parent: trade_adherence.entry_id', '23503', $s$
  insert into public.trade_adherence (entry_id, user_id)
  values (gen_random_uuid(), '11111111-1111-4111-8111-111111111111')
$s$);

select pg_temp.expect_error('4 missing parent: adherence_violations.entry_id', '23503', $s$
  insert into public.adherence_violations (entry_id, user_id, category, type)
  values (gen_random_uuid(), '11111111-1111-4111-8111-111111111111', 'risk', 'x')
$s$);

select pg_temp.expect_error('4 missing parent: journal_entry_images.entry_id', '23503', $s$
  insert into public.journal_entry_images (entry_id, user_id, storage_path, content_type, byte_size)
  values (gen_random_uuid(), '11111111-1111-4111-8111-111111111111',
          '11111111-1111-4111-8111-111111111111/nowhere.png', 'image/png', 1)
$s$);

-- 5. Re-pointing an own row at another tenant's parent is refused.
select pg_temp.expect_error('5 cross-tenant update: journal_entries.strategy_id', '23503', $s$
  update public.journal_entries set strategy_id = 'b1600000-0000-4000-8000-000000000001'
  where id = 'a1600000-0000-4000-8000-000000000101'
$s$);

select pg_temp.expect_error('5 cross-tenant update: alerts.strategy_id', '23503', $s$
  update public.alerts set strategy_id = 'b1600000-0000-4000-8000-000000000001'
  where id = 'a1600000-0000-4000-8000-000000000201'
$s$);

-- Changed by 0021: API roles may UPDATE only backtests.status, so re-pointing a run
-- is now refused by privilege (42501) before the composite key is even consulted.
select pg_temp.expect_error('5 cross-tenant update: backtests.strategy_version_id (no column privilege since 0021)', '42501', $s$
  update public.backtests set strategy_version_id = 'b1600000-0000-4000-8000-000000000002'
  where id = 'a1600000-0000-4000-8000-000000000301'
$s$);

select pg_temp.expect_error('5 cross-tenant update: stress_tests.backtest_id', '23503', $s$
  update public.stress_tests set backtest_id = 'b1600000-0000-4000-8000-000000000003'
  where id = 'a1600000-0000-4000-8000-000000000401'
$s$);

select pg_temp.expect_error('5 cross-tenant update: trade_adherence.entry_id', '23503', $s$
  update public.trade_adherence set entry_id = 'b1600000-0000-4000-8000-000000000004'
  where entry_id = 'a1600000-0000-4000-8000-000000000007'
$s$);

select pg_temp.expect_error('5 cross-tenant update: adherence_violations.entry_id', '23503', $s$
  update public.adherence_violations set entry_id = 'b1600000-0000-4000-8000-000000000004'
  where id = 'a1600000-0000-4000-8000-000000000601'
$s$);

select pg_temp.expect_error('5 cross-tenant update: journal_entry_images.entry_id', '23503', $s$
  update public.journal_entry_images set entry_id = 'b1600000-0000-4000-8000-000000000004'
  where id = 'a1600000-0000-4000-8000-000000000701'
$s$);

-- ---------------------------------------------------------------------------
-- AS THE OWNING ROLE (bypasses RLS, as the service role does)
-- ---------------------------------------------------------------------------
-- 6. As Alice, RLS `with check` already refuses moving a row to Bob (rls_core.sql
--    covers that). The foreign key is what holds when RLS is not in the way: an
--    Edge Function with the service-role key, or a hand edit in the SQL Editor.

reset role;

select pg_temp.expect_error('6 child user_id moved off parent: journal_entries', '23503', $s$
  update public.journal_entries set user_id = '22222222-2222-4222-8222-222222222222'
  where id = 'a1600000-0000-4000-8000-000000000101'
$s$);

select pg_temp.expect_error('6 child user_id moved off parent: alerts', '23503', $s$
  update public.alerts set user_id = '22222222-2222-4222-8222-222222222222'
  where id = 'a1600000-0000-4000-8000-000000000201'
$s$);

-- strategy_id is checked by 0009's key as well, so point this one at nothing but
-- its version: otherwise either key could be the one refusing.
select pg_temp.expect_error('6 child user_id moved off parent: backtests', '23503', $s$
  update public.backtests
  set user_id = '22222222-2222-4222-8222-222222222222',
      strategy_id = 'b1600000-0000-4000-8000-000000000001'
  where id = 'a1600000-0000-4000-8000-000000000301'
$s$);

select pg_temp.expect_error('6 child user_id moved off parent: stress_tests', '23503', $s$
  update public.stress_tests set user_id = '22222222-2222-4222-8222-222222222222'
  where id = 'a1600000-0000-4000-8000-000000000401'
$s$);

select pg_temp.expect_error('6 child user_id moved off parent: trade_adherence', '23503', $s$
  update public.trade_adherence set user_id = '22222222-2222-4222-8222-222222222222'
  where entry_id = 'a1600000-0000-4000-8000-000000000007'
$s$);

select pg_temp.expect_error('6 child user_id moved off parent: adherence_violations', '23503', $s$
  update public.adherence_violations set user_id = '22222222-2222-4222-8222-222222222222'
  where id = 'a1600000-0000-4000-8000-000000000601'
$s$);

select pg_temp.expect_error('6 child user_id moved off parent: journal_entry_images', '23503', $s$
  update public.journal_entry_images set user_id = '22222222-2222-4222-8222-222222222222'
  where id = 'a1600000-0000-4000-8000-000000000701'
$s$);

-- And the other end: a parent cannot be re-owned out from under its children.
select pg_temp.expect_error('6 parent user_id moved off children: strategies', '23503', $s$
  update public.strategies set user_id = '22222222-2222-4222-8222-222222222222'
  where id = 'a1600000-0000-4000-8000-000000000002'
$s$);

select pg_temp.expect_error('6 parent user_id moved off children: journal_entries', '23503', $s$
  update public.journal_entries set user_id = '22222222-2222-4222-8222-222222222222'
  where id = 'a1600000-0000-4000-8000-000000000008'
$s$);

-- A child moved together WITH a parent of the new owner is fine: the key is
-- about agreement, not about who.
select pg_temp.expect_ok('6 child moved with a matching parent is accepted', $s$
  update public.alerts
  set user_id = '22222222-2222-4222-8222-222222222222',
      strategy_id = 'b1600000-0000-4000-8000-000000000001'
  where user_id = '11111111-1111-4111-8111-111111111111' and name = 'no strategy'
$s$);

-- ---------------------------------------------------------------------------
-- 7. Delete semantics, as Alice deleting her own parents
-- ---------------------------------------------------------------------------

select set_config('request.jwt.claim.sub', :'alice', true);
select set_config('request.jwt.claims',
  json_build_object('sub', :'alice', 'role', 'authenticated')::text, true);
set local role authenticated;

-- Before-counts of everything hanging off the parents that are NOT deleted, so
-- the deletes can be shown to have touched only what they should.
create temporary table kept_before as
select
  (select count(*) from public.journal_entries where strategy_id = 'a1600000-0000-4000-8000-000000000001') as je,
  (select count(*) from public.alerts where strategy_id = 'a1600000-0000-4000-8000-000000000001') as al,
  (select count(*) from public.backtests where strategy_version_id = 'a1600000-0000-4000-8000-000000000003') as bt,
  (select count(*) from public.stress_tests where backtest_id = 'a1600000-0000-4000-8000-000000000005') as st,
  (select count(*) from public.trade_adherence where entry_id = 'a1600000-0000-4000-8000-000000000007') as ta,
  (select count(*) from public.adherence_violations where entry_id = 'a1600000-0000-4000-8000-000000000007') as av,
  (select count(*) from public.journal_entry_images where entry_id = 'a1600000-0000-4000-8000-000000000007') as ji;

select pg_temp.expect_ok('7 delete own strategy (SET NULL parent of journal + alerts)', $s$
  delete from public.strategies where id = 'a1600000-0000-4000-8000-000000000002'
$s$);
-- Changed by 0021: versions are append-only and cascade-only. Alice cannot delete one
-- (42501, no privilege), and nobody — not even the owner — can delete a version whose
-- strategy and user still exist (55000). The backtests SET NULL action therefore only
-- runs inside a strategy or user cascade, which §8 and evidence_immutability.sql (H)
-- exercise; here the run keeps its link.
select pg_temp.expect_error('7 delete own strategy_version as alice (append-only since 0021)', '42501', $s$
  delete from public.strategy_versions where id = 'a1600000-0000-4000-8000-000000000004'
$s$);
reset role;
select pg_temp.expect_error('7 delete a strategy_version as the owner (cascade-only since 0021)', '55000', $s$
  delete from public.strategy_versions where id = 'a1600000-0000-4000-8000-000000000004'
$s$);
set local role authenticated;
select pg_temp.expect_ok('7 delete own backtest (CASCADE parent of stress_tests)', $s$
  delete from public.backtests where id = 'a1600000-0000-4000-8000-000000000006'
$s$);
select pg_temp.expect_ok('7 delete own journal entry (CASCADE parent of 3 tables)', $s$
  delete from public.journal_entries where id = 'a1600000-0000-4000-8000-000000000008'
$s$);

select pg_temp.expect_true('7 SET NULL kept journal entry, nulled strategy_id only',
  (select count(*) = 1 from public.journal_entries
    where id = 'a1600000-0000-4000-8000-000000000102'
      and strategy_id is null and user_id = :'alice'::uuid));

select pg_temp.expect_true('7 SET NULL kept alert, nulled strategy_id only',
  (select count(*) = 1 from public.alerts
    where id = 'a1600000-0000-4000-8000-000000000202'
      and strategy_id is null and user_id = :'alice'::uuid));

select pg_temp.expect_true('7 the run on the undeletable version keeps its link (cascade-only since 0021)',
  (select count(*) = 1 from public.backtests
    where id = 'a1600000-0000-4000-8000-000000000302'
      and strategy_version_id = 'a1600000-0000-4000-8000-000000000004' and user_id = :'alice'::uuid
      and strategy_id = 'a1600000-0000-4000-8000-000000000001'));

select pg_temp.expect_true('7 CASCADE removed stress test of deleted backtest',
  not exists (select 1 from public.stress_tests where id = 'a1600000-0000-4000-8000-000000000402'));

select pg_temp.expect_true('7 CASCADE removed trade_adherence of deleted entry',
  not exists (select 1 from public.trade_adherence where entry_id = 'a1600000-0000-4000-8000-000000000008'));

select pg_temp.expect_true('7 CASCADE removed adherence_violations of deleted entry',
  not exists (select 1 from public.adherence_violations where id = 'a1600000-0000-4000-8000-000000000602'));

select pg_temp.expect_true('7 CASCADE removed journal_entry_images of deleted entry',
  not exists (select 1 from public.journal_entry_images where id = 'a1600000-0000-4000-8000-000000000702'));

select pg_temp.expect_true('7 children of the parents NOT deleted are untouched',
         before = after, format('before %s, after %s', before, after))
from (
  select row(je, al, bt, st, ta, av, ji)::text as before,
         row(
           (select count(*) from public.journal_entries where strategy_id = 'a1600000-0000-4000-8000-000000000001'),
           (select count(*) from public.alerts where strategy_id = 'a1600000-0000-4000-8000-000000000001'),
           (select count(*) from public.backtests where strategy_version_id = 'a1600000-0000-4000-8000-000000000003'),
           (select count(*) from public.stress_tests where backtest_id = 'a1600000-0000-4000-8000-000000000005'),
           (select count(*) from public.trade_adherence where entry_id = 'a1600000-0000-4000-8000-000000000007'),
           (select count(*) from public.adherence_violations where entry_id = 'a1600000-0000-4000-8000-000000000007'),
           (select count(*) from public.journal_entry_images where entry_id = 'a1600000-0000-4000-8000-000000000007')
         )::text as after
  from kept_before
) counts;

reset role;

-- ---------------------------------------------------------------------------
-- 8. Deleting a user still cascades through every path at once
-- ---------------------------------------------------------------------------
-- auth.users cascades to carol's strategies AND directly to her journal entries
-- and alerts, so the strategies' SET NULL (strategy_id) and the users' CASCADE
-- reach the same rows in one statement. It must simply work.

select pg_temp.expect_ok('8 delete a user with a full chain of children', $s$
  delete from auth.users where id = '33333333-3333-4333-8333-333333333333'
$s$);

select pg_temp.expect_true('8 nothing of the deleted user remains',
  (select count(*) = 0 from (
     select user_id from public.strategies
     union all select user_id from public.strategy_versions
     union all select user_id from public.backtests
     union all select user_id from public.stress_tests
     union all select user_id from public.journal_entries
     union all select user_id from public.alerts
     union all select user_id from public.trade_adherence
     union all select user_id from public.adherence_violations
     union all select user_id from public.journal_entry_images) u
   where u.user_id = :'carol'::uuid));

select pg_temp.expect_true('8 Bob''s rows are untouched by everything above',
  (select count(*) = 4 from (
     select id from public.strategies where user_id = :'bob'::uuid
     union all select id from public.strategy_versions where user_id = :'bob'::uuid
     union all select id from public.backtests where user_id = :'bob'::uuid
     union all select id from public.journal_entries where user_id = :'bob'::uuid) b));

-- ---------------------------------------------------------------------------
-- 9. The catalog says what 0016 says it does
-- ---------------------------------------------------------------------------

create temporary table expected_fks (child regclass, col name, parent regclass, conname name, deltype "char");
insert into expected_fks values
  ('public.journal_entries',      'strategy_id',         'public.strategies',        'journal_entries_strategy_id_user_id_fkey',         'n'),
  ('public.alerts',               'strategy_id',         'public.strategies',        'alerts_strategy_id_user_id_fkey',                  'n'),
  ('public.backtests',            'strategy_version_id', 'public.strategy_versions', 'backtests_strategy_version_id_user_id_fkey',       'n'),
  ('public.stress_tests',         'backtest_id',         'public.backtests',         'stress_tests_backtest_id_user_id_fkey',            'c'),
  ('public.trade_adherence',      'entry_id',            'public.journal_entries',   'trade_adherence_entry_id_user_id_fkey',            'c'),
  ('public.adherence_violations', 'entry_id',            'public.journal_entries',   'adherence_violations_entry_id_user_id_fkey',       'c'),
  ('public.journal_entry_images', 'entry_id',            'public.journal_entries',   'journal_entry_images_entry_id_user_id_fkey',       'c');

-- Each composite key: right columns on both sides, right delete action, ON
-- UPDATE NO ACTION, validated, and for SET NULL nulling ONLY the reference
-- column (confdelsetcols, PostgreSQL 15+) — never user_id.
select pg_temp.expect_true('9 composite key present and exact: ' || e.conname,
  exists (
    select 1
    from pg_constraint c
    where c.conrelid = e.child and c.conname = e.conname and c.contype = 'f'
      and c.confrelid = e.parent
      and c.conkey = array[
        (select attnum from pg_attribute where attrelid = e.child and attname = e.col),
        (select attnum from pg_attribute where attrelid = e.child and attname = 'user_id')]
      and c.confkey = array[
        (select attnum from pg_attribute where attrelid = e.parent and attname = 'id'),
        (select attnum from pg_attribute where attrelid = e.parent and attname = 'user_id')]
      and c.confdeltype = e.deltype
      and c.confupdtype = 'a'
      and c.convalidated
      and (e.deltype <> 'n' or c.confdelsetcols = array[
        (select attnum from pg_attribute where attrelid = e.child and attname = e.col)])))
from expected_fks e;

select pg_temp.expect_true('9 no single-column key left on ' || e.child || '.' || e.col,
  not exists (
    select 1 from pg_constraint c
    where c.conrelid = e.child and c.confrelid = e.parent and c.contype = 'f'
      and c.conkey = array[(select attnum from pg_attribute where attrelid = e.child and attname = e.col)]))
from expected_fks e;

select pg_temp.expect_true('9 parent key (id, user_id) present: ' || p.parent,
  exists (
    select 1 from pg_constraint c
    where c.conrelid = p.parent and c.contype in ('u', 'p')
      and c.conkey = array[
        (select attnum from pg_attribute where attrelid = p.parent and attname = 'id'),
        (select attnum from pg_attribute where attrelid = p.parent and attname = 'user_id')]))
from (select distinct parent from expected_fks) p;

-- ---------------------------------------------------------------------------
-- VERDICT
-- ---------------------------------------------------------------------------

\pset footer off
\echo 'Failed checks (empty means none):'
select label, detail from results where not ok order by seq;

select ('PARENT-OWNERSHIP FAIL: ' || count(*) filter (where not ok) || ' of ' || count(*) ||
        ' checks failed; see the list above')::uuid
from results
having count(*) filter (where not ok) > 0;

-- Guard against a vacuous pass: the harness must actually have run every check.
select ('PARENT-OWNERSHIP FAIL: only ' || count(*) || ' checks recorded, expected 75')::uuid
from results
having count(*) <> 75;

\echo 'Parent-ownership tests passed: all seven relationships accept same-tenant and'
\echo 'null references, refuse cross-tenant and missing parents on insert and update,'
\echo 'refuse ownership moves in either direction, and keep their delete semantics.'
\echo 'Nothing was left behind; the transaction rolls back.'

rollback;
