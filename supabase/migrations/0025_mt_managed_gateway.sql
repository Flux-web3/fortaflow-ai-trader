-- ===========================================================================
-- 0025 — FFB-134: FortaFlow-managed MetaTrader gateway (registry, sealed
--        credentials, gateway job queue, audit).
--
-- STATUS: LOCAL ONLY. Not applied to any hosted project (Staging/Production).
--
-- WHAT IT ADDS, AND WHY NOT REUSE
--  - mt_gateway_connections: the managed-connection registry (one row per
--    provider_connections row whose MetaTrader account FortaFlow operates).
--    Account/position/order/deal DATA is NOT here: it keeps flowing into the
--    existing provider_* tables through the existing `connector` ingest.
--  - mt_gateway_credentials: sealed investor passwords. Separate from
--    provider_credentials ON PURPOSE: those are sealed with the symmetric
--    INTEGRATIONS_ENCRYPTION_KEY the Edge tier can open; these are sealed to the
--    gateway's public key (supabase/functions/integrations/core/gatewaySeal.ts)
--    and NOTHING on the web side can open them. Mixing the two in one table
--    would let a code path holding the symmetric keyring try to open a row it
--    can never read, and would blur which component may decrypt what.
--  - mt_gateway_jobs: the gateway's own queue. Separate from provider_sync_jobs
--    ON PURPOSE: that queue is drained by the Edge `run-jobs` runner, which must
--    never claim a job that needs a terminal. The connector ingest still writes
--    the provider_sync_jobs row the UI renders for each run.
--  - mt_gateway_audit: create/validate/sync/revoke/delete events; no secrets.
--
-- ACCESS MODEL
--  - Browser (authenticated): SELECT its own registry and audit rows (RLS);
--    nothing else. Credentials and jobs: RLS on, NO policy, privileges revoked.
--  - Customer actions go through two SECURITY DEFINER functions with an
--    explicit auth.uid() ownership check and an empty search_path:
--      mt_gateway_create(...), mt_gateway_store_credential(...),
--      mt_gateway_revoke(...), mt_gateway_delete(...).
--  - The gateway (service_role) uses the mt_gateway_g_* functions, which enforce
--    the lease-token invariants in the database (see gateway/src/controlPlane.ts).
-- ===========================================================================

create table if not exists public.mt_gateway_connections (
  connection_id    uuid primary key
                   references public.provider_connections (id) on delete cascade,
  user_id          uuid not null references auth.users (id) on delete cascade,
  platform         text not null default 'mt5' check (platform in ('mt5')),
  server           text not null check (char_length(server) between 1 and 128
                                         and server !~ '[\r\n]'),
  login            text not null check (login ~ '^[0-9]{1,20}$'),
  state            text not null default 'pending' check (state in (
                     'pending', 'validating', 'active', 'auth_failed', 'unsupported',
                     'trade_credential_refused', 'worker_unavailable', 'error', 'revoked')),
  reason           text not null default '' check (char_length(reason) <= 500),
  last_success_at  timestamptz,
  history_from     timestamptz,
  history_to       timestamptz,
  history_partial  boolean not null default false,
  cursor_at        timestamptz,
  consent_at       timestamptz not null,
  consent_version  text not null check (consent_version ~ '^[a-z0-9.-]{1,64}$'),
  revoked_at       timestamptz,
  purged_at        timestamptz,
  device_id        uuid references public.connector_devices (id) on delete set null,
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now(),
  constraint mt_gateway_connections_revoked_state
    check ((state = 'revoked') = (revoked_at is not null))
);
-- One live managed connection per broker account per user.
create unique index if not exists mt_gateway_connections_live_account
  on public.mt_gateway_connections (user_id, server, login)
  where state <> 'revoked';
create index if not exists mt_gateway_connections_user
  on public.mt_gateway_connections (user_id);
create index if not exists mt_gateway_connections_device
  on public.mt_gateway_connections (device_id);

create table if not exists public.mt_gateway_credentials (
  connection_id uuid primary key
                references public.mt_gateway_connections (connection_id) on delete cascade,
  user_id       uuid not null references auth.users (id) on delete cascade,
  purpose       text not null default 'mt5-investor-readonly'
                check (purpose = 'mt5-investor-readonly'),
  ciphertext    text not null check (ciphertext ~ '^g1\.[A-Za-z0-9+/=]+\.[A-Za-z0-9+/=]+$'),
  iv            text not null check (iv ~ '^[A-Za-z0-9+/=]{16}$'),
  key_version   text not null check (key_version ~ '^[0-9a-f]{12}$'),
  created_at    timestamptz not null default now()
);
create index if not exists mt_gateway_credentials_user
  on public.mt_gateway_credentials (user_id);

create table if not exists public.mt_gateway_jobs (
  id            uuid primary key default gen_random_uuid(),
  connection_id uuid not null
                references public.mt_gateway_connections (connection_id) on delete cascade,
  user_id       uuid not null references auth.users (id) on delete cascade,
  kind          text not null check (kind in ('validate', 'backfill', 'incremental')),
  status        text not null default 'queued'
                check (status in ('queued', 'running', 'succeeded', 'failed', 'cancelled')),
  attempts      integer not null default 0 check (attempts >= 0),
  run_after     timestamptz not null default now(),
  lease_token   uuid,
  lease_until   timestamptz,
  worker_id     text,
  last_error    text not null default '' check (char_length(last_error) <= 500),
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now(),
  constraint mt_gateway_jobs_lease_shape
    check ((status = 'running') = (lease_token is not null and lease_until is not null))
);
-- At most one open job per connection: replays and double-enqueues are refused.
create unique index if not exists mt_gateway_jobs_one_open
  on public.mt_gateway_jobs (connection_id) where status in ('queued', 'running');
create index if not exists mt_gateway_jobs_runnable
  on public.mt_gateway_jobs (run_after) where status = 'queued';
create index if not exists mt_gateway_jobs_connection
  on public.mt_gateway_jobs (connection_id);
create index if not exists mt_gateway_jobs_user
  on public.mt_gateway_jobs (user_id);

create table if not exists public.mt_gateway_audit (
  id            bigint generated always as identity primary key,
  user_id       uuid not null references auth.users (id) on delete cascade,
  -- Not a foreign key: the trail outlives a deleted connection.
  connection_id uuid not null,
  event         text not null check (event in (
                  'created', 'credential_stored', 'validated', 'synced', 'sync_failed',
                  'sync_retry_scheduled', 'retries_exhausted', 'revoked', 'deleted', 'purged')),
  actor         text not null check (actor in ('user', 'gateway', 'system')),
  detail        jsonb not null default '{}'::jsonb,
  at            timestamptz not null default now()
);
create index if not exists mt_gateway_audit_user on public.mt_gateway_audit (user_id, at desc);

-- updated_at bookkeeping (0001's helper).
drop trigger if exists mt_gateway_connections_touch on public.mt_gateway_connections;
create trigger mt_gateway_connections_touch before update on public.mt_gateway_connections
  for each row execute function public.touch_updated_at();
drop trigger if exists mt_gateway_jobs_touch on public.mt_gateway_jobs;
create trigger mt_gateway_jobs_touch before update on public.mt_gateway_jobs
  for each row execute function public.touch_updated_at();

-- ---------------------------------------------------------------------------
-- RLS and privileges
-- ---------------------------------------------------------------------------
alter table public.mt_gateway_connections enable row level security;
alter table public.mt_gateway_credentials enable row level security;
alter table public.mt_gateway_jobs        enable row level security;
alter table public.mt_gateway_audit       enable row level security;

drop policy if exists mt_gateway_connections_select_own on public.mt_gateway_connections;
create policy mt_gateway_connections_select_own on public.mt_gateway_connections
  for select to authenticated using ((select auth.uid()) = user_id);
drop policy if exists mt_gateway_audit_select_own on public.mt_gateway_audit;
create policy mt_gateway_audit_select_own on public.mt_gateway_audit
  for select to authenticated using ((select auth.uid()) = user_id);

do $$
begin
  if exists (select 1 from pg_roles where rolname = 'anon') then
    revoke all on public.mt_gateway_connections, public.mt_gateway_credentials,
                  public.mt_gateway_jobs, public.mt_gateway_audit from anon;
  end if;
  if exists (select 1 from pg_roles where rolname = 'authenticated') then
    revoke all on public.mt_gateway_connections, public.mt_gateway_credentials,
                  public.mt_gateway_jobs, public.mt_gateway_audit from authenticated;
    grant select on public.mt_gateway_connections, public.mt_gateway_audit to authenticated;
  end if;
end $$;

-- ---------------------------------------------------------------------------
-- Customer functions (SECURITY DEFINER; ownership from auth.uid() only)
-- ---------------------------------------------------------------------------

-- Max live managed connections per user during freemium (mirrors
-- gateway DEFAULT_LIMITS.maxConnectionsPerUser).
create or replace function public.mt_gateway_max_connections() returns integer
  language sql immutable set search_path = '' as $$ select 2 $$;

create or replace function public.mt_gateway_create(
  p_server text, p_login text, p_consent_version text, p_label text default ''
) returns uuid
language plpgsql security definer set search_path = '' as $$
declare
  v_user uuid := auth.uid();
  v_conn uuid;
begin
  if v_user is null then raise exception 'not authenticated' using errcode = '42501'; end if;
  if (select count(*) from public.mt_gateway_connections
       where user_id = v_user and state <> 'revoked') >= public.mt_gateway_max_connections() then
    raise exception 'managed MetaTrader connection limit reached' using errcode = 'P0001';
  end if;
  insert into public.provider_connections (user_id, provider_id, label, status, environment, options)
  values (v_user, 'metatrader', coalesce(nullif(p_label, ''), 'MT5 ' || p_login), 'pending', 'live',
          jsonb_build_object('managed', true))
  returning id into v_conn;
  insert into public.mt_gateway_connections (connection_id, user_id, server, login, consent_at, consent_version)
  values (v_conn, v_user, p_server, p_login, now(), p_consent_version);
  insert into public.mt_gateway_jobs (connection_id, user_id, kind) values (v_conn, v_user, 'validate');
  insert into public.mt_gateway_audit (user_id, connection_id, event, actor, detail)
  values (v_user, v_conn, 'created', 'user', jsonb_build_object('consent_version', p_consent_version));
  return v_conn;
end $$;

-- The Edge tier seals the investor password to the gateway's PUBLIC key after
-- create (the connection id is part of the seal binding) and stores it here.
-- Accepted once, only for the caller's own pending connection.
create or replace function public.mt_gateway_store_credential(
  p_connection_id uuid, p_ciphertext text, p_iv text, p_key_version text
) returns void
language plpgsql security definer set search_path = '' as $$
declare v_user uuid := auth.uid();
begin
  if v_user is null then raise exception 'not authenticated' using errcode = '42501'; end if;
  if not exists (select 1 from public.mt_gateway_connections
                  where connection_id = p_connection_id and user_id = v_user and state = 'pending') then
    raise exception 'that connection does not exist' using errcode = 'P0002';
  end if;
  insert into public.mt_gateway_credentials (connection_id, user_id, ciphertext, iv, key_version)
  values (p_connection_id, v_user, p_ciphertext, p_iv, p_key_version);
  insert into public.mt_gateway_audit (user_id, connection_id, event, actor)
  values (v_user, p_connection_id, 'credential_stored', 'user');
end $$;

-- Revoke: idempotent; atomically removes the credential, cancels jobs, revokes
-- the gateway's device token and marks the connection. Synced data is kept
-- (retention) until mt_gateway_delete.
create or replace function public.mt_gateway_revoke(p_connection_id uuid) returns boolean
language plpgsql security definer set search_path = '' as $$
declare
  v_user uuid := auth.uid();
  v_row public.mt_gateway_connections%rowtype;
begin
  if v_user is null then raise exception 'not authenticated' using errcode = '42501'; end if;
  select * into v_row from public.mt_gateway_connections
   where connection_id = p_connection_id and user_id = v_user for update;
  if not found then raise exception 'that connection does not exist' using errcode = 'P0002'; end if;
  if v_row.state = 'revoked' then return true; end if;
  delete from public.mt_gateway_credentials where connection_id = p_connection_id;
  update public.mt_gateway_jobs
     set status = 'cancelled', lease_token = null, lease_until = null
   where connection_id = p_connection_id and status in ('queued', 'running');
  update public.connector_devices set revoked_at = now()
   where connection_id = p_connection_id and revoked_at is null;
  update public.mt_gateway_connections
     set state = 'revoked', revoked_at = now(), reason = ''
   where connection_id = p_connection_id;
  update public.provider_connections set status = 'disconnected' where id = p_connection_id;
  insert into public.mt_gateway_audit (user_id, connection_id, event, actor)
  values (v_user, p_connection_id, 'revoked', 'user');
  return true;
end $$;

-- Delete: revoke, then remove the connection and (by cascade) every
-- broker-reported row synced for it. The audit trail keeps the event only.
create or replace function public.mt_gateway_delete(p_connection_id uuid) returns boolean
language plpgsql security definer set search_path = '' as $$
declare v_user uuid := auth.uid();
begin
  perform public.mt_gateway_revoke(p_connection_id);
  delete from public.provider_connections where id = p_connection_id and user_id = v_user;
  insert into public.mt_gateway_audit (user_id, connection_id, event, actor)
  values (v_user, p_connection_id, 'deleted', 'user');
  return true;
end $$;

-- ---------------------------------------------------------------------------
-- Gateway functions (service_role only). Lease-token invariants in SQL.
-- ---------------------------------------------------------------------------

create or replace function public.mt_gateway_g_lease(
  p_job_id uuid, p_worker text, p_lease_ms integer
) returns uuid
language plpgsql set search_path = '' as $$
declare v_token uuid := gen_random_uuid();
begin
  update public.mt_gateway_jobs j
     set status = 'running', lease_token = v_token,
         lease_until = now() + make_interval(secs => p_lease_ms / 1000.0), worker_id = p_worker
    from public.mt_gateway_connections c
   where j.id = p_job_id and j.status = 'queued' and j.run_after <= now()
     and c.connection_id = j.connection_id and c.state <> 'revoked';
  if not found then return null; end if;
  update public.mt_gateway_connections c set state = 'validating'
    from public.mt_gateway_jobs j
   where j.id = p_job_id and j.kind = 'validate' and c.connection_id = j.connection_id;
  return v_token;
end $$;

-- The credential is released only to the current, unexpired lease holder of a
-- job whose connection is not revoked.
create or replace function public.mt_gateway_g_credential(p_job_id uuid, p_token uuid)
returns table (connection_id uuid, user_id uuid, server text, login text,
               ciphertext text, iv text, key_version text)
language sql stable set search_path = '' as $$
  select c.connection_id, c.user_id, c.server, c.login, k.ciphertext, k.iv, k.key_version
    from public.mt_gateway_jobs j
    join public.mt_gateway_connections c on c.connection_id = j.connection_id
    join public.mt_gateway_credentials k on k.connection_id = c.connection_id
   where j.id = p_job_id and j.status = 'running' and j.lease_token = p_token
     and j.lease_until >= now() and c.state <> 'revoked'
$$;

create or replace function public.mt_gateway_g_heartbeat(p_job_id uuid, p_token uuid, p_lease_ms integer)
returns boolean
language plpgsql set search_path = '' as $$
begin
  update public.mt_gateway_jobs j
     set lease_until = now() + make_interval(secs => p_lease_ms / 1000.0)
    from public.mt_gateway_connections c
   where j.id = p_job_id and j.status = 'running' and j.lease_token = p_token
     and j.lease_until >= now() and c.connection_id = j.connection_id and c.state <> 'revoked';
  return found;
end $$;

-- Rotate the gateway's per-connection ingest device token (hash only). Creates
-- the managed device row on first use; never un-revokes a revoked connection.
create or replace function public.mt_gateway_g_rotate_device(p_job_id uuid, p_token uuid, p_token_hash text)
returns boolean
language plpgsql set search_path = '' as $$
declare
  v_conn uuid; v_user uuid; v_dev uuid;
begin
  select c.connection_id, c.user_id, c.device_id into v_conn, v_user, v_dev
    from public.mt_gateway_jobs j join public.mt_gateway_connections c on c.connection_id = j.connection_id
   where j.id = p_job_id and j.status = 'running' and j.lease_token = p_token
     and j.lease_until >= now() and c.state <> 'revoked';
  if not found or p_token_hash !~ '^[0-9a-f]{64}$' then return false; end if;
  if v_dev is null then
    insert into public.connector_devices (user_id, connection_id, label, platform, token_hash, connector_version)
    values (v_user, v_conn, 'FortaFlow managed gateway', 'mt5', p_token_hash, 'managed-gateway/1')
    returning id into v_dev;
    update public.mt_gateway_connections set device_id = v_dev where connection_id = v_conn;
  else
    update public.connector_devices set token_hash = p_token_hash, revoked_at = null
     where id = v_dev and connection_id = v_conn;
  end if;
  return true;
end $$;

-- Apply a transition computed by gateway/src/transitions.ts. The SQL validates
-- the lease and the vocabulary; it never resurrects a revoked connection.
create or replace function public.mt_gateway_g_finish(p_job_id uuid, p_token uuid, p_t jsonb)
returns boolean
language plpgsql set search_path = '' as $$
declare
  v_job public.mt_gateway_jobs%rowtype;
  v_c jsonb := coalesce(p_t -> 'connection', '{}'::jsonb);
  v_follow text := p_t ->> 'followUp';
begin
  select * into v_job from public.mt_gateway_jobs
   where id = p_job_id and status = 'running' and lease_token = p_token and lease_until >= now()
   for update;
  if not found then return false; end if;
  if exists (select 1 from public.mt_gateway_connections
              where connection_id = v_job.connection_id and state = 'revoked') then
    return false;
  end if;
  update public.mt_gateway_jobs
     set status = p_t -> 'job' ->> 'status',
         attempts = (p_t -> 'job' ->> 'attempts')::integer,
         run_after = to_timestamp(((p_t -> 'job' ->> 'runAfter')::bigint) / 1000.0),
         last_error = left(coalesce(p_t -> 'job' ->> 'lastError', ''), 500),
         lease_token = null, lease_until = null
   where id = p_job_id;
  update public.mt_gateway_connections set
     state           = coalesce(v_c ->> 'state', state),
     reason          = left(coalesce(v_c ->> 'reason', reason), 500),
     last_success_at = case when v_c ? 'lastSuccessAt' then (v_c ->> 'lastSuccessAt')::timestamptz else last_success_at end,
     cursor_at       = case when v_c ? 'cursor' then (v_c ->> 'cursor')::timestamptz else cursor_at end,
     history_from    = case when v_c ? 'historyFrom' then (v_c ->> 'historyFrom')::timestamptz else history_from end,
     history_to      = case when v_c ? 'historyTo' then (v_c ->> 'historyTo')::timestamptz else history_to end,
     history_partial = case when v_c ? 'historyPartial' then (v_c ->> 'historyPartial')::boolean else history_partial end
   where connection_id = v_job.connection_id;
  if (p_t ->> 'discardCredential')::boolean then
    delete from public.mt_gateway_credentials where connection_id = v_job.connection_id;
  end if;
  insert into public.mt_gateway_audit (user_id, connection_id, event, actor, detail)
  values (v_job.user_id, v_job.connection_id, p_t -> 'audit' ->> 'event', 'gateway',
          coalesce(p_t -> 'audit' -> 'detail', '{}'::jsonb));
  if v_follow is not null then
    insert into public.mt_gateway_jobs (connection_id, user_id, kind)
    values (v_job.connection_id, v_job.user_id, v_follow)
    on conflict do nothing;
  end if;
  return true;
end $$;

create or replace function public.mt_gateway_g_expire_leases() returns integer
language plpgsql set search_path = '' as $$
declare n integer;
begin
  update public.mt_gateway_jobs set status = 'queued', lease_token = null, lease_until = null,
         attempts = attempts + 1
   where status = 'running' and lease_until < now();
  get diagnostics n = row_count;
  return n;
end $$;

create or replace function public.mt_gateway_g_enqueue_due(p_cadence_ms integer, p_max_queued integer)
returns integer
language plpgsql set search_path = '' as $$
declare n integer;
begin
  insert into public.mt_gateway_jobs (connection_id, user_id, kind)
  select c.connection_id, c.user_id, case when c.cursor_at is null then 'backfill' else 'incremental' end
    from public.mt_gateway_connections c
   where c.state in ('active', 'error')
     and exists (select 1 from public.mt_gateway_credentials k where k.connection_id = c.connection_id)
     and (c.last_success_at is null or c.last_success_at <= now() - make_interval(secs => p_cadence_ms / 1000.0))
     and not exists (select 1 from public.mt_gateway_jobs j
                      where j.connection_id = c.connection_id and j.status in ('queued', 'running'))
     and (select count(*) from public.mt_gateway_jobs where status = 'queued') < p_max_queued
  on conflict do nothing;
  get diagnostics n = row_count;
  return n;
end $$;

-- ---------------------------------------------------------------------------
-- EXECUTE privileges: customer functions → authenticated; gateway → service_role.
-- ---------------------------------------------------------------------------
do $$
declare
  f text;
  customer text[] := array[
    'public.mt_gateway_create(text, text, text, text)',
    'public.mt_gateway_store_credential(uuid, text, text, text)',
    'public.mt_gateway_revoke(uuid)',
    'public.mt_gateway_delete(uuid)'];
  gateway text[] := array[
    'public.mt_gateway_g_lease(uuid, text, integer)',
    'public.mt_gateway_g_credential(uuid, uuid)',
    'public.mt_gateway_g_heartbeat(uuid, uuid, integer)',
    'public.mt_gateway_g_rotate_device(uuid, uuid, text)',
    'public.mt_gateway_g_finish(uuid, uuid, jsonb)',
    'public.mt_gateway_g_expire_leases()',
    'public.mt_gateway_g_enqueue_due(integer, integer)'];
begin
  foreach f in array customer || gateway loop
    execute format('revoke all on function %s from public', f);
    if exists (select 1 from pg_roles where rolname = 'anon') then
      execute format('revoke all on function %s from anon', f);
    end if;
    if exists (select 1 from pg_roles where rolname = 'authenticated') then
      execute format('revoke all on function %s from authenticated', f);
    end if;
    if exists (select 1 from pg_roles where rolname = 'service_role') then
      execute format('grant execute on function %s to service_role', f);
    end if;
  end loop;
  if exists (select 1 from pg_roles where rolname = 'authenticated') then
    foreach f in array customer loop
      execute format('grant execute on function %s to authenticated', f);
    end loop;
  end if;
end $$;
