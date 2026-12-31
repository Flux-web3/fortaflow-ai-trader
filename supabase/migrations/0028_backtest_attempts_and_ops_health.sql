-- ===========================================================================
-- 0028 - SPR-09: backtest attempts and operational health (FFB-023, FFB-046)
--
-- WHY
-- A backtest runs in the browser, and `backtests` receives a row only after the engine has
-- finished. A run that dies while fetching prices or replaying leaves nothing behind, so
-- provider and engine failures could not be counted at all. `backtest_attempts` records each
-- attempt's state from the moment it is accepted, using SERVER time, keyed by an id the
-- client chooses once and reuses on retry.
--
-- WHAT IT DOES NOT DO
--   * It changes no existing table, row, function or policy. The engine, the run contract
--     (0021/0022) and stored results are untouched.
--   * It is not the authority on results: `succeeded` is accepted only for a run that is
--     already `complete` and belongs to the caller.
--   * It stores no strategy text, symbol, price, size, balance or result figure.
--   * It sets no alert threshold. `ops_thresholds` is created EMPTY: a measured signal with
--     no approved threshold reports `no_threshold`, never `ok` by default. Conditions that
--     are wrong by definition (an expired lease, a table without RLS) need no number.
--
-- INDEPENDENCE: depends on 0001-0022 only. It reads 0026 tables only when they exist, so it
-- applies on top of 0024 (production today), 0026 or 0027.
-- ===========================================================================

do $$
begin
  if to_regclass('public.backtests') is null or to_regclass('public.provider_sync_jobs') is null
     or not exists (select 1 from pg_constraint
                    where conrelid = 'public.backtests'::regclass and contype = 'u'
                      and pg_get_constraintdef(oid) = 'UNIQUE (id, user_id)') then
    raise exception '0028: apply 0001-0022 first (backtests with its (id, user_id) key, and provider_sync_jobs).';
  end if;
end;
$$;

create table public.backtest_attempts (
  id           uuid primary key,
  user_id      uuid not null references auth.users (id) on delete cascade,
  backtest_id  uuid,
  timeframe    timeframe not null,
  provider     text check (provider in ('binance', 'yahoo')),
  bars         integer check (bars >= 0),
  state        text not null default 'accepted'
               check (state in ('accepted', 'running', 'succeeded', 'failed', 'cancelled')),
  stage        text not null default 'data' check (stage in ('data', 'replay', 'save')),
  reason_code  text check (reason_code in ('cancelled_by_user', 'provider_timeout', 'provider_rate_limited',
                 'provider_error', 'provider_incomplete', 'window_too_large', 'not_eligible', 'engine_rejected',
                 'save_failed', 'network', 'unknown')),
  accepted_at  timestamptz not null default now(),
  started_at   timestamptz,
  finished_at  timestamptz,
  constraint backtest_attempts_backtest_fkey foreign key (backtest_id, user_id)
    references public.backtests (id, user_id) on delete set null (backtest_id),
  constraint backtest_attempts_terminal check (
    (state in ('succeeded', 'failed', 'cancelled')) = (finished_at is not null)
    and (state in ('failed', 'cancelled')) = (reason_code is not null))
);
comment on table public.backtest_attempts is
  'SPR-09: one row per backtest attempt (operational state only; no strategy, instrument or result data). '
  'Written only through begin/advance/finish_backtest_attempt; times are server times.';
create index backtest_attempts_user_id_idx on public.backtest_attempts (user_id, accepted_at desc);
create index backtest_attempts_backtest_id_idx on public.backtest_attempts (backtest_id) where backtest_id is not null;
create index backtest_attempts_accepted_at_idx on public.backtest_attempts (accepted_at);

alter table public.backtest_attempts enable row level security;
create policy "own rows" on public.backtest_attempts for select to authenticated
  using ((select auth.uid()) = user_id);
revoke all on public.backtest_attempts from public, anon, authenticated;
grant select on public.backtest_attempts to authenticated;

-- Accept an attempt. The same id again returns the attempt's current state and changes
-- nothing, so a retried request cannot create a second one.
create function public.begin_backtest_attempt(p_id uuid, p_timeframe timeframe)
returns text language plpgsql security definer set search_path = '' as $$
declare
  v_user uuid := (select auth.uid());
  v_state text;
begin
  if v_user is null then raise exception 'sign in first' using errcode = '42501'; end if;
  insert into public.backtest_attempts (id, user_id, timeframe) values (p_id, v_user, p_timeframe)
  on conflict (id) do nothing;
  select a.state into v_state from public.backtest_attempts a where a.id = p_id and a.user_id = v_user;
  if not found then raise exception 'no such attempt' using errcode = 'P0002'; end if;
  return v_state;
end;
$$;

create function public.advance_backtest_attempt(p_id uuid, p_stage text, p_provider text default null, p_bars integer default null)
returns text language plpgsql security definer set search_path = '' as $$
declare
  v_user uuid := (select auth.uid());
  v_state text;
begin
  -- A late or repeated report never reopens a finished attempt or moves a stage backwards.
  update public.backtest_attempts a
     set state = 'running', stage = p_stage, started_at = coalesce(a.started_at, now()),
         provider = coalesce(p_provider, a.provider), bars = coalesce(p_bars, a.bars)
   where a.id = p_id and a.user_id = v_user and a.state in ('accepted', 'running')
     and array_position(array['data', 'replay', 'save'], p_stage)
         >= array_position(array['data', 'replay', 'save'], a.stage);
  select a.state into v_state from public.backtest_attempts a where a.id = p_id and a.user_id = v_user;
  if not found then raise exception 'no such attempt' using errcode = 'P0002'; end if;
  return v_state;
end;
$$;

create function public.finish_backtest_attempt(p_id uuid, p_state text, p_reason text default null, p_backtest_id uuid default null)
returns text language plpgsql security definer set search_path = '' as $$
declare
  v_user uuid := (select auth.uid());
  v_row public.backtest_attempts;
begin
  if p_state is null or p_state not in ('succeeded', 'failed', 'cancelled') then
    raise exception 'an attempt finishes as succeeded, failed or cancelled' using errcode = '22023';
  end if;
  select * into v_row from public.backtest_attempts a where a.id = p_id and a.user_id = v_user for update;
  if not found then raise exception 'no such attempt' using errcode = 'P0002'; end if;
  if v_row.finished_at is not null then
    if v_row.state = p_state then return v_row.state; end if;
    raise exception 'attempt already finished as %', v_row.state using errcode = '55000';
  end if;
  -- The server checks the fact; the browser's word is not proof of a completed run.
  if p_state = 'succeeded' and not exists (
       select 1 from public.backtests b
       where b.id = p_backtest_id and b.user_id = v_user and b.status = 'complete') then
    raise exception 'an attempt succeeds only with its completed run' using errcode = '55000';
  end if;
  update public.backtest_attempts a
     set state = p_state, finished_at = now(),
         reason_code = case when p_state = 'succeeded' then null else coalesce(p_reason, 'unknown') end,
         backtest_id = (select b.id from public.backtests b where b.id = p_backtest_id and b.user_id = v_user)
   where a.id = p_id;
  return p_state;
end;
$$;

revoke execute on function public.begin_backtest_attempt(uuid, timeframe) from public, anon;
revoke execute on function public.advance_backtest_attempt(uuid, text, text, integer) from public, anon;
revoke execute on function public.finish_backtest_attempt(uuid, text, text, uuid) from public, anon;
grant execute on function public.begin_backtest_attempt(uuid, timeframe) to authenticated;
grant execute on function public.advance_backtest_attempt(uuid, text, text, integer) to authenticated;
grant execute on function public.finish_backtest_attempt(uuid, text, text, uuid) to authenticated;

-- ---------------------------------------------------------------------------
-- Operational health: counts and ages only. No user id, account, symbol or message text.
-- ---------------------------------------------------------------------------
create table public.ops_thresholds (
  signal       text primary key,
  max_age      interval,
  max_affected integer check (max_affected >= 0),
  owner        text not null check (btrim(owner) <> ''),
  approved_by  text not null check (btrim(approved_by) <> ''),
  approved_at  timestamptz not null,
  constraint ops_thresholds_some_limit check (max_age is not null or max_affected is not null)
);
comment on table public.ops_thresholds is
  'SPR-09: alert thresholds the owner has approved from measured baselines (NAC-003.3). Created empty on purpose.';
alter table public.ops_thresholds enable row level security;
revoke all on public.ops_thresholds from public, anon, authenticated;

create function public.ops_health_snapshot()
returns table (signal text, affected bigint, oldest_at timestamptz, status text, runbook text)
language plpgsql stable security definer set search_path = '' as $$
declare
  s record;
  t public.ops_thresholds;
begin
  for s in
    -- by_definition = true: any occurrence needs action; no number is involved.
    select 'sync_lease_expired' as name, true as by_definition, 'sync-jobs' as book,
           count(*) as n, min(j.locked_until) as oldest
      from public.provider_sync_jobs j where j.status = 'running' and j.locked_until < now()
    union all
    select 'provider_connection_error', true, 'provider-connections', count(*), min(c.updated_at)
      from public.provider_connections c where c.status = 'error'
    union all
    select 'broker_connection_error', true, 'provider-connections', count(*), min(c.updated_at)
      from public.broker_connections c where c.status = 'error'
    union all
    select 'public_table_without_rls', true, 'tenant-isolation', count(*), null
      from pg_catalog.pg_class c where c.relnamespace = 'public'::regnamespace and c.relkind in ('r', 'p') and not c.relrowsecurity
    union all
    select 'sync_queue_backlog', false, 'sync-jobs', count(*), min(j.created_at)
      from public.provider_sync_jobs j where j.status = 'queued'
    union all
    select 'provider_account_stale', false, 'provider-connections', count(*), min(coalesce(a.last_synced_at, a.created_at))
      from public.provider_accounts a join public.provider_connections c on c.id = a.connection_id
     where c.status = 'connected'
    union all
    select 'backtest_attempt_open', false, 'backtest-failures', count(*), min(a.accepted_at)
      from public.backtest_attempts a where a.finished_at is null
    union all
    select 'backtest_unfinished', false, 'backtest-failures', count(*), min(b.created_at)
      from public.backtests b where b.status in ('queued', 'running')
  loop
    signal := s.name; affected := s.n; oldest_at := s.oldest; runbook := s.book;
    if s.by_definition then
      status := case when s.n > 0 then 'action' else 'ok' end;
    elsif s.n = 0 then
      status := 'ok';
    else
      select * into t from public.ops_thresholds o where o.signal = s.name;
      status := case when not found then 'no_threshold'
                     when s.oldest < now() - t.max_age or s.n > t.max_affected then 'action'
                     else 'ok' end;
    end if;
    return next;
  end loop;

  -- FFR-070 (0026) only where it exists.
  if to_regclass('public.vie_alert_deliveries') is not null then
    signal := 'alert_delivery_failed'; runbook := 'vie-alerts'; oldest_at := null;
    execute 'select count(*), min(updated_at) from public.vie_alert_deliveries where status = ''failed'''
      into affected, oldest_at;
    status := case when affected > 0 then 'action' else 'ok' end;
    return next;
  end if;
end;
$$;

-- Attempts by outcome over a window the caller states, with measured durations. Counts for
-- few attempts are returned as they are; the reader sees `attempts` and judges the sample.
create function public.ops_backtest_outcomes(p_from timestamptz, p_to timestamptz)
returns table (state text, stage text, reason_code text, provider text, attempts bigint, p50_ms numeric, p95_ms numeric)
language sql stable security definer set search_path = '' as $$
  select a.state, a.stage, a.reason_code, a.provider, count(*),
         round((percentile_cont(0.5) within group (order by extract(epoch from a.finished_at - a.accepted_at) * 1000))::numeric, 1),
         round((percentile_cont(0.95) within group (order by extract(epoch from a.finished_at - a.accepted_at) * 1000))::numeric, 1)
  from public.backtest_attempts a
  where a.accepted_at >= p_from and a.accepted_at < p_to
  group by 1, 2, 3, 4 order by 1, 2, 3, 4
$$;

revoke execute on function public.ops_health_snapshot() from public, anon, authenticated;
revoke execute on function public.ops_backtest_outcomes(timestamptz, timestamptz) from public, anon, authenticated;
grant execute on function public.ops_health_snapshot() to service_role;
grant execute on function public.ops_backtest_outcomes(timestamptz, timestamptz) to service_role;
