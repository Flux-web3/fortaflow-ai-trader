-- Rollback for 0027 (SPR-08: journal attribution, explicit trade times, import batches,
-- journal event log). LOCAL OR STAGING ONLY; never production without a separate owner
-- decision. 0027 has not been applied to production.
--
-- Drops everything 0027 created and the columns it added to journal_entries. Pre-existing
-- journal data is not touched: 0027 rewrote no existing row, and every pre-0027 column is
-- left exactly as it was.
--
-- WHAT IS LOST: every version attribution, every entry/exit wall-clock time and zone, the
-- actual-risk and stop-price values, the import batch and import row records (raw CSV
-- cells), and the whole journal event log (original values and correction history).
-- Because that log is the audit record, this script REFUSES to run while any of that data
-- exists, unless the operator opts in for this transaction:
--
--   set local fortaflow.rollback_discard_journal_attribution = 'on';
--
-- tests/sql/journal_attribution_rollback_parity.sql proves the catalog returns exactly to
-- its pre-0027 state (at 0026 and at 0024), and that the refusal works.
--
--   psql "$DATABASE_URL" -X -v ON_ERROR_STOP=1 --single-transaction -f supabase/rollback/0027_rollback.sql
-- No BEGIN/COMMIT here, so the parity test can run it inside its own transaction.

do $$
begin
  if coalesce(current_setting('fortaflow.rollback_discard_journal_attribution', true), '') <> 'on' and (
       exists (select 1 from public.journal_entry_events)
       or exists (select 1 from public.journal_import_batches)
       or exists (select 1 from public.journal_entries
                  where strategy_version_id is not null or entered_local is not null or exited_local is not null
                     or actual_risk_pct is not null or stop_price is not null or import_batch_id is not null))
  then
    raise exception '0027 rollback refused: journal attribution data, import records or journal events exist and would be destroyed. Set fortaflow.rollback_discard_journal_attribution = ''on'' for this transaction to proceed.'
      using errcode = '55000';
  end if;
end;
$$;

drop trigger if exists journal_entries_log on public.journal_entries;
drop trigger if exists journal_entries_guard on public.journal_entries;

drop function if exists public.import_journal_batch(jsonb, jsonb, boolean);

drop table if exists public.journal_entry_events;
drop table if exists public.journal_import_rows;
alter table public.journal_entries drop constraint if exists journal_entries_import_batch_fkey;
drop table if exists public.journal_import_batches;

drop index if exists public.journal_entries_import_fingerprint_key;
drop index if exists public.journal_entries_user_entered_at_idx;
drop index if exists public.journal_entries_import_batch_id_idx;
drop index if exists public.journal_entries_strategy_version_id_idx;

alter table public.journal_entries
  drop constraint if exists journal_entries_version_strategy_fkey,
  drop constraint if exists journal_entries_version_owner_fkey,
  drop constraint if exists journal_entries_import_pair_check,
  drop constraint if exists journal_entries_import_fingerprint_check,
  drop constraint if exists journal_entries_stop_side_check,
  drop constraint if exists journal_entries_actual_risk_pct_check,
  drop constraint if exists journal_entries_exit_after_entry_check,
  drop constraint if exists journal_entries_offsets_check,
  drop constraint if exists journal_entries_local_time_needs_zone_check,
  drop constraint if exists journal_entries_time_zone_check,
  drop constraint if exists journal_entries_time_zone_kind_check;

alter table public.journal_entries
  drop column if exists import_row_fingerprint,
  drop column if exists import_batch_id,
  drop column if exists stop_price,
  drop column if exists actual_risk_pct,
  drop column if exists exited_offset_seconds,
  drop column if exists entered_offset_seconds,
  drop column if exists exited_at,
  drop column if exists entered_at,
  drop column if exists time_zone,
  drop column if exists time_zone_kind,
  drop column if exists exited_local,
  drop column if exists entered_local,
  drop column if exists strategy_version_id;

drop function if exists public.journal_import_fingerprint(text, integer, text);
drop function if exists public.journal_row_source_hash(text[]);
drop function if exists public.journal_no_truncate();
drop function if exists public.journal_append_only();
drop function if exists public.journal_entries_log();
drop function if exists public.journal_entries_guard();
drop function if exists public.journal_attribution_problem(uuid, uuid, uuid, timestamptz);
drop function if exists public.journal_resolve_local_time(timestamp, text, text, integer);
drop function if exists public.journal_valid_zone(text);
drop function if exists public.journal_parse_offset(text);

do $$
begin
  if pg_catalog.to_regclass('supabase_migrations.schema_migrations') is not null then
    delete from supabase_migrations.schema_migrations where version = '0027';
  end if;
end;
$$;
