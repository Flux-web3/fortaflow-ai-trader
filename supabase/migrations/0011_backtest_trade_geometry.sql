-- ---------------------------------------------------------------------------
-- 0011  Backtest trade geometry
-- ---------------------------------------------------------------------------
-- Adds four columns: when a trade closed, where its stop and target sat, and how
-- large it was.
--
-- Until now a stored trade kept its two prices and the moment it opened, which was
-- enough for a table of results and not enough to draw one. Putting trades on the
-- price chart needs a second point in time — an entry marker can be placed from
-- `traded_at`, but the exit marker, the line between them and the stop and target
-- levels the trade was actually managed against have nowhere to come from.
--
-- The engine already computes all four. They were simply dropped on the way to the
-- database, so the only way to see a trade on a chart was to run the backtest again.
-- That is precisely what a stored run must never require: re-running re-parses the
-- strategy, re-fetches the price data and re-applies whatever the engine does today,
-- so the chart would illustrate a different test than the metrics printed beside it.
-- A saved result has to stay explicable in the terms it was produced under.
--
-- WHY `traded_at` IS NOT JOINED BY AN `entry_time`
-- It already is the entry time — the engine assigns `date` and `entryTime` from the
-- same variable, the open of the bar the order filled on, so they cannot drift. A
-- second column would be a copy that eventually disagrees with its original.
--
-- WHY NO `entry_index` / `exit_index`
-- The engine carries both, and they are genuinely useful in memory, but an index is
-- only meaningful against the exact bar array it was computed from and that array is
-- not stored. Persisting one would produce a number that still looks valid after the
-- provider revises a candle or serves a different window, and points at the wrong
-- bar. Both are recoverable from the timestamps, which stay true.
--
-- WHY EVERY COLUMN IS NULLABLE WITH NO DEFAULT
-- Not laziness — it is the shape that decouples this migration from its deploy. Rows
-- written before today have no exit time and no honest value to invent for one, so
-- NULL is the true answer rather than a placeholder. It also means neither ordering
-- can break: the old bundle keeps inserting without these columns because they are
-- nullable, and the new bundle keeps reading old rows because it treats them as
-- optional. A NOT NULL column with no default couples the two deploys in both
-- directions, which is the trap 0009 walked into.
--
-- Columns rather than jsonb, unlike 0007's `diagnostics`: this shape is fixed by what
-- a trade is rather than by what the engine currently knows how to report, and the
-- chart queries these per row.

alter table public.backtest_trades
  add column if not exists exit_time    timestamptz,
  add column if not exists stop_price   numeric(18, 6),
  add column if not exists target_price numeric(18, 6),
  add column if not exists units        numeric(18, 8);

comment on column public.backtest_trades.exit_time is
  'Open of the bar this trade closed on. Nullable: rows written before 0011 have no '
  'honest value. `traded_at` is the matching entry time — there is deliberately no '
  'entry_time column.';

comment on column public.backtest_trades.stop_price is
  'The stop as it stood when the trade opened, before any trailing. Nullable for rows '
  'written before 0011. Used to draw the risk the trade was taken with, so it is the '
  'initial level and not the one that finally closed it.';

comment on column public.backtest_trades.target_price is
  'The take-profit level this trade was managed against. Nullable for rows written '
  'before 0011.';

comment on column public.backtest_trades.units is
  'Position size in instrument units. numeric(18, 8) rather than the (18, 6) used for '
  'prices because crypto sizes are small and fractional — 0.00012345 BTC is a real '
  'position and would round away at six places, while a 100000-unit forex lot still '
  'fits. Nullable for rows written before 0011.';

-- No policy changes. `backtest_trades` already has row-level security scoping every
-- read and write to the owning account, and new columns inherit that rather than
-- needing their own grant. No index either: these are read as part of a backtest's
-- own trade set, which `(backtest_id, traded_at)` from 0001 already covers, and none
-- of the four is ever a search key.
