-- ===========================================================================
-- 0030 - SPR-09: first-party product measurement (FFB-021), OFF until approved
--
-- WHAT
-- The canonical event names of "10 Product Analytics Event Taxonomy", recorded in this
-- database from server-owned facts, plus KPI functions for the owner. No vendor, no
-- cookie, no third party.
--
-- FAIL-CLOSED, TWICE
--   * product_measurement_settings.enabled is false and cannot become true without a notice
--     version, a retention period and a privacy-review reference (all owner decisions);
--   * nothing is recorded for a user who has not granted consent for that notice version.
--     Revoking stops recording at once.
-- With either missing, every trigger below returns without writing.
--
-- NEVER IN THE WAY: a failure while recording is swallowed (and shows up as a gap in
-- product_event_coverage). Saving a strategy or a run never depends on measurement.
--
-- PRIVACY: properties are an allow-list of fixed words per event (product_event_types). Free
-- text, numbers, symbols, names, prices, sizes, results and account identifiers cannot be
-- stored: anything not on the list is refused.
--
-- NAMES NOT YET IN THE CANONICAL TAXONOMY (proposed, see docs/product/product-measurement.md):
-- strategy_rules_confirmed and planned_vs_actual_viewed. AC-017.1 requires both facts and the
-- taxonomy page names neither.
--
-- INDEPENDENCE: needs 0022, 0024 and 0028. The 0027 triggers are created only when 0027 exists.
-- ===========================================================================

do $$
begin
  if to_regclass('public.backtest_attempts') is null or to_regclass('public.strategy_drafts') is null
     or to_regclass('public.strategy_version_confirmations') is null then
    raise exception '0030: apply 0022, 0024 and 0028 first.';
  end if;
end;
$$;

create table public.product_measurement_settings (
  id                 boolean primary key default true check (id),
  enabled            boolean not null default false,
  enabled_at         timestamptz,
  environment        text not null default 'development' check (environment in ('development', 'staging', 'production')),
  notice_version     text check (btrim(notice_version) <> ''),
  retention_days     integer check (retention_days > 0),
  privacy_review_ref text check (btrim(privacy_review_ref) <> ''),
  constraint product_measurement_needs_approval check (
    not enabled or (enabled_at is not null and notice_version is not null
                    and retention_days is not null and privacy_review_ref is not null))
);
insert into public.product_measurement_settings default values;

create table public.product_event_types (
  event         text not null check (event ~ '^[a-z][a-z0-9_]*$'),
  event_version integer not null default 1,
  source        text not null check (source in ('server', 'client')),
  trigger_fact  text not null,
  -- { "property": ["allowed", "values"] }
  properties    jsonb not null default '{}'::jsonb check (jsonb_typeof(properties) = 'object'),
  canonical     boolean not null default true,
  primary key (event)
);
comment on column public.product_event_types.canonical is
  'false: a proposed name, needed by AC-017.1 but absent from the canonical taxonomy page.';

insert into public.product_event_types (event, source, trigger_fact, properties, canonical) values
  ('strategy_draft_created', 'server', 'A builder draft row, or a strategy''s first version, commits',
     '{"creation_mode": ["builder_draft", "strategy"]}', true),
  ('strategy_version_saved', 'server', 'An immutable version row commits',
     '{"version_number_bucket": ["first", "later"]}', true),
  ('strategy_rules_confirmed', 'server', 'A version confirmation row commits', '{}', false),
  ('backtest_submitted', 'server', 'An attempt is accepted (0028)',
     '{"timeframe_category": ["intraday", "daily_or_longer"]}', true),
  ('backtest_completed', 'server', 'A run becomes complete',
     '{"sizing": ["contract", "indicative", "unknown"], "provenance_complete": ["yes", "no"]}', true),
  ('backtest_failed', 'server', 'An attempt finishes as failed (0028)',
     '{"stage": ["data", "replay", "save"], "error_category": ["provider_timeout", "provider_rate_limited", "provider_error", "provider_incomplete", "window_too_large", "not_eligible", "engine_rejected", "save_failed", "network", "unknown", "cancelled_by_user"]}', true),
  ('backtest_cancelled', 'server', 'An attempt finishes as cancelled (0028)',
     '{"stage": ["data", "replay", "save"]}', true),
  ('journal_trade_created', 'server', 'A journal entry row commits',
     '{"entry_method": ["manual", "provider", "import"]}', true),
  ('csv_import_confirmed', 'server', 'An import batch row commits (0027)', '{}', true),
  ('trade_attribution_confirmed', 'server', 'A journal entry gains a strategy version (0027)', '{}', true),
  ('backtest_result_viewed', 'client', 'A stored, complete run''s report becomes visible',
     '{"evaluation_mode": ["automated"]}', true),
  -- Stress scenarios are computed in the browser and never stored, so there is no server
  -- fact to record. Client-sourced, and labelled so.
  ('stress_scenario_completed', 'client', 'Stress scenarios finish for a stored, complete run', '{}', true),
  ('planned_vs_actual_viewed', 'client', 'The planned-versus-actual panel becomes visible for an attributed trade', '{}', false);

create table public.product_measurement_consents (
  id             uuid primary key default gen_random_uuid(),
  user_id        uuid not null references auth.users (id) on delete cascade,
  purpose        text not null default 'product_measurement' check (purpose = 'product_measurement'),
  notice_version text not null,
  state          text not null check (state in ('granted', 'revoked')),
  surface        text not null default 'settings' check (surface in ('settings')),
  recorded_at    timestamptz not null default clock_timestamp()
);
comment on table public.product_measurement_consents is
  'SPR-09: append-only consent history (NAC-001.2). The latest row for the current notice version decides.';
create index product_measurement_consents_user_idx on public.product_measurement_consents (user_id, recorded_at desc);

create table public.product_events (
  event_id      uuid primary key,
  event         text not null references public.product_event_types (event),
  event_version integer not null,
  user_id       uuid not null references auth.users (id) on delete cascade,
  source        text not null check (source in ('server', 'client')),
  environment   text not null,
  occurred_at   timestamptz not null default now(),
  -- The row the event is about (a random id such as a run's), so KPIs can tie a view to a run.
  subject_id    uuid not null,
  properties    jsonb not null default '{}'::jsonb
);
comment on table public.product_events is
  'SPR-09: product measurement events. user_id is the random account id and is removed with the account.';
create index product_events_user_idx on public.product_events (user_id, occurred_at);
create index product_events_event_idx on public.product_events (event, occurred_at);
create index product_events_subject_idx on public.product_events (subject_id, event);

create table public.product_measurement_exclusions (
  user_id uuid primary key references auth.users (id) on delete cascade,
  reason  text not null check (reason in ('employee', 'test_account', 'automation'))
);

-- Price sources whose rights are approved for evaluation. EMPTY: none is approved today, so
-- the North Star is honestly zero until the owner adds one.
create table public.approved_evaluation_sources (
  source        text primary key check (btrim(source) <> ''),
  approval_ref  text not null check (btrim(approval_ref) <> ''),
  approved_at   timestamptz not null
);

alter table public.product_measurement_settings enable row level security;
alter table public.product_event_types enable row level security;
alter table public.product_measurement_consents enable row level security;
alter table public.product_events enable row level security;
alter table public.product_measurement_exclusions enable row level security;
alter table public.approved_evaluation_sources enable row level security;
revoke all on public.product_measurement_settings, public.product_event_types, public.product_measurement_consents,
  public.product_events, public.product_measurement_exclusions, public.approved_evaluation_sources
  from public, anon, authenticated;
-- A person can read (and export) what is held about them. Nothing is writable directly.
create policy "own rows" on public.product_measurement_consents for select to authenticated using ((select auth.uid()) = user_id);
create policy "own rows" on public.product_events for select to authenticated using ((select auth.uid()) = user_id);
grant select on public.product_measurement_consents, public.product_events to authenticated;

-- ---------------------------------------------------------------------------
-- Recording
-- ---------------------------------------------------------------------------
create function public.product_measurement_allowed(p_user uuid)
returns boolean language sql stable security definer set search_path = '' as $$
  select coalesce((
    select s.enabled and (
      select c.state = 'granted' from public.product_measurement_consents c
      where c.user_id = p_user and c.notice_version = s.notice_version
      order by c.recorded_at desc, c.id desc limit 1)
    from public.product_measurement_settings s), false)
$$;

-- The one writer. Refuses anything not on the allow-list; the same event_id is stored once.
create function public.product_event_write(p_user uuid, p_event text, p_event_id uuid, p_source text, p_subject uuid, p_properties jsonb)
returns boolean language plpgsql security definer set search_path = '' as $$
declare
  t public.product_event_types;
  k text;
begin
  if not public.product_measurement_allowed(p_user) then return false; end if;
  select * into t from public.product_event_types e where e.event = p_event;
  if not found or t.source <> p_source then
    raise exception 'unknown event for this source' using errcode = '22023';
  end if;
  for k in select jsonb_object_keys(p_properties) loop
    if t.properties -> k is null or not (t.properties -> k) @> jsonb_build_array(p_properties -> k) then
      raise exception 'property not on the allow-list for %', p_event using errcode = '22023';
    end if;
  end loop;
  insert into public.product_events (event_id, event, event_version, user_id, source, environment, subject_id, properties)
  select p_event_id, t.event, t.event_version, p_user, t.source, s.environment, p_subject, p_properties
  from public.product_measurement_settings s
  on conflict (event_id) do nothing;
  return found;
end;
$$;

-- Server events: the id is derived from the event and the row it is about, so a replay or a
-- second trigger firing cannot count twice. Errors never reach the user's own write.
create function public.product_event_from_fact(p_user uuid, p_event text, p_fact uuid, p_properties jsonb default '{}'::jsonb)
returns void language plpgsql security definer set search_path = '' as $$
begin
  if not public.product_measurement_allowed(p_user) then return; end if;
  perform public.product_event_write(p_user, p_event, pg_catalog.md5(p_event || ':' || p_fact::text)::uuid, 'server', p_fact, p_properties);
exception when others then
  return;
end;
$$;

create function public.product_events_on_draft() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if new.strategy_id is null then
    perform public.product_event_from_fact(new.user_id, 'strategy_draft_created', new.id, '{"creation_mode": "builder_draft"}');
  end if;
  return null;
end;
$$;

-- The starter library is written automatically at sign-up. Those versions carry a version-8
-- (name-derived) request id, where a person's save carries a random version-4 one, and are
-- not user activity.
create function public.product_events_on_version() returns trigger
language plpgsql security definer set search_path = '' as $$
declare
  v_first boolean;
begin
  if substr(new.request_id::text, 15, 1) = '8' then return null; end if;
  v_first := not exists (select 1 from public.strategy_versions v where v.strategy_id = new.strategy_id and v.id <> new.id);
  if v_first then
    perform public.product_event_from_fact(new.user_id, 'strategy_draft_created', new.strategy_id, '{"creation_mode": "strategy"}');
  end if;
  perform public.product_event_from_fact(new.user_id, 'strategy_version_saved', new.id,
    jsonb_build_object('version_number_bucket', case when v_first then 'first' else 'later' end));
  return null;
end;
$$;

create function public.product_events_on_confirmation() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  perform public.product_event_from_fact(new.user_id, 'strategy_rules_confirmed', new.id);
  return null;
end;
$$;

create function public.product_events_on_attempt() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if tg_op = 'INSERT' then
    perform public.product_event_from_fact(new.user_id, 'backtest_submitted', new.id,
      jsonb_build_object('timeframe_category', case when new.timeframe in ('D1', 'W1') then 'daily_or_longer' else 'intraday' end));
  elsif old.finished_at is null and new.state = 'failed' then
    perform public.product_event_from_fact(new.user_id, 'backtest_failed', new.id,
      jsonb_build_object('stage', new.stage, 'error_category', new.reason_code));
  elsif old.finished_at is null and new.state = 'cancelled' then
    perform public.product_event_from_fact(new.user_id, 'backtest_cancelled', new.id, jsonb_build_object('stage', new.stage));
  end if;
  return null;
end;
$$;

create function public.product_events_on_backtest() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if new.status = 'complete' and old.status is distinct from new.status then
    perform public.product_event_from_fact(new.user_id, 'backtest_completed', new.id, jsonb_build_object(
      'sizing', case new.diagnostics #>> '{sizing,indicative}' when 'false' then 'contract' when 'true' then 'indicative' else 'unknown' end,
      'provenance_complete', case when new.diagnostics -> 'manifest' is null then 'no' else 'yes' end));
  end if;
  return null;
end;
$$;

create function public.product_events_on_journal() returns trigger
language plpgsql security definer set search_path = '' as $$
declare
  v_row jsonb := to_jsonb(new);
begin
  if tg_op = 'INSERT' then
    perform public.product_event_from_fact(new.user_id, 'journal_trade_created', new.id, jsonb_build_object('entry_method',
      case when v_row ->> 'import_batch_id' is not null then 'import'
           when v_row ->> 'provider_position_external_id' is not null then 'provider' else 'manual' end));
  end if;
  -- strategy_version_id exists only with 0027; read through jsonb so 0030 applies without it.
  if v_row ->> 'strategy_version_id' is not null
     and (tg_op = 'INSERT' or to_jsonb(old) ->> 'strategy_version_id' is null) then
    perform public.product_event_from_fact(new.user_id, 'trade_attribution_confirmed', new.id);
  end if;
  return null;
end;
$$;

create function public.product_events_on_import() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  perform public.product_event_from_fact(new.user_id, 'csv_import_confirmed', new.id);
  return null;
end;
$$;

create trigger product_events_draft after insert on public.strategy_drafts
  for each row execute function public.product_events_on_draft();
create trigger product_events_version after insert on public.strategy_versions
  for each row execute function public.product_events_on_version();
create trigger product_events_confirmation after insert on public.strategy_version_confirmations
  for each row execute function public.product_events_on_confirmation();
create trigger product_events_attempt after insert or update on public.backtest_attempts
  for each row execute function public.product_events_on_attempt();
create trigger product_events_backtest after update on public.backtests
  for each row execute function public.product_events_on_backtest();
create trigger product_events_journal after insert or update on public.journal_entries
  for each row execute function public.product_events_on_journal();
do $$
begin
  if to_regclass('public.journal_import_batches') is not null then
    execute 'create trigger product_events_import after insert on public.journal_import_batches
             for each row execute function public.product_events_on_import()';
  end if;
end;
$$;

-- What the settings screen needs: is measurement on, under which notice, and my choice.
create function public.product_measurement_status()
returns table (enabled boolean, notice_version text, consent text)
language sql stable security definer set search_path = '' as $$
  select s.enabled, s.notice_version, (
    select c.state from public.product_measurement_consents c
    where c.user_id = (select auth.uid()) and c.notice_version = s.notice_version
    order by c.recorded_at desc, c.id desc limit 1)
  from public.product_measurement_settings s where (select auth.uid()) is not null
$$;

-- The notice the person saw is named by the caller and must be the current one.
create function public.record_product_measurement_consent(p_state text, p_notice_version text)
returns void language plpgsql security definer set search_path = '' as $$
declare
  v_user uuid := (select auth.uid());
  s public.product_measurement_settings;
begin
  if v_user is null then raise exception 'sign in first' using errcode = '42501'; end if;
  select * into s from public.product_measurement_settings;
  if p_state = 'granted' and (not s.enabled or s.notice_version is distinct from p_notice_version) then
    raise exception 'consent can only be given to the current notice while measurement is enabled' using errcode = '55000';
  end if;
  insert into public.product_measurement_consents (user_id, notice_version, state) values (v_user, p_notice_version, p_state);
end;
$$;

-- Presentation events only, and only about a record that is the caller's own.
create function public.record_presentation_event(p_event text, p_event_id uuid, p_subject uuid)
returns boolean language plpgsql security definer set search_path = '' as $$
declare
  v_user uuid := (select auth.uid());
  v_ok boolean;
begin
  if v_user is null then raise exception 'sign in first' using errcode = '42501'; end if;
  if p_event in ('backtest_result_viewed', 'stress_scenario_completed') then
    v_ok := exists (select 1 from public.backtests b where b.id = p_subject and b.user_id = v_user and b.status = 'complete');
  elsif p_event = 'planned_vs_actual_viewed' then
    v_ok := exists (select 1 from public.journal_entries j where j.id = p_subject and j.user_id = v_user
                      and to_jsonb(j) ->> 'strategy_version_id' is not null);
  else
    raise exception 'not a presentation event' using errcode = '22023';
  end if;
  if not v_ok then raise exception 'no such record' using errcode = 'P0002'; end if;
  if p_event_id is null then raise exception 'an event id is required' using errcode = '22004'; end if;
  return public.product_event_write(v_user, p_event, p_event_id, 'client', p_subject,
    case when p_event = 'backtest_result_viewed' then '{"evaluation_mode": "automated"}'::jsonb else '{}'::jsonb end);
end;
$$;

-- Deletes events older than the approved retention period. Nothing schedules it yet.
create function public.product_events_purge()
returns bigint language plpgsql security definer set search_path = '' as $$
declare
  v_days integer := (select s.retention_days from public.product_measurement_settings s);
  n bigint;
begin
  if v_days is null then raise exception 'no approved retention period' using errcode = '55000'; end if;
  delete from public.product_events where occurred_at < now() - make_interval(days => v_days);
  get diagnostics n = row_count;
  return n;
end;
$$;

-- ---------------------------------------------------------------------------
-- KPIs (service_role only; aggregates, never a row per person)
-- ---------------------------------------------------------------------------

-- Cohort: people who signed up in [p_from, p_to), consented to measurement, and are not
-- excluded. `cohort_signups` is everyone who signed up, so the uncovered share is visible.
-- FortaFlow confirms a SAVED version, so "saved" precedes "confirmed" here; each step is
-- counted on its own and `reached_all_previous` counts people who did this and every earlier step.
create function public.kpi_activation_funnel(p_from timestamptz, p_to timestamptz)
returns table (step integer, name text, reached bigint, reached_all_previous bigint, eligible bigint, cohort_signups bigint)
language sql stable security definer set search_path = '' as $$
  with signups as (
    select u.id from auth.users u
    where u.created_at >= p_from and u.created_at < p_to
      and not exists (select 1 from public.product_measurement_exclusions x where x.user_id = u.id)
  ), eligible as (
    select s.id from signups s
    where exists (select 1 from public.product_measurement_consents c where c.user_id = s.id and c.state = 'granted')
  ), steps (step, name, event) as (values
    (1, 'strategy created', 'strategy_draft_created'),
    (2, 'version saved', 'strategy_version_saved'),
    (3, 'rules confirmed', 'strategy_rules_confirmed'),
    (4, 'backtest completed', 'backtest_completed'),
    (5, 'result viewed', 'backtest_result_viewed')
  ), did as (
    select distinct e.id, st.step from eligible e join public.product_events pe on pe.user_id = e.id join steps st on st.event = pe.event
  ), upto as (
    select d.id, st.step from steps st join did d on d.step <= st.step group by d.id, st.step having count(*) = st.step
  )
  select st.step, st.name,
         (select count(*) from did d where d.step = st.step),
         (select count(*) from upto u where u.step = st.step),
         (select count(*) from eligible), (select count(*) from signups)
  from steps st order by st.step
$$;

-- North Star: Reproducibly Evaluated Strategies. Row 'reproducibly_evaluated' is the count;
-- the others say how many tested strategies fail each requirement (a strategy can fail
-- several). A strategy counts when one single run meets every requirement.
create function public.kpi_reproducibly_evaluated_strategies()
returns table (measure text, strategies bigint)
language sql stable security definer set search_path = '' as $$
  with runs as (
    select b.strategy_id, b.id,
      exists (select 1 from public.strategy_version_confirmations c join public.strategy_versions v on v.id = c.strategy_version_id
              where c.strategy_version_id = b.strategy_version_id and c.definition_md5 = v.definition_md5) as confirmed,
      b.diagnostics -> 'manifest' -> 'input' ->> 'hex' is not null as provenance,
      exists (select 1 from public.approved_evaluation_sources a where a.source = b.diagnostics #>> '{manifest,dataset,source}') as source_approved,
      coalesce(b.diagnostics #>> '{manifest,dataset,retention}', 'not-retained') <> 'not-retained' as input_retrievable,
      coalesce(b.diagnostics #>> '{sizing,indicative}' = 'false', false) as contract_sizing,
      b.diagnostics #> '{manifest,versions,costModel}' is not null and b.diagnostics #> '{manifest,versions,fillModel}' is not null as cost_and_fill,
      b.diagnostics #> '{manifest,versions,dataQuality}' is not null as quality_checked,
      exists (select 1 from public.product_events e where e.subject_id = b.id and e.event = 'backtest_result_viewed') as viewed,
      exists (select 1 from public.product_events e where e.subject_id = b.id and e.event = 'stress_scenario_completed') as stressed
    from public.backtests b
    where b.status = 'complete'
      and not exists (select 1 from public.product_measurement_exclusions x where x.user_id = b.user_id)
  ), per as (
    select strategy_id,
      bool_or(confirmed and provenance and source_approved and input_retrievable and contract_sizing and cost_and_fill and quality_checked and viewed and stressed) as ok,
      bool_or(confirmed) c1, bool_or(provenance) c2, bool_or(source_approved) c3, bool_or(input_retrievable) c4,
      bool_or(contract_sizing) c5, bool_or(cost_and_fill) c6, bool_or(quality_checked) c7, bool_or(viewed) c8, bool_or(stressed) c9
    from runs group by strategy_id
  ), per_totals as (
    select count(*) total, count(*) filter (where ok) ok, count(*) filter (where c1) n1, count(*) filter (where c2) n2,
      count(*) filter (where c3) n3, count(*) filter (where c4) n4, count(*) filter (where c5) n5, count(*) filter (where c6) n6,
      count(*) filter (where c7) n7, count(*) filter (where c8) n8, count(*) filter (where c9) n9
    from per
  )
  select m.measure, m.n from per_totals t cross join lateral (values
    ('strategies_with_a_completed_run', t.total), ('reproducibly_evaluated', t.ok),
    ('missing_confirmed_rules', t.total - t.n1), ('missing_run_manifest', t.total - t.n2),
    ('missing_approved_data_rights', t.total - t.n3), ('missing_retrievable_input', t.total - t.n4),
    ('missing_contract_sizing', t.total - t.n5), ('missing_cost_and_fill_provenance', t.total - t.n6),
    ('missing_data_quality_check', t.total - t.n7), ('missing_result_view', t.total - t.n8),
    ('missing_stress_review', t.total - t.n9)) m(measure, n)
$$;

-- Return use on day N after sign-up: a new version saved or a backtest completed (the KPI
-- page's "new version and re-evaluation"). Only people whose day N has fully passed count.
create function public.kpi_return_use(p_from timestamptz, p_to timestamptz, p_day integer)
returns table (day integer, returned bigint, eligible bigint, not_yet_measurable bigint)
language sql stable security definer set search_path = '' as $$
  with cohort as (
    select u.id, u.created_at + make_interval(days => p_day) as from_at, u.created_at + make_interval(days => p_day + 1) as to_at
    from auth.users u
    where u.created_at >= p_from and u.created_at < p_to
      and exists (select 1 from public.product_measurement_consents c where c.user_id = u.id and c.state = 'granted')
      and not exists (select 1 from public.product_measurement_exclusions x where x.user_id = u.id)
  )
  select p_day,
    count(*) filter (where c.to_at <= now() and exists (
      select 1 from public.product_events e where e.user_id = c.id and e.occurred_at >= c.from_at and e.occurred_at < c.to_at
        and e.event in ('strategy_version_saved', 'backtest_completed'))),
    count(*) filter (where c.to_at <= now()), count(*) filter (where c.to_at > now())
  from cohort c
$$;

-- Completeness (NAC-005.5): facts that should have produced an event (consented at that
-- moment, measurement on) against events recorded. `missing` above zero means a KPI built on
-- that event is understated and must say so.
create function public.product_event_coverage(p_from timestamptz, p_to timestamptz)
returns table (event text, expected bigint, recorded bigint, missing bigint)
language sql stable security definer set search_path = '' as $$
  with facts (event, user_id, id, at) as (
    select 'strategy_version_saved', v.user_id, v.id, v.created_at from public.strategy_versions v
      where substr(v.request_id::text, 15, 1) is distinct from '8'
    union all select 'strategy_rules_confirmed', c.user_id, c.id, c.confirmed_at from public.strategy_version_confirmations c
    union all select 'backtest_submitted', a.user_id, a.id, a.accepted_at from public.backtest_attempts a
    union all select 'backtest_completed', b.user_id, b.id, b.created_at from public.backtests b where b.status = 'complete'
    union all select 'journal_trade_created', j.user_id, j.id, j.created_at from public.journal_entries j
  ), due as (
    select f.* from facts f cross join public.product_measurement_settings s
    where s.enabled and f.at >= greatest(p_from, s.enabled_at) and f.at < p_to
      and (select c.state from public.product_measurement_consents c
           where c.user_id = f.user_id and c.recorded_at <= f.at and c.notice_version = s.notice_version
           order by c.recorded_at desc, c.id desc limit 1) = 'granted'
  )
  select d.event, count(*), count(e.event_id), count(*) - count(e.event_id)
  from due d left join public.product_events e on e.event = d.event and e.subject_id = d.id
  group by d.event order by d.event
$$;

do $$
declare
  f regprocedure;
begin
  for f in select p.oid::regprocedure from pg_catalog.pg_proc p
           where p.pronamespace = 'public'::regnamespace
             and (p.proname like 'product\_%' or p.proname like 'kpi\_%'
                  or p.proname in ('record_product_measurement_consent', 'record_presentation_event'))
  loop
    execute format('revoke execute on function %s from public, anon, authenticated, service_role', f);
  end loop;
end;
$$;
grant execute on function public.product_measurement_status() to authenticated;
grant execute on function public.record_product_measurement_consent(text, text) to authenticated;
grant execute on function public.record_presentation_event(text, uuid, uuid) to authenticated;
grant execute on function public.product_events_purge() to service_role;
grant execute on function public.kpi_activation_funnel(timestamptz, timestamptz) to service_role;
grant execute on function public.kpi_reproducibly_evaluated_strategies() to service_role;
grant execute on function public.kpi_return_use(timestamptz, timestamptz, integer) to service_role;
grant execute on function public.product_event_coverage(timestamptz, timestamptz) to service_role;
