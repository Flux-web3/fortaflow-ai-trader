-- Rollback for 0008_integrations.sql
--
-- Run this only to remove the provider integration layer entirely.
-- IT DELETES EVERY CONNECTED PROVIDER ACCOUNT AND ALL SYNCED HISTORY. There is
-- no undo. Re-syncing afterwards re-fetches whatever the provider will still
-- serve, which is less than what was here: Binance's futures income endpoint
-- goes back three months, and history older than a provider's horizon is gone
-- for good.
--
-- WHY THIS FILE IS NOT IN ../migrations/
--   Because `supabase db push` would have run it. The CLI sweeps every .sql in
--   migrations/ in sorted order and reads a version from the numeric prefix, so
--   this file would be version 0008 — the same as 0008_integrations.sql — and
--   sorted directly after it: build the schema, then immediately drop it.
--   Teardown SQL does not belong anywhere a deploy tool looks. Paste it into the
--   SQL Editor by hand, on purpose, or not at all. Same reasoning as
--   0001_rollback.sql.
--
-- WHAT THIS DELIBERATELY LEAVES ALONE
--   * auth.users — Supabase's own table.
--   * broker_connections, broker_trades, broker_credentials and every other
--     object from 0001-0007. 0008 was additive, so undoing it means dropping only
--     what 0008 created. The legacy MetaApi/cTrader path is still live and still
--     read by the `broker` Edge Function.
--   * public.touch_updated_at() — created by 0001 and used by tables that are
--     staying. Dropping it would break every one of them.

-- Functions first: they name provider_sync_jobs in their return type, so the
-- table cannot be dropped while they exist unless the drop cascades — and a
-- cascade there would be a cascade whose extent nobody reviewed.
drop function if exists public.provider_claim_sync_jobs(integer, timestamptz, integer, integer);
drop function if exists public.provider_count_runnable_sync_jobs(timestamptz, integer);

-- CASCADE on each table takes its own indexes, policies, triggers and the
-- foreign keys pointing at it. Children before parents anyway, so that the order
-- reads as the dependency graph rather than relying on the cascade.
drop table if exists public.provider_sync_cursors  cascade;
drop table if exists public.provider_sync_jobs     cascade;
drop table if exists public.provider_transactions  cascade;
drop table if exists public.provider_balances      cascade;
drop table if exists public.provider_positions     cascade;
drop table if exists public.provider_executions    cascade;
drop table if exists public.provider_orders        cascade;
drop table if exists public.provider_instruments   cascade;
drop table if exists public.provider_credentials   cascade;
drop table if exists public.provider_accounts      cascade;
drop table if exists public.provider_connections   cascade;

-- Types last: the tables above depend on them. Every one of these was created by
-- 0008, and none is shared with 0006's broker_platform / broker_connection_status
-- or with 0001's direction / backtest_status, which is the reason 0008 created its
-- own rather than reusing the ones whose labels happened to match.
drop type if exists provider_job_status;
drop type if exists provider_sync_mode;
drop type if exists provider_transaction_status;
drop type if exists provider_transaction_kind;
drop type if exists provider_margin_mode;
drop type if exists provider_liquidity;
drop type if exists provider_time_in_force;
drop type if exists provider_order_status;
drop type if exists provider_order_type;
drop type if exists provider_position_side;
drop type if exists provider_side;
drop type if exists provider_instrument_kind;
drop type if exists provider_account_segment;
drop type if exists provider_environment;
drop type if exists provider_connection_status;
