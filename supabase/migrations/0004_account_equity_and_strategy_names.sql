-- ---------------------------------------------------------------------------
-- 0004 — three columns the derived screens need, and could not fake.
--
-- Run after 0003. Idempotent: every statement guards itself, so re-running it
-- on a project that already has these columns changes nothing.
--
-- Why each one exists:
--
-- 1. profiles.starting_equity
--    The dashboard shows "Account equity" and a drawdown percentage. Both need
--    a balance to measure against, and nothing in the schema held one — the
--    figure used to come from a hard-coded mock snapshot. A percentage drawdown
--    with no denominator is not a number that can be derived; it has to be told
--    to us. Settings → Account now asks for it.
--
--    10000 is the default because it is the most common demo balance and makes
--    the percentages legible immediately, not because it is anyone's real
--    account. Users change it in Settings.
--
-- 2. journal_entries.strategy_name
-- 3. alerts.strategy_name
--    strategy_id is `on delete set null` on both tables, so deleting a strategy
--    silently erased which strategy every past trade was taken under. A journal
--    is a historical record — "I took this under NY Breakout" stays true after
--    the strategy is deleted, and losing it makes the entry less useful than
--    the paper notebook it replaces. The name is snapshotted at write time and
--    used as the fallback when the live row is gone.
--
--    Reads still prefer the joined name when the strategy exists, so renaming a
--    strategy updates the library rather than leaving stale copies behind. The
--    snapshot is a fallback, not the source of truth.
-- ---------------------------------------------------------------------------

alter table public.profiles
  add column if not exists starting_equity numeric(14, 2) not null default 10000;

alter table public.journal_entries
  add column if not exists strategy_name text not null default '';

alter table public.alerts
  add column if not exists strategy_name text not null default '';

-- Backfill the snapshots for rows written before this migration. Only touches
-- rows that still have a live strategy and an empty snapshot, so it is safe to
-- re-run and never overwrites a name that is already recorded.
update public.journal_entries as j
   set strategy_name = s.name
  from public.strategies as s
 where j.strategy_id = s.id
   and j.strategy_name = '';

update public.alerts as a
   set strategy_name = s.name
  from public.strategies as s
 where a.strategy_id = s.id
   and a.strategy_name = '';
