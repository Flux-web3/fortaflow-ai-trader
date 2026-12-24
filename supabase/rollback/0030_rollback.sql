-- Rollback for 0030 (SPR-09: product measurement). LOCAL OR STAGING ONLY; never production
-- without a separate owner decision. 0030 has not been applied to production.
--
-- No strategy, run or journal data is touched. REFUSES while consent records exist: they are
-- the evidence of what people agreed to. Export them, then opt in for this transaction:
--   set local fortaflow.rollback_discard_measurement = 'on';
do $$
begin
  if coalesce(current_setting('fortaflow.rollback_discard_measurement', true), '') <> 'on'
     and exists (select 1 from public.product_measurement_consents) then
    raise exception '0030 rollback refused: consent records exist. Export them, then set fortaflow.rollback_discard_measurement = ''on''.'
      using errcode = '55000';
  end if;
end;
$$;
drop trigger if exists product_events_draft on public.strategy_drafts;
drop trigger if exists product_events_version on public.strategy_versions;
drop trigger if exists product_events_confirmation on public.strategy_version_confirmations;
drop trigger if exists product_events_attempt on public.backtest_attempts;
drop trigger if exists product_events_backtest on public.backtests;
drop trigger if exists product_events_journal on public.journal_entries;
do $$
begin
  if to_regclass('public.journal_import_batches') is not null then
    execute 'drop trigger if exists product_events_import on public.journal_import_batches';
  end if;
end;
$$;
drop function if exists public.product_event_coverage(timestamptz, timestamptz);
drop function if exists public.kpi_return_use(timestamptz, timestamptz, integer);
drop function if exists public.kpi_reproducibly_evaluated_strategies();
drop function if exists public.kpi_activation_funnel(timestamptz, timestamptz);
drop function if exists public.product_events_purge();
drop function if exists public.record_presentation_event(text, uuid, uuid);
drop function if exists public.record_product_measurement_consent(text, text);
drop function if exists public.product_measurement_status();
drop function if exists public.product_events_on_import();
drop function if exists public.product_events_on_journal();
drop function if exists public.product_events_on_backtest();
drop function if exists public.product_events_on_attempt();
drop function if exists public.product_events_on_confirmation();
drop function if exists public.product_events_on_version();
drop function if exists public.product_events_on_draft();
drop function if exists public.product_event_from_fact(uuid, text, uuid, jsonb);
drop function if exists public.product_event_write(uuid, text, uuid, text, uuid, jsonb);
drop function if exists public.product_measurement_allowed(uuid);
drop table if exists public.approved_evaluation_sources;
drop table if exists public.product_measurement_exclusions;
drop table if exists public.product_events;
drop table if exists public.product_measurement_consents;
drop table if exists public.product_event_types;
drop table if exists public.product_measurement_settings;
