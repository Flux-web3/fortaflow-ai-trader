-- ===========================================================================
-- 0026 — FFR-070: VIE evidence-backed alerts, recurrence history and watchlists.
--
-- Numbered 0026, not 0025: PR #34 (unmerged) owns 0025_mt_managed_gateway.sql, and the
-- Supabase CLI keys migrations by their numeric prefix, so two 0025 files would collide.
-- This file depends on nothing in 0025 and applies cleanly with or without it.
--
-- WHAT IS HERE
--   User-owned (authenticated may read/write their own rows; RLS + composite ownership FKs):
--     vie_watchlists, vie_watchlist_items, vie_alert_rules
--   User-readable, server-written (authenticated may only SELECT their own rows):
--     vie_alert_events, vie_alert_evaluations, vie_alert_deliveries
--   Server-only (no API role but service_role; RLS on, no policy):
--     vie_observations (trusted ingestion), vie_alert_runs (scheduler run log),
--     vie_alert_run_lease (one evaluator at a time)
--   Server-only functions (EXECUTE for service_role only; SECURITY INVOKER, search_path ''):
--     invoker on purpose: service_role already holds the table grants, so definer rights
--     would add privilege and nothing else.
--     vie_alert_acquire_lease, vie_alert_renew_lease, vie_alert_release_lease,
--     vie_alert_apply, vie_alert_expire_due, vie_alert_claim_deliveries,
--     vie_alert_finish_delivery, vie_alert_purge
--
-- SAFETY PROPERTIES THIS FILE ENFORCES (each has a test in tests/sql/vie_alerts.sql)
--   * One alert per episode: dedupe_key is UNIQUE, and at most one OPEN event per
--     (rule, market) via a partial unique index, so concurrent evaluators cannot double-open.
--   * Retries are idempotent: one evaluation row per (rule, market, window); vie_alert_apply
--     does nothing a second time for the same window.
--   * Trusted ownership: every server write derives user_id from the rule row, never from
--     its arguments; child rows carry composite (parent_id, user_id) FKs so a row can never
--     point at another user's parent.
--   * In-app is the only channel (CHECK), attempts are bounded (CHECK <= 5).
--   * Nothing here, or reachable from here, can place, amend or cancel an order.
--
-- Rollback: supabase/rollback/0026_rollback.sql. Parity: tests/sql/vie_alerts_rollback_parity.sql.
-- ===========================================================================

-- ---------------------------------------------------------------------------
-- Watchlists
-- ---------------------------------------------------------------------------
create table if not exists public.vie_watchlists (
  id          uuid primary key default gen_random_uuid(),
  user_id     uuid not null references auth.users (id) on delete cascade,
  name        text not null check (char_length(btrim(name)) between 1 and 80),
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now(),
  constraint vie_watchlists_id_user_id_key unique (id, user_id),
  constraint vie_watchlists_user_name_key unique (user_id, name)
);

create table if not exists public.vie_watchlist_items (
  id            uuid primary key default gen_random_uuid(),
  watchlist_id  uuid not null,
  user_id       uuid not null references auth.users (id) on delete cascade,
  -- Crypto VIE only (AC-VIE-01). MAVI's fx venues/products are a separate domain and are
  -- refused here; inverse perpetuals need separate unit validation and are not yet supported.
  venue         text not null check (venue in ('binance', 'bybit', 'okx')),
  product_type  text not null check (product_type in ('spot', 'linear_perpetual')),
  -- Exactly as the venue publishes it (Binance/Bybit "BTCUSDT", OKX "BTC-USDT",
  -- "BTC-USDT-SWAP"); never guessed or suffixed. Upper-case segments, '-' separated.
  venue_symbol  text not null check (venue_symbol ~ '^[A-Z0-9]+(-[A-Z0-9]+){0,3}$' and char_length(venue_symbol) between 2 and 40),
  base_asset    text not null check (base_asset ~ '^[A-Z0-9]{1,15}$'),
  quote_asset   text not null check (quote_asset ~ '^[A-Z0-9]{1,15}$'),
  instrument_id text generated always as (venue || ':' || product_type || ':' || venue_symbol) stored,
  -- A market never spans products: spot and perpetual of one pair are different markets.
  market_key    text generated always as (product_type || ':' || base_asset || '/' || quote_asset) stored,
  created_at    timestamptz not null default now(),
  constraint vie_watchlist_items_owner_fk foreign key (watchlist_id, user_id)
    references public.vie_watchlists (id, user_id) on delete cascade,
  constraint vie_watchlist_items_unique unique (watchlist_id, venue, product_type, venue_symbol)
);
create index if not exists vie_watchlist_items_user_id_idx on public.vie_watchlist_items (user_id);

-- ---------------------------------------------------------------------------
-- Saved alert settings (user rules)
-- ---------------------------------------------------------------------------
create table if not exists public.vie_alert_rules (
  id                 uuid primary key default gen_random_uuid(),
  user_id            uuid not null references auth.users (id) on delete cascade,
  watchlist_id       uuid not null,
  name               text not null check (char_length(btrim(name)) between 1 and 80),
  timeframe          text not null check (timeframe in ('1m', '5m', '15m', '1h')),
  -- The user's own threshold. Not an approved product default (the VIE spec keeps 3x/5x
  -- as hypotheses); there is deliberately no column default.
  min_multiple       numeric not null check (min_multiple > 1 and min_multiple <= 1000),
  min_venues         integer not null default 1 check (min_venues between 1 and 3),
  cooldown_minutes   integer not null check (cooldown_minutes between 0 and 10080),
  expiry_minutes     integer not null check (expiry_minutes between 1 and 10080),
  quiet_start_minute integer check (quiet_start_minute between 0 and 1439),
  quiet_end_minute   integer check (quiet_end_minute between 0 and 1439),
  channel            text not null default 'in_app' check (channel = 'in_app'),
  enabled            boolean not null default true,
  version            integer not null default 1 check (version >= 1),
  created_at         timestamptz not null default now(),
  updated_at         timestamptz not null default now(),
  constraint vie_alert_rules_quiet_pair check ((quiet_start_minute is null) = (quiet_end_minute is null)),
  constraint vie_alert_rules_id_user_id_key unique (id, user_id),
  constraint vie_alert_rules_owner_fk foreign key (watchlist_id, user_id)
    references public.vie_watchlists (id, user_id) on delete cascade
);
create index if not exists vie_alert_rules_watchlist_idx on public.vie_alert_rules (watchlist_id, user_id);
create index if not exists vie_alert_rules_user_id_idx on public.vie_alert_rules (user_id);
create index if not exists vie_alert_rules_enabled_idx on public.vie_alert_rules (enabled, timeframe) where enabled;

-- ---------------------------------------------------------------------------
-- Observations: trusted ingestion only
-- ---------------------------------------------------------------------------
create table if not exists public.vie_observations (
  id              bigint generated always as identity primary key,
  instrument_id   text not null,
  venue           text not null,
  product_type    text not null,
  venue_symbol    text not null,
  base_asset      text not null,
  quote_asset     text not null,
  timeframe       text not null check (timeframe in ('1m', '5m', '15m', '1h')),
  window_start    timestamptz not null,
  window_end      timestamptz not null,
  -- Exact decimal strings (the VIE Decimal contract). NULL means MISSING, never zero.
  quote_turnover  text check (quote_turnover ~ '^(0|[1-9][0-9]*)(\.[0-9]+)?$' and char_length(quote_turnover) <= 64),
  quote_currency  text not null check (quote_currency ~ '^[A-Z0-9]{1,15}$'),
  close_price     text check (close_price ~ '^(0|[1-9][0-9]*)(\.[0-9]+)?$' and char_length(close_price) <= 64),
  quality         text not null check (quality in ('ok', 'measured_zero', 'delayed', 'stale', 'incomplete',
                    'missing', 'duplicated', 'out_of_order', 'sequence_gap', 'desynchronised', 'invalid',
                    'unsupported', 'unlicensed')),
  complete        boolean not null,
  source_time     timestamptz not null,
  receive_time    timestamptz not null,
  provider        text not null check (char_length(provider) between 1 and 64),
  entitlement_id  text check (char_length(entitlement_id) <= 128),
  synthetic       boolean not null,
  created_at      timestamptz not null default now(),
  constraint vie_observations_instrument_id_check
    check (instrument_id = venue || ':' || product_type || ':' || venue_symbol),
  constraint vie_observations_window check (window_end > window_start),
  constraint vie_observations_unique unique (instrument_id, timeframe, window_start)
);

-- ---------------------------------------------------------------------------
-- Alert events (one per episode), evaluations (one per rule x market x window), deliveries
-- ---------------------------------------------------------------------------
create table if not exists public.vie_alert_events (
  id                  uuid primary key default gen_random_uuid(),
  user_id             uuid not null references auth.users (id) on delete cascade,
  rule_id             uuid not null,
  rule_version        integer not null check (rule_version >= 1),
  signal_rule_id      text not null check (signal_rule_id = 'vie.rvol-7d-mean'),
  signal_rule_version integer not null check (signal_rule_version >= 1),
  market_key          text not null check (char_length(market_key) <= 64),
  product_type        text not null check (product_type in ('spot', 'linear_perpetual')),
  base_asset          text not null,
  quote_asset         text not null,
  timeframe           text not null check (timeframe in ('1m', '5m', '15m', '1h')),
  dedupe_key          text not null check (dedupe_key ~ '^vie1:[0-9a-f]{64}$'),
  episode_start       timestamptz not null,
  last_window_start   timestamptz not null,
  window_count        integer not null default 1 check (window_count >= 1),
  status              text not null default 'open' check (status in ('open', 'expired', 'invalidated')),
  status_reason       text not null default '' check (char_length(status_reason) <= 500),
  expires_at          timestamptz not null,
  closed_at           timestamptz,
  peak_multiple       numeric check (peak_multiple >= 0),
  severity            text not null check (severity in ('threshold', 'elevated')),
  synthetic           boolean not null,
  reference_venue     text,
  first_close         text,
  last_close          text,
  title               text not null check (char_length(title) <= 200),
  body                text not null check (char_length(body) <= 2000),
  evidence            jsonb not null check (evidence ->> 'schema' = 'fortaflow.vie-alert-evidence/1'),
  last_evidence       jsonb,
  recurrence          jsonb not null default '{}'::jsonb,
  created_at          timestamptz not null default now(),
  updated_at          timestamptz not null default now(),
  constraint vie_alert_events_dedupe_key unique (dedupe_key),
  constraint vie_alert_events_id_user_id_key unique (id, user_id),
  constraint vie_alert_events_closed check ((status = 'open') = (closed_at is null)),
  constraint vie_alert_events_windows check (last_window_start >= episode_start),
  constraint vie_alert_events_owner_fk foreign key (rule_id, user_id)
    references public.vie_alert_rules (id, user_id) on delete cascade
);
-- At most one OPEN episode per rule and market: the concurrency guard for "open".
create unique index if not exists vie_alert_events_one_open
  on public.vie_alert_events (rule_id, market_key) where status = 'open';
create index if not exists vie_alert_events_rule_idx on public.vie_alert_events (rule_id, user_id);
create index if not exists vie_alert_events_recurrence_idx
  on public.vie_alert_events (user_id, market_key, timeframe, episode_start desc);
create index if not exists vie_alert_events_expiry_idx on public.vie_alert_events (expires_at) where status = 'open';

create table if not exists public.vie_alert_evaluations (
  id           bigint generated always as identity primary key,
  user_id      uuid not null references auth.users (id) on delete cascade,
  rule_id      uuid not null,
  rule_version integer not null,
  market_key   text not null,
  window_start timestamptz not null,
  outcome      text not null check (outcome in ('opened', 'continued', 'replayed', 'deduplicated',
                 'invalidated', 'not_qualified', 'suppressed_cooldown', 'suppressed_unlicensed',
                 'suppressed_unsupported', 'suppressed_invalid', 'suppressed_missing',
                 'suppressed_incomplete', 'suppressed_stale', 'suppressed_insufficient_baseline')),
  event_id     uuid,
  detail       jsonb not null default '{}'::jsonb,
  evaluated_at timestamptz not null default now(),
  constraint vie_alert_evaluations_once unique (rule_id, market_key, window_start),
  constraint vie_alert_evaluations_owner_fk foreign key (rule_id, user_id)
    references public.vie_alert_rules (id, user_id) on delete cascade,
  constraint vie_alert_evaluations_event_fk foreign key (event_id)
    references public.vie_alert_events (id) on delete set null
);
create index if not exists vie_alert_evaluations_user_idx on public.vie_alert_evaluations (user_id, evaluated_at desc);
create index if not exists vie_alert_evaluations_event_idx on public.vie_alert_evaluations (event_id);
create index if not exists vie_alert_evaluations_rule_idx on public.vie_alert_evaluations (rule_id, user_id);

create table if not exists public.vie_alert_deliveries (
  id                 uuid primary key default gen_random_uuid(),
  event_id           uuid not null,
  user_id            uuid not null references auth.users (id) on delete cascade,
  channel            text not null default 'in_app' check (channel = 'in_app'),
  status             text not null default 'pending' check (status in ('pending', 'delivered', 'failed', 'suppressed')),
  attempts           integer not null default 0 check (attempts between 0 and 5),
  next_attempt_at    timestamptz not null default now(),
  lease_until        timestamptz,
  last_error         text not null default '' check (char_length(last_error) <= 500),
  suppression_reason text check (suppression_reason in ('quiet_window', 'expired', 'rule_disabled', 'event_closed')),
  delivered_at       timestamptz,
  created_at         timestamptz not null default now(),
  updated_at         timestamptz not null default now(),
  constraint vie_alert_deliveries_once unique (event_id, channel),
  constraint vie_alert_deliveries_owner_fk foreign key (event_id, user_id)
    references public.vie_alert_events (id, user_id) on delete cascade,
  constraint vie_alert_deliveries_states check (
    (status = 'delivered') = (delivered_at is not null)
    and (status = 'suppressed') = (suppression_reason is not null))
);
create index if not exists vie_alert_deliveries_user_idx on public.vie_alert_deliveries (user_id, created_at desc);
create index if not exists vie_alert_deliveries_due_idx on public.vie_alert_deliveries (next_attempt_at) where status = 'pending';

create table if not exists public.vie_alert_runs (
  id          uuid primary key default gen_random_uuid(),
  started_at  timestamptz not null default now(),
  finished_at timestamptz,
  status      text not null default 'running' check (status in ('running', 'succeeded', 'partial', 'failed', 'refused')),
  stats       jsonb not null default '{}'::jsonb,
  errors      jsonb not null default '[]'::jsonb
);
create index if not exists vie_alert_runs_started_idx on public.vie_alert_runs (started_at desc);

-- One evaluator at a time (NFR-003, AC-VIE-08). Evaluation runs hold this single-row lease;
-- vie_alert_apply and vie_alert_expire_due write nothing unless their run holds it, and
-- they take a share lock on the row, so a lease cannot change hands while a write is in
-- flight (fencing). Two overlapping runs (a slow run and the next scheduled one, or two
-- catch-up runs after an outage) can therefore never interleave lifecycle writes and
-- split one sustained episode. A crashed run's lease simply expires.
create table if not exists public.vie_alert_run_lease (
  id          boolean primary key default true check (id),
  holder      uuid not null,
  acquired_at timestamptz not null default now(),
  expires_at  timestamptz not null
);

-- ---------------------------------------------------------------------------
-- Triggers: updated_at, rule versioning, per-user caps
-- ---------------------------------------------------------------------------
drop trigger if exists vie_watchlists_touch on public.vie_watchlists;
create trigger vie_watchlists_touch before update on public.vie_watchlists
  for each row execute function public.touch_updated_at();
drop trigger if exists vie_alert_rules_touch on public.vie_alert_rules;
create trigger vie_alert_rules_touch before update on public.vie_alert_rules
  for each row execute function public.touch_updated_at();
drop trigger if exists vie_alert_events_touch on public.vie_alert_events;
create trigger vie_alert_events_touch before update on public.vie_alert_events
  for each row execute function public.touch_updated_at();
drop trigger if exists vie_alert_deliveries_touch on public.vie_alert_deliveries;
create trigger vie_alert_deliveries_touch before update on public.vie_alert_deliveries
  for each row execute function public.touch_updated_at();

-- A rule's version is the server's, not the caller's: 1 on insert, +1 whenever anything that
-- changes evaluation changes. Every event records the version it was evaluated under.
create or replace function public.vie_alert_rule_version()
returns trigger language plpgsql set search_path = '' as $$
begin
  if tg_op = 'INSERT' then
    new.version := 1;
  else
    new.version := old.version;
    if (new.timeframe, new.min_multiple, new.min_venues, new.cooldown_minutes, new.expiry_minutes,
        new.quiet_start_minute, new.quiet_end_minute, new.watchlist_id)
       is distinct from
       (old.timeframe, old.min_multiple, old.min_venues, old.cooldown_minutes, old.expiry_minutes,
        old.quiet_start_minute, old.quiet_end_minute, old.watchlist_id)
       -- Re-enabling also starts a new version: missed-window recovery never reaches back
       -- into a time the rule was switched off.
       or (new.enabled and not old.enabled) then
      new.version := old.version + 1;
    end if;
  end if;
  return new;
end $$;
drop trigger if exists vie_alert_rules_version on public.vie_alert_rules;
create trigger vie_alert_rules_version before insert or update on public.vie_alert_rules
  for each row execute function public.vie_alert_rule_version();

-- Bounded evaluation cost per user: 20 watchlists, 50 instruments each, 25 rules.
-- Per-owner limits, enforced at the database boundary and safe under concurrency: a
-- count-then-insert check alone lets simultaneous inserts all see the same count (seen
-- locally: 30 parallel creates stored 25 watchlists against a limit of 20). A transaction-
-- scoped advisory lock keyed by the owner (or watchlist) serialises the check, and the count
-- runs after the lock, in a fresh snapshot that sees every committed competitor.
create or replace function public.vie_alert_caps()
returns trigger language plpgsql set search_path = '' as $$
declare n integer;
begin
  if tg_table_name = 'vie_watchlists' then
    perform pg_catalog.pg_advisory_xact_lock(7001, pg_catalog.hashtext(new.user_id::text));
    select count(*) into n from public.vie_watchlists where user_id = new.user_id;
    if n >= 20 then raise exception 'watchlist limit reached (20)' using errcode = 'P0001'; end if;
  elsif tg_table_name = 'vie_watchlist_items' then
    perform pg_catalog.pg_advisory_xact_lock(7002, pg_catalog.hashtext(new.watchlist_id::text));
    select count(*) into n from public.vie_watchlist_items where watchlist_id = new.watchlist_id;
    if n >= 50 then raise exception 'watchlist instrument limit reached (50)' using errcode = 'P0001'; end if;
  elsif tg_table_name = 'vie_alert_rules' then
    perform pg_catalog.pg_advisory_xact_lock(7003, pg_catalog.hashtext(new.user_id::text));
    select count(*) into n from public.vie_alert_rules where user_id = new.user_id;
    if n >= 25 then raise exception 'alert rule limit reached (25)' using errcode = 'P0001'; end if;
  end if;
  return new;
end $$;
drop trigger if exists vie_watchlists_caps on public.vie_watchlists;
create trigger vie_watchlists_caps before insert on public.vie_watchlists
  for each row execute function public.vie_alert_caps();
drop trigger if exists vie_watchlist_items_caps on public.vie_watchlist_items;
create trigger vie_watchlist_items_caps before insert on public.vie_watchlist_items
  for each row execute function public.vie_alert_caps();
drop trigger if exists vie_alert_rules_caps on public.vie_alert_rules;
create trigger vie_alert_rules_caps before insert on public.vie_alert_rules
  for each row execute function public.vie_alert_caps();

-- ---------------------------------------------------------------------------
-- RLS and privileges
-- ---------------------------------------------------------------------------
alter table public.vie_watchlists        enable row level security;
alter table public.vie_watchlists        force row level security;
alter table public.vie_watchlist_items   enable row level security;
alter table public.vie_watchlist_items   force row level security;
alter table public.vie_alert_rules       enable row level security;
alter table public.vie_alert_rules       force row level security;
alter table public.vie_observations      enable row level security;
alter table public.vie_observations      force row level security;
alter table public.vie_alert_events      enable row level security;
alter table public.vie_alert_events      force row level security;
alter table public.vie_alert_evaluations enable row level security;
alter table public.vie_alert_evaluations force row level security;
alter table public.vie_alert_deliveries  enable row level security;
alter table public.vie_alert_deliveries  force row level security;
alter table public.vie_alert_runs        enable row level security;
alter table public.vie_alert_runs        force row level security;
alter table public.vie_alert_run_lease   enable row level security;
alter table public.vie_alert_run_lease   force row level security;

drop policy if exists "own rows" on public.vie_watchlists;
create policy "own rows" on public.vie_watchlists for all to authenticated
  using ((select auth.uid()) = user_id) with check ((select auth.uid()) = user_id);
drop policy if exists "own rows" on public.vie_watchlist_items;
create policy "own rows" on public.vie_watchlist_items for all to authenticated
  using ((select auth.uid()) = user_id) with check ((select auth.uid()) = user_id);
drop policy if exists "own rows" on public.vie_alert_rules;
create policy "own rows" on public.vie_alert_rules for all to authenticated
  using ((select auth.uid()) = user_id) with check ((select auth.uid()) = user_id);
drop policy if exists "own rows (read)" on public.vie_alert_events;
create policy "own rows (read)" on public.vie_alert_events for select to authenticated
  using ((select auth.uid()) = user_id);
drop policy if exists "own rows (read)" on public.vie_alert_evaluations;
create policy "own rows (read)" on public.vie_alert_evaluations for select to authenticated
  using ((select auth.uid()) = user_id);
drop policy if exists "own rows (read)" on public.vie_alert_deliveries;
create policy "own rows (read)" on public.vie_alert_deliveries for select to authenticated
  using ((select auth.uid()) = user_id);
-- vie_observations, vie_alert_runs and vie_alert_run_lease: RLS on and deliberately NO policy.

revoke all on public.vie_watchlists, public.vie_watchlist_items, public.vie_alert_rules,
              public.vie_observations, public.vie_alert_events, public.vie_alert_evaluations,
              public.vie_alert_deliveries, public.vie_alert_runs, public.vie_alert_run_lease
  from public, anon, authenticated;
grant select, insert, update, delete on public.vie_watchlists, public.vie_alert_rules to authenticated;
grant select, insert, delete on public.vie_watchlist_items to authenticated;
grant select on public.vie_alert_events, public.vie_alert_evaluations, public.vie_alert_deliveries to authenticated;
grant select, insert, update, delete on public.vie_watchlists, public.vie_watchlist_items, public.vie_alert_rules,
              public.vie_observations, public.vie_alert_events, public.vie_alert_evaluations,
              public.vie_alert_deliveries, public.vie_alert_runs
  to service_role;
-- The lease is only ever written through the lease functions below (as service_role).
grant select, insert, update on public.vie_alert_run_lease to service_role;

-- ---------------------------------------------------------------------------
-- Server functions
-- ---------------------------------------------------------------------------

-- Take the evaluation lease for p_run_id when it is free or expired (or already ours).
-- Concurrent callers serialise on the row: exactly one gets true.
create or replace function public.vie_alert_acquire_lease(p_run_id uuid, p_seconds integer)
returns boolean language plpgsql security invoker set search_path = '' as $$
declare v boolean;
begin
  if p_seconds is null or p_seconds < 10 or p_seconds > 900 then
    raise exception 'lease seconds must be 10..900' using errcode = '22023';
  end if;
  insert into public.vie_alert_run_lease as l (id, holder, acquired_at, expires_at)
  values (true, p_run_id, now(), now() + make_interval(secs => p_seconds))
  on conflict (id) do update
     set holder = excluded.holder, acquired_at = excluded.acquired_at, expires_at = excluded.expires_at
   where l.expires_at <= now() or l.holder = excluded.holder
  returning true into v;
  return coalesce(v, false);
end $$;

-- Extend our lease; false if it has expired or been taken over (the run must stop).
create or replace function public.vie_alert_renew_lease(p_run_id uuid, p_seconds integer)
returns boolean language plpgsql security invoker set search_path = '' as $$
declare n integer;
begin
  if p_seconds is null or p_seconds < 10 or p_seconds > 900 then
    raise exception 'lease seconds must be 10..900' using errcode = '22023';
  end if;
  update public.vie_alert_run_lease
     set expires_at = now() + make_interval(secs => p_seconds)
   where holder = p_run_id and expires_at > now();
  get diagnostics n = row_count;
  return n = 1;
end $$;

create or replace function public.vie_alert_release_lease(p_run_id uuid)
returns boolean language plpgsql security invoker set search_path = '' as $$
declare n integer;
begin
  update public.vie_alert_run_lease set expires_at = now() where holder = p_run_id and expires_at > now();
  get diagnostics n = row_count;
  return n = 1;
end $$;

-- Apply one evaluation outcome atomically. Idempotent per (rule, market, window): the
-- evaluation row is inserted first for every action except a stale extend/invalidate, and
-- a conflict means another evaluator (or an earlier attempt) already applied this window,
-- so nothing else happens.
--
-- Lifecycle is judged in DATA time, not wall-clock time, so a window evaluated late (a
-- recovered window, or a slow run) gets the same answer it would have got on time:
--   * an open episode is alive for a window when expires_at >= that window's end;
--   * an invalidation closes the episode at the invalidating window's end.
-- Wall-clock expiry of episodes nobody extends is vie_alert_expire_due(), run after the
-- evaluation pass.
--
-- An extend/invalidate whose episode is no longer open (it expired, or a concurrent
-- evaluator closed it) returns 'episode_closed' WITHOUT recording the window, so the
-- evaluator can decide again on the true state (a new episode, cooldown, or nothing)
-- instead of the window being mislabelled 'replayed' and lost.
drop function if exists public.vie_alert_apply(uuid, integer, text, timestamptz, text, text, jsonb);
create or replace function public.vie_alert_apply(
  p_run_id uuid, p_rule_id uuid, p_rule_version integer, p_market_key text, p_window_start timestamptz,
  p_outcome text, p_action text, p_payload jsonb
) returns jsonb
language plpgsql security invoker set search_path = '' as $$
declare
  v_rule public.vie_alert_rules;
  v_eval bigint;
  v_event uuid := nullif(p_payload ->> 'event_id', '')::uuid;
  v_window_end timestamptz;
  v_status text;
  v_last timestamptz;
begin
  if p_action not in ('open', 'extend', 'invalidate', 'none') then
    raise exception 'unknown action %', p_action using errcode = '22023';
  end if;

  -- Fencing: only the run holding a live lease may write, and the share lock keeps the
  -- lease from changing hands until this transaction ends.
  perform 1 from public.vie_alert_run_lease where holder = p_run_id and expires_at > now() for share;
  if not found then return jsonb_build_object('status', 'lease_lost'); end if;

  select * into v_rule from public.vie_alert_rules where id = p_rule_id for share;
  if not found then return jsonb_build_object('status', 'rule_gone'); end if;
  if not v_rule.enabled then return jsonb_build_object('status', 'rule_disabled'); end if;
  if v_rule.version <> p_rule_version then return jsonb_build_object('status', 'rule_changed'); end if;

  v_window_end := p_window_start + case v_rule.timeframe
    when '1m' then interval '1 minute' when '5m' then interval '5 minutes'
    when '15m' then interval '15 minutes' else interval '1 hour' end;

  -- Data-time expiry: an open episode that expired before this window ended cannot be
  -- extended by it, and must not block a new one.
  update public.vie_alert_events
     set status = 'expired', closed_at = expires_at, status_reason = 'no qualifying window before expiry'
   where rule_id = p_rule_id and market_key = p_market_key and status = 'open' and expires_at < v_window_end;

  if p_action in ('extend', 'invalidate') then
    select status, last_window_start into v_status, v_last
      from public.vie_alert_events where id = v_event and rule_id = p_rule_id
      for update;
    if not found or v_status <> 'open' then
      return jsonb_build_object('status', 'episode_closed', 'event_status', coalesce(v_status, 'missing'));
    end if;
  end if;

  insert into public.vie_alert_evaluations (user_id, rule_id, rule_version, market_key, window_start, outcome, detail)
  values (v_rule.user_id, p_rule_id, p_rule_version, p_market_key, p_window_start, p_outcome,
          coalesce(p_payload -> 'detail', '{}'::jsonb))
  on conflict (rule_id, market_key, window_start) do nothing
  returning id into v_eval;
  if v_eval is null then return jsonb_build_object('status', 'replayed'); end if;

  if p_action = 'open' then
    insert into public.vie_alert_events (
      user_id, rule_id, rule_version, signal_rule_id, signal_rule_version, market_key, product_type,
      base_asset, quote_asset, timeframe, dedupe_key, episode_start, last_window_start, expires_at,
      peak_multiple, severity, synthetic, reference_venue, first_close, last_close, title, body,
      evidence, last_evidence, recurrence)
    values (
      v_rule.user_id, p_rule_id, p_rule_version, p_payload ->> 'signal_rule_id',
      (p_payload ->> 'signal_rule_version')::integer, p_market_key, p_payload ->> 'product_type',
      p_payload ->> 'base_asset', p_payload ->> 'quote_asset', v_rule.timeframe, p_payload ->> 'dedupe_key',
      p_window_start, p_window_start, (p_payload ->> 'expires_at')::timestamptz,
      (p_payload ->> 'peak_multiple')::numeric, p_payload ->> 'severity', (p_payload ->> 'synthetic')::boolean,
      p_payload ->> 'reference_venue', p_payload ->> 'first_close', p_payload ->> 'first_close',
      p_payload ->> 'title', p_payload ->> 'body', p_payload -> 'evidence', p_payload -> 'evidence',
      coalesce(p_payload -> 'recurrence', '{}'::jsonb))
    on conflict do nothing
    returning id into v_event;
    if v_event is null then
      update public.vie_alert_evaluations set outcome = 'deduplicated' where id = v_eval;
      return jsonb_build_object('status', 'deduplicated');
    end if;
    insert into public.vie_alert_deliveries (event_id, user_id) values (v_event, v_rule.user_id)
      on conflict (event_id, channel) do nothing;

  elsif p_action = 'extend' then
    -- The episode is open and locked. A window at or before its last extended window is
    -- already covered (only possible out of order); record that, change nothing.
    if v_last >= p_window_start then
      update public.vie_alert_evaluations set outcome = 'replayed', event_id = v_event where id = v_eval;
      return jsonb_build_object('status', 'replayed');
    end if;
    update public.vie_alert_events
       set last_window_start = p_window_start,
           window_count = window_count + 1,
           expires_at = greatest(expires_at, (p_payload ->> 'expires_at')::timestamptz),
           peak_multiple = greatest(peak_multiple, (p_payload ->> 'peak_multiple')::numeric),
           last_close = coalesce(p_payload ->> 'last_close', last_close),
           last_evidence = p_payload -> 'evidence'
     where id = v_event;

  elsif p_action = 'invalidate' then
    update public.vie_alert_events
       set status = 'invalidated', closed_at = v_window_end,
           status_reason = left(coalesce(p_payload ->> 'reason', ''), 500)
     where id = v_event;
  end if;

  if v_event is not null then
    update public.vie_alert_evaluations set event_id = v_event where id = v_eval;
  end if;
  return jsonb_build_object('status', 'applied', 'event_id', v_event);
end $$;

drop function if exists public.vie_alert_expire_due();
create or replace function public.vie_alert_expire_due(p_run_id uuid)
returns integer language plpgsql security invoker set search_path = '' as $$
declare n integer;
begin
  perform 1 from public.vie_alert_run_lease where holder = p_run_id and expires_at > now() for share;
  if not found then return -1; end if;
  update public.vie_alert_events
     set status = 'expired', closed_at = expires_at, status_reason = 'no qualifying window before expiry'
   where status = 'open' and expires_at <= now();
  get diagnostics n = row_count;
  return n;
end $$;

-- Claim due deliveries under a lease. The attempt is counted at claim time, so a worker that
-- dies mid-attempt still consumes one of the five: retries stay bounded.
create or replace function public.vie_alert_claim_deliveries(p_limit integer, p_lease_seconds integer)
returns table (
  delivery_id uuid, attempt integer, event_id uuid, event_status text, expires_at timestamptz,
  rule_enabled boolean, quiet_start_minute integer, quiet_end_minute integer
)
language plpgsql security invoker set search_path = '' as $$
begin
  if p_limit not between 1 and 500 or p_lease_seconds not between 5 and 600 then
    raise exception 'limit or lease out of range' using errcode = '22023';
  end if;
  return query
  with due as (
    select d.id from public.vie_alert_deliveries d
     where d.status = 'pending' and d.next_attempt_at <= now()
       and (d.lease_until is null or d.lease_until < now()) and d.attempts < 5
     order by d.next_attempt_at
     limit p_limit
     for update skip locked
  ), claimed as (
    update public.vie_alert_deliveries d
       set attempts = d.attempts + 1, lease_until = now() + make_interval(secs => p_lease_seconds)
      from due where d.id = due.id
    returning d.id, d.attempts, d.event_id
  )
  select c.id, c.attempts, c.event_id, e.status, e.expires_at, r.enabled, r.quiet_start_minute, r.quiet_end_minute
    from claimed c
    join public.vie_alert_events e on e.id = c.event_id
    join public.vie_alert_rules r on r.id = e.rule_id;
end $$;

-- Finish one claimed attempt. Ignored unless the row is still pending at that attempt, so a
-- slow worker can never overwrite a newer attempt's outcome.
create or replace function public.vie_alert_finish_delivery(
  p_delivery_id uuid, p_attempt integer, p_result text, p_error text, p_reason text, p_retry_after_seconds integer
) returns text
language plpgsql security invoker set search_path = '' as $$
declare v_rows integer;
begin
  if p_result not in ('delivered', 'failed', 'suppressed') then
    raise exception 'unknown result %', p_result using errcode = '22023';
  end if;
  update public.vie_alert_deliveries d
     set status = case
                    when p_result = 'delivered' then 'delivered'
                    when p_result = 'suppressed' then 'suppressed'
                    when d.attempts >= 5 then 'failed'
                    else 'pending' end,
         delivered_at = case when p_result = 'delivered' then now() end,
         suppression_reason = case when p_result = 'suppressed' then p_reason end,
         last_error = case when p_result = 'failed' then left(coalesce(p_error, 'unknown error'), 500) else d.last_error end,
         next_attempt_at = case when p_result = 'failed'
                                then now() + make_interval(secs => greatest(1, least(coalesce(p_retry_after_seconds, 30), 1800)))
                                else d.next_attempt_at end,
         lease_until = null
   where d.id = p_delivery_id and d.status = 'pending' and d.attempts = p_attempt;
  get diagnostics v_rows = row_count;
  if v_rows = 0 then return 'stale'; end if;
  return 'ok';
end $$;

-- Retention for the high-volume evaluation log and the run log. Events, deliveries and their
-- linked evaluations are kept (they are the user's alert history) until the user or rule is deleted.
create or replace function public.vie_alert_purge(p_keep_days integer)
returns integer language plpgsql security invoker set search_path = '' as $$
declare n integer;
begin
  if p_keep_days not between 1 and 365 then raise exception 'keep days out of range' using errcode = '22023'; end if;
  delete from public.vie_alert_evaluations
   where event_id is null and evaluated_at < now() - make_interval(days => p_keep_days);
  get diagnostics n = row_count;
  delete from public.vie_alert_runs where started_at < now() - make_interval(days => greatest(p_keep_days, 30));
  return n;
end $$;

revoke all on function public.vie_alert_rule_version() from public, anon, authenticated, service_role;
revoke all on function public.vie_alert_caps() from public, anon, authenticated, service_role;
revoke all on function public.vie_alert_apply(uuid, uuid, integer, text, timestamptz, text, text, jsonb) from public, anon, authenticated;
revoke all on function public.vie_alert_acquire_lease(uuid, integer) from public, anon, authenticated;
revoke all on function public.vie_alert_renew_lease(uuid, integer) from public, anon, authenticated;
revoke all on function public.vie_alert_release_lease(uuid) from public, anon, authenticated;
revoke all on function public.vie_alert_expire_due(uuid) from public, anon, authenticated;
revoke all on function public.vie_alert_claim_deliveries(integer, integer) from public, anon, authenticated;
revoke all on function public.vie_alert_finish_delivery(uuid, integer, text, text, text, integer) from public, anon, authenticated;
revoke all on function public.vie_alert_purge(integer) from public, anon, authenticated;
grant execute on function public.vie_alert_apply(uuid, uuid, integer, text, timestamptz, text, text, jsonb) to service_role;
grant execute on function public.vie_alert_acquire_lease(uuid, integer) to service_role;
grant execute on function public.vie_alert_renew_lease(uuid, integer) to service_role;
grant execute on function public.vie_alert_release_lease(uuid) to service_role;
grant execute on function public.vie_alert_expire_due(uuid) to service_role;
grant execute on function public.vie_alert_claim_deliveries(integer, integer) to service_role;
grant execute on function public.vie_alert_finish_delivery(uuid, integer, text, text, text, integer) to service_role;
grant execute on function public.vie_alert_purge(integer) to service_role;
