-- Rollback for 0028 (SPR-09: backtest attempts, operational health). LOCAL OR STAGING ONLY;
-- never production without a separate owner decision. 0028 has not been applied to production.
--
-- LOST: the attempt history (operational only; no result, strategy or journal data) and any
-- approved thresholds. `backtests` and every other table are untouched. If 0030 is applied,
-- roll 0030 back first (it reads backtest_attempts); this script refuses otherwise.
--
--   psql "$DATABASE_URL" -X -v ON_ERROR_STOP=1 --single-transaction -f supabase/rollback/0028_rollback.sql
do $$
begin
  if to_regclass('public.product_events') is not null then
    raise exception '0028 rollback refused: 0030 is applied and reads backtest_attempts; roll 0030 back first.'
      using errcode = '55000';
  end if;
end;
$$;
drop function if exists public.ops_backtest_outcomes(timestamptz, timestamptz);
drop function if exists public.ops_health_snapshot();
drop table if exists public.ops_thresholds;
drop function if exists public.finish_backtest_attempt(uuid, text, text, uuid);
drop function if exists public.advance_backtest_attempt(uuid, text, text, integer);
drop function if exists public.begin_backtest_attempt(uuid, timeframe);
drop table if exists public.backtest_attempts;
