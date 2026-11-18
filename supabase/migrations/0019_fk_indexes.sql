-- ===========================================================================
-- 0019 — child-side indexes for the four foreign keys whose parent delete, or
-- whose app query, scans the whole child table.
--
-- Depends on 0006, 0012 and 0015 only (they created the four columns). It does
-- not depend on 0016, 0017 or 0018 and applies the same on a database that has
-- them or not: production (0001-0015) and staging (0001-0017) both get exactly
-- these four indexes.
--
-- WHY THESE FOUR, AND ONLY THESE
-- The Supabase performance advisor reports 15 "unindexed foreign keys" on
-- staging and 8 on production. Each was checked against pg_index, its ON
-- DELETE action, the app's queries and a plan on synthetic volume (local
-- PostgreSQL 16 + Supabase shims: 2,000 users, 10k strategies, 20k backtests,
-- 200k backtest trades, 100k journal entries, 30k images, 20k pairings; every
-- delete inside a rolled-back transaction). Timings are the RI trigger time
-- reported by EXPLAIN ANALYZE for one parent row, median of 7 warm runs,
-- without -> with these indexes.
--
--   journal_entries.provider_account_id  ON DELETE SET NULL
--     Reached from the app: removing a connection (integrations
--     actions/connections.ts, purge) cascades to provider_accounts, and each
--     account then runs UPDATE journal_entries SET provider_account_id = NULL
--     WHERE provider_account_id = $1 -- a sequential scan of every trader's
--     journal, the largest user table. 8.86 -> 0.03 ms per account at 100k
--     entries; the scan is linear in table size, the index lookup is not.
--     Partial (IS NOT NULL): manual and imported entries never carry an
--     account, and the RI query's `= $1` implies NOT NULL, so the planner
--     uses it. The app's own read by account (journalService.ts:337) is
--     already served by journal_entries_provider_position_key, because RLS
--     adds user_id first.
--
--   connector_pairings.claimed_device_id  ON DELETE SET NULL
--     Reached from the app: the same connection purge cascades to
--     connector_devices, and each device scans connector_pairings. Pairings
--     are never pruned (one row per pairing code generated), so the table
--     grows with use. 1.71 -> 0.08 ms per device at 20k pairings. Partial,
--     because only a claimed pairing carries a device.
--
--   broker_credentials.user_id  ON DELETE CASCADE
--     The one FK here with an app read on the column: the cTrader token
--     refresh looks up a trader's sibling credentials by user_id
--     (supabase/functions/broker/index.ts:177-179) with the service role, so
--     without the index it reads every trader's credential row (Seq Scan,
--     1,999 of 2,000 rows filtered out -> Index Scan). Cascade trigger
--     0.14 -> 0.01 ms.
--
--   journal_entry_images.user_id  ON DELETE CASCADE
--     Only reached by deleting an auth user (Supabase dashboard / Admin API;
--     the app has no account-deletion path). Included because the table grows
--     with trading activity, unlike the credential tables: 2.43 -> 0.03 ms
--     per user at 30k images, the second-largest trigger in a user delete
--     after journal_entries. Every other user_id foreign key in the schema
--     already leads an index (0001 §12 onwards); this was the one that grows.
--
--   Together: deleting one auth user (every cascade) 24.4 -> 2.5 ms.
--
-- WHAT IS DELIBERATELY NOT INDEXED
--   The ten composite (child_col, user_id) keys from 0009 and 0016
--   (strategy_versions, backtests x2, backtest_trades, alerts, journal_entries,
--   stress_tests, trade_adherence, adherence_violations, journal_entry_images).
--   The advisor wants both columns to lead an index. The RI query is
--   `WHERE child_col = $1 AND user_id = $2`, and child_col is a parent primary
--   key, so the existing index on child_col alone (0001 §12, 0009 §2, 0015 §5,
--   trade_adherence's primary key) already finds the rows; user_id is a filter
--   on at most a handful of them. Measured on the volume above: the generic
--   RI plans use the child_col index, and deleting a strategy (all of its
--   composite cascades and SET NULLs) takes about 1 ms. A second
--   (child_col, user_id) index would
--   only double the write cost to silence an INFO-level lint, as 0016's header
--   already argued.
--
--   provider_credentials.user_id. No app query uses it (every read is by
--   connection_id, the primary key: integrations/runtime.ts:155,
--   actions/connections.ts:750), it is only reached by an auth user delete,
--   and it holds one row per connection, not per trade: 0.23 ms at 2k rows.
--   Revisit if connections per trader grow by orders of magnitude.
--
-- NO INDEX IS DROPPED
-- The advisor also lists 49 "unused" indexes on production. Production was
-- paused and has just been restored: its statistics are minutes old and every
-- table is under 210 kB, so idx_scan = 0 says nothing yet. None is an exact
-- duplicate of another index, and the only left-prefix redundancies are the
-- primary keys under the (id, user_id) unique keys, which back constraints.
--
-- LOCKS, SIZES, AND WHY NOT CONCURRENTLY
-- `supabase db push` runs each migration file in a transaction, and CREATE
-- INDEX CONCURRENTLY cannot run inside a transaction block, so these are plain
-- CREATE INDEX. Each takes a SHARE lock on its table for the build: reads
-- continue, writes to that one table wait until the build finishes. At the
-- time of writing the four tables are empty or near-empty on production
-- (journal_entries, connector_pairings, broker_credentials and
-- journal_entry_images are each <= 48 kB including indexes, reltuples unset),
-- so each build is milliseconds.
--
-- If a table has grown large by the time this is applied, build the index
-- first, outside a transaction, with the same name and definition:
--   create index concurrently if not exists <name> on <table> (...) where ...;
-- then push. The IF NOT EXISTS below is then a no-op. A CONCURRENTLY build that
-- fails leaves an INVALID index behind which IF NOT EXISTS would silently
-- accept by name, so §2 refuses if any of the four is invalid.
--
-- Idempotent: create index if not exists, and a read-only check.
-- Reversible: supabase/rollback/0019_rollback.sql.
-- Tested: tests/sql/fk_indexes.sql (fails before this migration, passes after).
-- ===========================================================================


-- ---------------------------------------------------------------------------
-- 1. The four indexes.
-- ---------------------------------------------------------------------------

-- ON DELETE SET NULL from provider_accounts. Partial: only provider-filed
-- entries carry an account.
create index if not exists journal_entries_provider_account_id_idx
  on public.journal_entries (provider_account_id)
  where provider_account_id is not null;

-- ON DELETE SET NULL from connector_devices. Partial: only claimed pairings
-- carry a device.
create index if not exists connector_pairings_claimed_device_id_idx
  on public.connector_pairings (claimed_device_id)
  where claimed_device_id is not null;

-- ON DELETE CASCADE from auth.users, and the token-refresh sibling lookup.
create index if not exists broker_credentials_user_id_idx
  on public.broker_credentials (user_id);

-- ON DELETE CASCADE from auth.users.
create index if not exists journal_entry_images_user_id_idx
  on public.journal_entry_images (user_id);


-- ---------------------------------------------------------------------------
-- 2. Refuse if an index of that name exists but is not usable.
-- ---------------------------------------------------------------------------
-- IF NOT EXISTS matches by name only. An index left INVALID by an interrupted
-- CREATE INDEX CONCURRENTLY, or one with the right name on the wrong column,
-- would otherwise pass silently and the foreign key would stay unindexed.
do $$
declare
  r record;
begin
  for r in
    select *
    from (values
      ('journal_entries_provider_account_id_idx',  'public.journal_entries'::regclass,      'provider_account_id'::name),
      ('connector_pairings_claimed_device_id_idx', 'public.connector_pairings'::regclass,   'claimed_device_id'::name),
      ('broker_credentials_user_id_idx',           'public.broker_credentials'::regclass,   'user_id'::name),
      ('journal_entry_images_user_id_idx',         'public.journal_entry_images'::regclass, 'user_id'::name)
    ) as t (idx, tbl, col)
  loop
    if not exists (
      select 1
      from pg_index i
      join pg_class c on c.oid = i.indexrelid
      join pg_attribute a on a.attrelid = i.indrelid and a.attnum = i.indkey[0]
      where c.relname = r.idx
        and c.relnamespace = 'public'::regnamespace
        and i.indrelid = r.tbl
        and a.attname = r.col
        and i.indisvalid
        and i.indisready
    ) then
      raise exception '0019 refused: index public.% is missing, invalid, or not led by %.%',
        r.idx, r.tbl, r.col
        using hint = 'Drop it (drop index concurrently if exists public.' || r.idx
                     || ') and re-run this migration.';
    end if;
  end loop;
end;
$$;
