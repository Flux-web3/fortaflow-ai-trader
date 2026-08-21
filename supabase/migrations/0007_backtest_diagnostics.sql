-- ---------------------------------------------------------------------------
-- 0007  Backtest provenance
-- ---------------------------------------------------------------------------
-- Adds one column: what a backtest actually tested.
--
-- Until now a run stored its metrics and nothing about how they were produced,
-- which was survivable while the numbers came from a simulator — there was no
-- provenance to record. Now that runs replay real price data there is a great deal
-- of it, and most of it is the kind a trader has to see to interpret the result:
--
--   * which of their rules could not be measured from price bars, so the test was
--     looser than the strategy they actually trade;
--   * which defaults were substituted for a stop or target the parser could not
--     read;
--   * the spread, slippage and commission assumed, none of which came from their
--     broker;
--   * the price source and the window served, which can be narrower than the one
--     requested when the provider will not reach that far back.
--
-- Storing it rather than recomputing it: the same strategy re-parsed next month may
-- skip a different set of rules, and a stored run has to keep explaining itself in
-- the terms it was actually run under. A result whose caveats drift is worse than
-- one with none, because the trader has already decided to trust it.
--
-- jsonb and not a set of columns because the shape belongs to the engine and will
-- change as it learns to evaluate more rule types. A column per field would mean a
-- migration every time the engine improves.

alter table public.backtests
  add column if not exists diagnostics jsonb not null default '{}'::jsonb;

comment on column public.backtests.diagnostics is
  'How this run was produced: rules skipped as untestable, defaults substituted, '
  'costs assumed, price source and window served. Written by the engine, never by '
  'the client. Shape is src/lib/backtest/engine.ts BacktestDiagnostics.';

-- No policy changes. `diagnostics` sits on a table whose row-level security already
-- scopes every read and write to the owning account, and a new column inherits that
-- rather than needing its own grant.
