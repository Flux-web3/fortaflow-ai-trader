-- Rollback for 0022 (strategy version confirmations). STAGING OR LOCAL ONLY; never
-- production without a separate owner decision.
--
-- Removes the versions' authoring column (and every authoring record in it), the backtest gate, the confirm function, the confirmations table (and with
-- it every recorded confirmation — that history is lost) and its trigger functions,
-- then the 0022 ledger row where a Supabase ledger exists. 0021 and every earlier
-- object are untouched; tests/sql/confirmation_rollback_parity.sql proves the
-- privileges and triggers on the tables 0022 touched are exactly as before 0022.
--
-- Run as ONE transaction:
--   psql "$DATABASE_URL" -X -v ON_ERROR_STOP=1 --single-transaction -f supabase/rollback/0022_rollback.sql
-- No BEGIN/COMMIT here, so the parity test can run it inside its own transaction.

drop trigger if exists backtests_require_confirmation on public.backtests;
drop function if exists public.backtests_require_confirmation();
drop function if exists public.confirm_strategy_version(uuid, jsonb, jsonb);
drop table if exists public.strategy_version_confirmations;
drop function if exists public.confirmation_immutable();
drop function if exists public.confirmation_cascade_only_delete();
drop function if exists public.confirmation_no_truncate();
alter table public.strategy_versions drop constraint if exists strategy_versions_authoring_shape;
alter table public.strategy_versions drop column if exists authoring;

do $$
begin
  if pg_catalog.to_regclass('supabase_migrations.schema_migrations') is not null then
    delete from supabase_migrations.schema_migrations where version = '0022';
  end if;
end;
$$;
