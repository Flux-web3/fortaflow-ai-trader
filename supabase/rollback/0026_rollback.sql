-- Rollback for 0026 (FFR-070: VIE alerts, recurrence history and watchlists). LOCAL OR
-- STAGING ONLY; never production without a separate owner decision.
--
-- Drops every table and function 0026 created. All rows in them are lost: users'
-- watchlists, saved alert settings, alert history, evaluations, deliveries, ingested
-- observations and the scheduler run log. 0026 altered nothing that existed before it,
-- so there is nothing to restore. Removes the 0026 ledger row where a Supabase ledger
-- exists. tests/sql/vie_alerts_rollback_parity.sql proves the catalog returns exactly to
-- its pre-0026 state.
--
-- BEFORE running it anywhere that has a schedule: disable the vie-alerts schedule first
-- (docs/operations/vie-alerts-runbook.md §Rollback), or the next run fails loudly.
--
--   psql "$DATABASE_URL" -X -v ON_ERROR_STOP=1 --single-transaction -f supabase/rollback/0026_rollback.sql
-- No BEGIN/COMMIT here, so the parity test can run it inside its own transaction.

drop function if exists public.vie_alert_purge(integer);
drop function if exists public.vie_alert_finish_delivery(uuid, integer, text, text, text, integer);
drop function if exists public.vie_alert_claim_deliveries(integer, integer);
drop function if exists public.vie_alert_expire_due(uuid);
drop function if exists public.vie_alert_apply(uuid, uuid, integer, text, timestamptz, text, text, jsonb);
drop function if exists public.vie_alert_release_lease(uuid);
drop function if exists public.vie_alert_renew_lease(uuid, integer);
drop function if exists public.vie_alert_acquire_lease(uuid, integer);

drop table if exists public.vie_alert_run_lease;
drop table if exists public.vie_alert_runs;
drop table if exists public.vie_alert_deliveries;
drop table if exists public.vie_alert_evaluations;
drop table if exists public.vie_alert_events;
drop table if exists public.vie_observations;
drop table if exists public.vie_alert_rules;
drop table if exists public.vie_watchlist_items;
drop table if exists public.vie_watchlists;

drop function if exists public.vie_alert_caps();
drop function if exists public.vie_alert_rule_version();

do $$
begin
  if pg_catalog.to_regclass('supabase_migrations.schema_migrations') is not null then
    delete from supabase_migrations.schema_migrations where version = '0026';
  end if;
end;
$$;
