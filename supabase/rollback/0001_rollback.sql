-- Rollback for 0001_initial_schema.sql
--
-- Run this only if you want to wipe the FortaFlow schema and start clean.
-- IT DELETES ALL DATA IN THESE TABLES. There is no undo.
--
-- WHY THIS FILE IS NOT IN ../migrations/
--   Because `supabase db push` would have run it. The CLI sweeps every .sql in
--   migrations/ in sorted order and reads a version from the numeric prefix, so
--   this file was version 0001 — the same as 0001_initial_schema.sql — and sorted
--   directly after it. On a project with no recorded migration history, which is
--   this one, push meant: build the schema, drop the schema, then apply 0002-0007
--   to what was left. Teardown SQL does not belong anywhere a deploy tool looks.
--   Paste it into the SQL Editor by hand, on purpose, or not at all.
--
-- Registered users are NOT deleted — auth.users is Supabase's own table and is
-- left alone. Dropping profiles just removes their FortaFlow profile rows, which
-- the signup trigger recreates on next signup. To remove users themselves, use
-- Authentication -> Users in the dashboard.

-- The trigger has to go before the function it calls.
drop trigger if exists on_auth_user_created on auth.users;
drop function if exists handle_new_user();

-- CASCADE on the tables takes their own triggers, indexes and policies with them.
drop table if exists stress_tests          cascade;
drop table if exists adherence_violations  cascade;
drop table if exists trade_adherence       cascade;
drop table if exists journal_entries       cascade;
drop table if exists alerts                cascade;
drop table if exists backtest_trades       cascade;
drop table if exists backtests             cascade;
drop table if exists strategy_versions     cascade;
drop table if exists strategies            cascade;
drop table if exists profiles              cascade;

drop function if exists touch_updated_at();

-- Types last: the tables above depend on them.
drop type if exists robustness_band;
drop type if exists scenario_status;
drop type if exists adherence_category;
drop type if exists trade_outcome;
drop type if exists alert_channel;
drop type if exists alert_status;
drop type if exists backtest_status;
drop type if exists timeframe;
drop type if exists trading_session;
drop type if exists strategy_status;
drop type if exists direction;
