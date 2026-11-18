-- ===========================================================================
-- Migration 0016 against existing data: it preserves valid rows exactly, it
-- refuses (and changes nothing) when a cross-tenant row already exists, and it
-- is safe to run twice.
--
-- `tests/sql/parent_ownership.sql` tests the schema AFTER 0016. This file tests
-- the act of applying it, which is the moment existing data meets the new
-- constraints. It therefore needs a database at 0015 — 0016 NOT yet applied —
-- and it refuses to run otherwise rather than pass vacuously.
--
-- WHAT IT ASSERTS
--   A. With a cross-tenant row present, running 0016 raises its own guard
--      error (SQLSTATE P0001, "0016 refused: ..."), naming each affected
--      relationship in DETAIL, and leaves every row and every constraint of
--      the eleven tables involved exactly as it found them.
--   B. With only valid data (including NULL references on the three nullable
--      columns), 0016 applies, every row in the eleven tables is byte-for-byte
--      unchanged, and the new constraints are in place.
--   C. Applying 0016 a second time changes neither the data nor any constraint.
--
-- HOW TO RUN IT
-- From the repository root, against a database at 0015 (a staging branch, or
-- local Postgres with the Supabase shims and 0001–0015 applied):
--
--   psql "$DATABASE_URL" -X -v ON_ERROR_STOP=1 -f tests/sql/parent_ownership_migration.sql
--
-- From the root because part A reads the migration with a psql backtick
-- (`cat supabase/migrations/...`) to run it inside a subtransaction and catch
-- its error; part B includes it with `\ir`, exactly as written.
--
-- One transaction, ending in ROLLBACK: the database is left at 0015 with no
-- seeded rows. 0016's DDL is transactional, so it rolls back with everything
-- else. Not for production: it writes, and it takes 0016's locks while it runs.
-- ===========================================================================

begin;

\set alice '11111111-1111-4111-8111-111111111111'
\set bob   '22222222-2222-4222-8222-222222222222'
\set migration `cat supabase/migrations/0016_parent_ownership.sql`

-- Must be run where 0016 is not applied yet, or every assertion below is vacuous.
-- (Each failure message carries a column reference: a wholly constant
-- `'...'::uuid` would be folded, and raise, at plan time whatever the WHERE says.)
select ('MIGRATION TEST: 0016 is already applied to this database (' || conname ||
        ' exists); run this against a database at 0015')::uuid
from pg_constraint
where conrelid = 'public.journal_entries'::regclass
  and conname = 'journal_entries_id_user_id_key';

create function pg_temp.assert(ok boolean, failure text)
returns void language plpgsql as $$
begin
  if ok is not true then raise exception '%', failure; end if;
end;
$$;

select pg_temp.assert(position('0016_parent_ownership' in :'migration') > 0,
  'MIGRATION TEST: could not read the migration; run from the repository root');

-- ---------------------------------------------------------------------------
-- HARNESS
-- ---------------------------------------------------------------------------

-- Row-level digest of every table 0016 touches, as parent or child. A row's text
-- form includes every column, so any nulling, re-owning or deletion shows up.
create function pg_temp.data_digest()
returns table (tbl text, n bigint, digest text) language plpgsql as $$
declare
  t text;
begin
  foreach t in array array[
    'strategies', 'strategy_versions', 'backtests', 'backtest_trades', 'stress_tests',
    'journal_entries', 'alerts', 'trade_adherence', 'adherence_violations',
    'journal_entry_images', 'profiles']
  loop
    return query execute format(
      'select %L::text, count(*), md5(coalesce(string_agg(x::text, E''\n'' order by x::text), ''''))
         from public.%I x', t, t);
  end loop;
end;
$$;

-- Every constraint on those tables, by definition, so "unchanged" means unchanged.
create function pg_temp.constraint_digest()
returns text language sql as $$
  select string_agg(conrelid::regclass || ' ' || conname || ' ' || pg_get_constraintdef(oid),
                    E'\n' order by conrelid::regclass::text, conname)
  from pg_constraint
  where conrelid in (
    'public.strategies'::regclass, 'public.strategy_versions'::regclass,
    'public.backtests'::regclass, 'public.backtest_trades'::regclass,
    'public.stress_tests'::regclass, 'public.journal_entries'::regclass,
    'public.alerts'::regclass, 'public.trade_adherence'::regclass,
    'public.adherence_violations'::regclass, 'public.journal_entry_images'::regclass);
$$;

-- Runs the migration text in a subtransaction and reports how it ended.
create function pg_temp.run_migration(script text, out state text, out message text, out detail text)
language plpgsql as $$
begin
  begin
    execute script;
    state := 'applied';
    -- Undo it: part A must observe a refusal, not apply-and-keep.
    raise exception using errcode = 'PT001';
  exception when others then
    if state is distinct from 'applied' then
      get stacked diagnostics state = returned_sqlstate, message = message_text,
                              detail = pg_exception_detail;
    end if;
  end;
end;
$$;

-- ---------------------------------------------------------------------------
-- SEED: valid data for every relationship, both tenants
-- ---------------------------------------------------------------------------

insert into auth.users (id, email)
values (:'alice', 'alice@0016.test'), (:'bob', 'bob@0016.test')
on conflict (id) do nothing;

insert into public.strategies (id, user_id, name, timeframe) values
  ('a1610000-0000-4000-8000-000000000001', :'alice', 'Alice', 'H1'),
  ('b1610000-0000-4000-8000-000000000001', :'bob',   'Bob',   'H1');

insert into public.strategy_versions (id, strategy_id, user_id, version, definition) values
  ('a1610000-0000-4000-8000-000000000002', 'a1610000-0000-4000-8000-000000000001', :'alice', '1.0', '{"r":1}'),
  ('b1610000-0000-4000-8000-000000000002', 'b1610000-0000-4000-8000-000000000001', :'bob',   '1.0', '{"r":2}');

insert into public.backtests
  (id, user_id, strategy_id, strategy_version_id, instrument, timeframe, period_start, period_end)
values
  ('a1610000-0000-4000-8000-000000000003', :'alice', 'a1610000-0000-4000-8000-000000000001',
   'a1610000-0000-4000-8000-000000000002', 'EURUSD', 'H1', '2025-01-01', '2025-06-30'),
  -- A pre-0009 run whose version could not be resolved: NULL must survive.
  ('a1610000-0000-4000-8000-000000000013', :'alice', 'a1610000-0000-4000-8000-000000000001',
   null, 'GBPUSD', 'H4', '2024-01-01', '2024-06-30'),
  ('b1610000-0000-4000-8000-000000000003', :'bob',   'b1610000-0000-4000-8000-000000000001',
   'b1610000-0000-4000-8000-000000000002', 'EURUSD', 'H1', '2025-01-01', '2025-06-30');

insert into public.backtest_trades
  (backtest_id, user_id, direction, entry_price, exit_price, instrument, pnl, r_multiple, session, traded_at)
values
  ('a1610000-0000-4000-8000-000000000003', :'alice', 'long', 1.1, 1.2, 'EURUSD', 100, 1, 'London', '2025-02-01'),
  ('b1610000-0000-4000-8000-000000000003', :'bob',   'short', 1.2, 1.1, 'EURUSD', 100, 1, 'London', '2025-02-01');

insert into public.stress_tests (id, user_id, backtest_id) values
  ('a1610000-0000-4000-8000-000000000004', :'alice', 'a1610000-0000-4000-8000-000000000003'),
  ('b1610000-0000-4000-8000-000000000004', :'bob',   'b1610000-0000-4000-8000-000000000003');

insert into public.journal_entries
  (id, user_id, strategy_id, direction, entry_price, exit_price, instrument, outcome, session, traded_at, notes)
values
  ('a1610000-0000-4000-8000-000000000005', :'alice', 'a1610000-0000-4000-8000-000000000001',
   'long', 1.1, 1.2, 'EURUSD', 'win', 'London', '2025-03-01', 'with strategy'),
  ('a1610000-0000-4000-8000-000000000015', :'alice', null,
   'long', 1.1, 1.0, 'EURUSD', 'loss', 'London', '2025-03-02', 'discretionary'),
  ('b1610000-0000-4000-8000-000000000005', :'bob',   'b1610000-0000-4000-8000-000000000001',
   'short', 1.2, 1.1, 'EURUSD', 'win', 'New York', '2025-03-01', 'bob');

insert into public.alerts (id, user_id, strategy_id, name, instrument, timeframe) values
  ('a1610000-0000-4000-8000-000000000006', :'alice', 'a1610000-0000-4000-8000-000000000001', 'linked', 'EURUSD', 'H1'),
  ('a1610000-0000-4000-8000-000000000016', :'alice', null, 'unlinked', 'EURUSD', 'H1'),
  ('b1610000-0000-4000-8000-000000000006', :'bob',   'b1610000-0000-4000-8000-000000000001', 'bob', 'EURUSD', 'H1');

insert into public.trade_adherence (entry_id, user_id, overall_score) values
  ('a1610000-0000-4000-8000-000000000005', :'alice', 80),
  ('b1610000-0000-4000-8000-000000000005', :'bob',   60);

insert into public.adherence_violations (id, entry_id, user_id, category, type, r_cost) values
  ('a1610000-0000-4000-8000-000000000007', 'a1610000-0000-4000-8000-000000000005', :'alice', 'risk', 'oversized', 0.5),
  ('b1610000-0000-4000-8000-000000000007', 'b1610000-0000-4000-8000-000000000005', :'bob',   'exit', 'early', 0.2);

insert into public.journal_entry_images
  (id, entry_id, user_id, storage_path, content_type, byte_size, caption, position)
values
  ('a1610000-0000-4000-8000-000000000008', 'a1610000-0000-4000-8000-000000000005', :'alice',
   :'alice' || '/a/1.png', 'image/png', 2048, 'entry', 0),
  ('a1610000-0000-4000-8000-000000000018', 'a1610000-0000-4000-8000-000000000005', :'alice',
   :'alice' || '/a/2.png', 'image/png', 4096, 'exit', 1),
  ('b1610000-0000-4000-8000-000000000008', 'b1610000-0000-4000-8000-000000000005', :'bob',
   :'bob' || '/b/1.png', 'image/png', 1024, '', 0);

create temporary table valid_data as select * from pg_temp.data_digest();
create temporary table constraints_at_0015 as select pg_temp.constraint_digest() as d;

-- ---------------------------------------------------------------------------
-- A. A pre-existing cross-tenant row: 0016 must refuse and change nothing
-- ---------------------------------------------------------------------------

savepoint with_bad_rows;

-- Two rows the pre-0016 schema accepted and 0016 must not: an alert of Alice's
-- on Bob's strategy, and an image of Alice's on Bob's journal entry.
insert into public.alerts (user_id, strategy_id, name, instrument, timeframe)
values (:'alice', 'b1610000-0000-4000-8000-000000000001', 'planted', 'EURUSD', 'H1');
insert into public.journal_entry_images (entry_id, user_id, storage_path, content_type, byte_size)
values ('b1610000-0000-4000-8000-000000000005', :'alice', :'alice' || '/planted.png', 'image/png', 1);

create temporary table bad_data as select * from pg_temp.data_digest();
create temporary table refusal as select * from pg_temp.run_migration(:'migration');

\pset footer off
\echo 'A. 0016 run against a database holding two cross-tenant rows reported:'
select state, message, detail from refusal;

select ('MIGRATION FAIL (A): 0016 did not raise its guard error; got ' || state || ': ' ||
        coalesce(message, ''))::uuid
from refusal
where state <> 'P0001'
   or message not like '0016 refused: 2 child row(s) reference a parent owned by a different user%'
   or message not like '%Nothing was changed.';

select ('MIGRATION FAIL (A): the refusal does not name both relationships: ' || coalesce(detail, ''))::uuid
from refusal
where detail not like '%alerts.strategy_id -> strategies: 1 owned by a different user, 0 with no parent%'
   or detail not like '%journal_entry_images.entry_id -> journal_entries: 1 owned by a different user, 0 with no parent%'
   or detail like '%journal_entries.strategy_id%';

select ('MIGRATION FAIL (A): a refused 0016 changed data in ' || a.tbl)::uuid
from bad_data a join pg_temp.data_digest() b using (tbl)
where (a.n, a.digest) is distinct from (b.n, b.digest);

select ('MIGRATION FAIL (A): a refused 0016 changed the constraints; now:' || E'\n' ||
        pg_temp.constraint_digest())::uuid
from constraints_at_0015 where d is distinct from pg_temp.constraint_digest();

rollback to savepoint with_bad_rows;

select ('MIGRATION FAIL: rolling back part A did not restore the valid seed in ' || a.tbl)::uuid
from valid_data a join pg_temp.data_digest() b using (tbl)
where (a.n, a.digest) is distinct from (b.n, b.digest);

-- ---------------------------------------------------------------------------
-- B. Valid data only: 0016 applies and every row is unchanged
-- ---------------------------------------------------------------------------

\echo 'B. Applying 0016 to valid data.'
\ir ../../supabase/migrations/0016_parent_ownership.sql

select ('MIGRATION FAIL (B): 0016 changed data in ' || a.tbl || ' (' || a.n || ' rows before, ' ||
        b.n || ' after)')::uuid
from valid_data a join pg_temp.data_digest() b using (tbl)
where (a.n, a.digest) is distinct from (b.n, b.digest);

select ('MIGRATION FAIL (B): expected 7 composite keys after 0016, found ' || count(*))::uuid
from pg_constraint
where contype = 'f'
  and conname in (
    'journal_entries_strategy_id_user_id_fkey', 'alerts_strategy_id_user_id_fkey',
    'backtests_strategy_version_id_user_id_fkey', 'stress_tests_backtest_id_user_id_fkey',
    'trade_adherence_entry_id_user_id_fkey', 'adherence_violations_entry_id_user_id_fkey',
    'journal_entry_images_entry_id_user_id_fkey')
having count(*) <> 7;

select ('MIGRATION FAIL (B): a single-column key survived 0016: ' || conname)::uuid
from pg_constraint
where contype = 'f'
  and conname in (
    'journal_entries_strategy_id_fkey', 'alerts_strategy_id_fkey',
    'backtests_strategy_version_id_fkey', 'stress_tests_backtest_id_fkey',
    'trade_adherence_entry_id_fkey', 'adherence_violations_entry_id_fkey',
    'journal_entry_images_entry_id_fkey');

create temporary table constraints_at_0016 as select pg_temp.constraint_digest() as d;

-- ---------------------------------------------------------------------------
-- C. Applying it again changes nothing
-- ---------------------------------------------------------------------------

\echo 'C. Applying 0016 a second time.'
\ir ../../supabase/migrations/0016_parent_ownership.sql

select ('MIGRATION FAIL (C): re-running 0016 changed data in ' || a.tbl)::uuid
from valid_data a join pg_temp.data_digest() b using (tbl)
where (a.n, a.digest) is distinct from (b.n, b.digest);

select ('MIGRATION FAIL (C): re-running 0016 changed the constraints; now:' || E'\n' ||
        pg_temp.constraint_digest())::uuid
from constraints_at_0016 where d is distinct from pg_temp.constraint_digest();

\echo 'Migration 0016 tests passed: it refused, changing nothing, with a cross-tenant'
\echo 'row present; it preserved every valid row byte-for-byte; and a second run was a'
\echo 'no-op. The transaction rolls back, leaving the database at 0015.'

rollback;
