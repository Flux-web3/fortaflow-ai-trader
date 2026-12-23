-- ===========================================================================
-- 0031 - disconnecting a provider connection is one transaction, and it is final
--
-- WHAT WAS WRONG
-- Disconnecting deleted the stored credential, cancelled `queued` jobs and set
-- status = 'disconnected', as separate requests. For MetaTrader 5 that stopped nothing: a
-- paired computer is identified by its own token, and nothing on that path looked at the
-- connection. So after a disconnect
--   * a paired computer kept sending, and its data kept being stored;
--   * an unused pairing code could still pair a computer, and a new code could be made;
--   * a credential check already in progress could write status = 'connected' again;
--   * `failed` (waiting to retry) and `running` jobs carried on;
--   * a request that died half way left some of the steps undone.
--
-- WHAT THIS FILE DOES
-- Puts the rule in the database, where every writer meets it: a delayed worker, an edge
-- function that has not been redeployed, or a path nobody has written yet.
--   1. evidence columns;
--   2. status 'disconnected' is final, and reaching it cleans up in the same transaction;
--   3. the write fence: nothing is stored for a connection that is disconnected or gone;
--   4. a revoked device stays revoked, a cancelled job stays cancelled;
--   5. claiming a pairing code checks the connection first;
--   6. disconnect_provider_connection() and purge_provider_connection();
--   7. connections that were already disconnected get the clean-up they missed.
--
-- Applies to every row in provider_connections (MetaTrader 5 and the exchanges). cTrader
-- does not use these tables (broker_connections, 0006) and is not affected.
-- Stored history is not deleted by a disconnect. Only purge_provider_connection() does that.
--
-- LOCK ORDER (why this cannot deadlock with itself)
-- Everything takes the connection row before the rows this file changes under it. A writer
-- takes it FOR SHARE, so writers do not block each other; a disconnect takes it for update,
-- so it waits for writes already being stored and every later write sees 'disconnected'.
-- The fence first reads the status without a lock, so once a disconnect has committed a late
-- writer is refused at once instead of queueing behind a purge.
--
-- DEPENDENCIES: 0008, 0012, 0014, 0017 only. Not 0025-0030 (0028-0030 are reserved by the
-- open SPR-09 pull request), so it applies to production's 0024 as well as to main's 0027.
-- ORDER: apply this BEFORE deploying the matching `integrations` and `connector` functions.
-- The currently deployed functions keep working with it, and are fenced by it.
-- SQLSTATE ZD001 means "this connection is disconnected or gone"; the functions map it.
-- ===========================================================================

-- ---------------------------------------------------------------------------
-- 1. Evidence. All nullable: null means "not known to have happened".
-- ---------------------------------------------------------------------------
alter table public.provider_connections
  add column disconnected_at timestamptz;
comment on column public.provider_connections.disconnected_at is
  'When FortaFlow stopped accepting data for this connection. Set once, by trigger.';

alter table public.connector_devices
  add column refused_at  timestamptz,
  add column unpaired_at timestamptz;
comment on column public.connector_devices.refused_at is
  'First request from this device refused AFTER it was revoked: evidence that the connector on the computer has been told to stop. Null: it has not called since.';
comment on column public.connector_devices.unpaired_at is
  'When the connector reported that it had deleted its own pairing from the computer. Null: never reported.';

-- ---------------------------------------------------------------------------
-- 2. 'disconnected' is final, and cleans up as it is reached.
-- ---------------------------------------------------------------------------

-- Everything that could still act for a connection. Idempotent: it only touches what is live.
create function public.provider_connection_retire(p_connection uuid)
returns void language plpgsql volatile security invoker set search_path = '' as $$
declare
  v_now timestamptz := pg_catalog.clock_timestamp();
begin
  delete from public.provider_credentials where connection_id = p_connection;
  update public.connector_devices set revoked_at = v_now
    where connection_id = p_connection and revoked_at is null;
  update public.connector_pairings set expires_at = least(expires_at, v_now)
    where connection_id = p_connection and claimed_at is null and expires_at > v_now;
  -- `failed` is included because a failed job with attempts left is claimed again. Clearing
  -- the lease also makes a running worker's own conditional writes match nothing.
  update public.provider_sync_jobs
    set status = 'cancelled', locked_until = null, finished_at = v_now, phase = 'Stopped: disconnected'
    where connection_id = p_connection and status in ('queued', 'running', 'failed');
end;
$$;

create function public.provider_connection_transition()
returns trigger language plpgsql volatile security invoker set search_path = '' as $$
begin
  if tg_op = 'INSERT' then
    new.disconnected_at := case when new.status = 'disconnected' then pg_catalog.clock_timestamp() end;
    return new;
  end if;
  if old.status = 'disconnected' then
    if new.status <> 'disconnected' then
      raise exception 'connection % is disconnected and stays disconnected', old.id
        using errcode = 'ZD001', hint = 'Connect the provider again: that makes a new connection.';
    end if;
    new.disconnected_at := old.disconnected_at;
  else
    new.disconnected_at := case when new.status = 'disconnected' then pg_catalog.clock_timestamp() end;
  end if;
  return new;
end;
$$;

create function public.provider_connection_after_disconnect()
returns trigger language plpgsql volatile security invoker set search_path = '' as $$
begin
  perform public.provider_connection_retire(new.id);
  return null;
end;
$$;

create trigger provider_connections_transition
  before insert or update on public.provider_connections
  for each row execute function public.provider_connection_transition();
create trigger provider_connections_after_disconnect
  after update on public.provider_connections
  for each row when (old.status <> 'disconnected' and new.status = 'disconnected')
  execute function public.provider_connection_after_disconnect();

-- ---------------------------------------------------------------------------
-- 3. The write fence.
--
-- TG_ARGV[0] says how the row names its connection: 'connection' (connection_id on the row)
-- or 'account' (through provider_accounts). It also refuses a row whose user_id is not the
-- connection's owner: the functions write with the service role, which RLS does not check.
-- ---------------------------------------------------------------------------
create function public.provider_connection_fence()
returns trigger language plpgsql volatile security invoker set search_path = '' as $$
declare
  r record;
  v_connection uuid;
  v_status public.provider_connection_status;
  v_owner uuid;
begin
  -- A cascade (purge, or deleting the user) removes rows from inside a foreign-key trigger.
  if tg_op = 'DELETE' and pg_catalog.pg_trigger_depth() > 1 then
    return old;
  end if;
  if tg_op = 'DELETE' then r := old; else r := new; end if;

  if tg_argv[0] = 'account' then
    select a.connection_id into v_connection
      from public.provider_accounts a where a.id = r.account_id;
  else
    v_connection := r.connection_id;
  end if;

  select c.status, c.user_id into v_status, v_owner
    from public.provider_connections c where c.id = v_connection;
  if found and v_status <> 'disconnected' then
    -- Wait for a disconnect that is in progress, then look again.
    select c.status, c.user_id into v_status, v_owner
      from public.provider_connections c where c.id = v_connection for share;
  end if;

  -- A browser role cannot write these tables at all, and
  -- this trigger runs before row security says so: give the same answer it would.
  if (not found or v_status = 'disconnected') and pg_catalog.row_security_active(tg_relid) then
    raise exception 'permission denied for table %', tg_table_name using errcode = '42501';
  end if;
  if not found or v_status = 'disconnected' then
    raise exception 'nothing can be stored in % for a connection that is disconnected or gone', tg_table_name
      using errcode = 'ZD001';
  end if;
  if r.user_id is distinct from v_owner then
    raise exception 'this % row belongs to a different user from its connection', tg_table_name
      using errcode = '42501';
  end if;
  return r;
end;
$$;

do $$
declare
  t text;
begin
  foreach t in array array['provider_credentials', 'provider_accounts'] loop
    execute format('create trigger %I before insert or update on public.%I
      for each row execute function public.provider_connection_fence(%L)', t || '_fence', t, 'connection');
  end loop;
  -- Inserts only: a disconnect updates these itself, and section 4 guards later updates.
  foreach t in array array['connector_pairings', 'connector_devices', 'provider_sync_jobs'] loop
    execute format('create trigger %I before insert on public.%I
      for each row execute function public.provider_connection_fence(%L)', t || '_fence', t, 'connection');
  end loop;
  foreach t in array array['provider_instruments', 'provider_orders', 'provider_executions',
                           'provider_transactions', 'provider_sync_cursors'] loop
    execute format('create trigger %I before insert or update on public.%I
      for each row execute function public.provider_connection_fence(%L)', t || '_fence', t, 'account');
  end loop;
  -- These two hold current state, and a sync deletes what is no longer reported. A late one
  -- must not empty the history a disconnect promised to keep.
  foreach t in array array['provider_positions', 'provider_balances'] loop
    execute format('create trigger %I before insert or update or delete on public.%I
      for each row execute function public.provider_connection_fence(%L)', t || '_fence', t, 'account');
  end loop;
end;
$$;

-- ---------------------------------------------------------------------------
-- 4. Revoked stays revoked; cancelled stays cancelled.
-- ---------------------------------------------------------------------------
create function public.connector_device_revocation_is_final()
returns trigger language plpgsql volatile security invoker set search_path = '' as $$
begin
  -- Kept rather than refused: two revocations at once both succeed, and the first time stands.
  if old.revoked_at is not null then new.revoked_at := old.revoked_at; end if;
  if old.refused_at is not null then new.refused_at := old.refused_at; end if;
  if old.unpaired_at is not null then new.unpaired_at := old.unpaired_at; end if;
  if new.connection_id <> old.connection_id or new.user_id <> old.user_id then
    raise exception 'a paired device cannot be moved to another connection or user' using errcode = '42501';
  end if;
  return new;
end;
$$;
create trigger connector_devices_revocation_is_final
  before update on public.connector_devices
  for each row execute function public.connector_device_revocation_is_final();

create function public.provider_sync_job_cancel_is_final()
returns trigger language plpgsql volatile security invoker set search_path = '' as $$
begin
  raise exception 'sync job % was cancelled', old.id using errcode = 'ZD001';
end;
$$;
create trigger provider_sync_jobs_cancel_is_final
  before update on public.provider_sync_jobs
  for each row when (old.status = 'cancelled' and new.status <> 'cancelled')
  execute function public.provider_sync_job_cancel_is_final();

-- ---------------------------------------------------------------------------
-- 5. Claiming a pairing code: same signature, grants and answer as 0014, plus the connection
-- check. Taking the connection first keeps the lock order; a code for a disconnected
-- connection returns no row, exactly like a wrong or used one.
-- ---------------------------------------------------------------------------
create or replace function public.claim_connector_pairing(
  p_code_hash         text,
  p_now               timestamptz,
  p_device_id         uuid,
  p_token_hash        text,
  p_label             text,
  p_platform          text,
  p_connector_version text default null
)
returns table (user_id uuid, connection_id uuid)
language sql volatile set search_path = '' as $$
  select 1 from public.provider_connections as c
   where c.id = (select p.connection_id from public.connector_pairings as p where p.code_hash = p_code_hash)
     for share;

  with won as (
    update public.connector_pairings as p
       set claimed_at        = p_now,
           claimed_device_id = p_device_id,
           updated_at        = p_now
     where p.code_hash  = p_code_hash
       and p.claimed_at is null
       and p.expires_at >  p_now
       and exists (select 1 from public.provider_connections as c
                    where c.id = p.connection_id and c.status <> 'disconnected')
    returning p.user_id, p.connection_id
  ),
  created as (
    insert into public.connector_devices (
      id, user_id, connection_id, label, platform, connector_version, token_hash, created_at, updated_at
    )
    select p_device_id, w.user_id, w.connection_id, p_label, p_platform, p_connector_version,
           p_token_hash, p_now, p_now
      from won as w
    returning connector_devices.user_id, connector_devices.connection_id
  )
  select created.user_id, created.connection_id from created;
$$;

-- ---------------------------------------------------------------------------
-- 6. What the `integrations` function calls.
-- ---------------------------------------------------------------------------

-- Disconnect, then report what is true now rather than what was attempted. Safe to repeat: a
-- second call changes nothing and returns the original time. A connection that is not this
-- user's and one that never existed give the same answer. `remaining` must be all zeros.
create function public.disconnect_provider_connection(p_user_id uuid, p_connection_id uuid)
returns jsonb language plpgsql volatile security invoker set search_path = '' as $$
declare
  v_changed boolean;
  v_row public.provider_connections;
begin
  update public.provider_connections c set status = 'disconnected', last_error = ''
    where c.id = p_connection_id and c.user_id = p_user_id and c.status <> 'disconnected';
  v_changed := found;
  select * into v_row from public.provider_connections c
    where c.id = p_connection_id and c.user_id = p_user_id;
  if not found then return pg_catalog.jsonb_build_object('found', false); end if;

  return pg_catalog.jsonb_build_object(
    'found', true,
    'changed', v_changed,
    'provider_id', v_row.provider_id,
    'disconnected_at', v_row.disconnected_at,
    'devices', (select pg_catalog.jsonb_build_object(
        'total', count(*), 'refused', count(d.refused_at), 'unpaired', count(d.unpaired_at),
        'confirmed', count(*) filter (where d.refused_at is not null or d.unpaired_at is not null))
      from public.connector_devices d where d.connection_id = p_connection_id),
    'remaining', pg_catalog.jsonb_build_object(
      'credentials', (select count(*) from public.provider_credentials k where k.connection_id = p_connection_id),
      'live_devices', (select count(*) from public.connector_devices d
                        where d.connection_id = p_connection_id and d.revoked_at is null),
      'open_codes', (select count(*) from public.connector_pairings p
                      where p.connection_id = p_connection_id and p.claimed_at is null
                        and p.expires_at > pg_catalog.clock_timestamp()),
      'open_jobs', (select count(*) from public.provider_sync_jobs j
                     where j.connection_id = p_connection_id and j.status in ('queued', 'running', 'failed'))));
end;
$$;

-- Delete a connection that is ALREADY disconnected, with everything synced through it. Two
-- steps on purpose: late writers are refused before the delete starts, and a purge that fails
-- leaves a complete disconnect behind that can simply be purged again.
create function public.purge_provider_connection(p_user_id uuid, p_connection_id uuid)
returns boolean language plpgsql volatile security invoker set search_path = '' as $$
begin
  delete from public.provider_connections c
    where c.id = p_connection_id and c.user_id = p_user_id and c.status = 'disconnected';
  return found;
end;
$$;

-- Everything here is reached through the service role. Trigger functions are called by nobody.
do $$
declare
  f text;
  r text;
begin
  foreach f in array array[
    'provider_connection_retire(uuid)', 'provider_connection_transition()',
    'provider_connection_after_disconnect()', 'provider_connection_fence()',
    'connector_device_revocation_is_final()', 'provider_sync_job_cancel_is_final()',
    'disconnect_provider_connection(uuid, uuid)', 'purge_provider_connection(uuid, uuid)'] loop
    execute format('revoke execute on function public.%s from public', f);
    foreach r in array array['anon', 'authenticated', 'service_role'] loop
      if exists (select 1 from pg_catalog.pg_roles where rolname = r) then
        execute format('revoke execute on function public.%s from %I', f, r);
        -- `retire` runs inside the service role's own UPDATE, so it needs the grant too.
        if r = 'service_role' and f like any (array['disconnect\_%', 'purge\_%', '%\_retire(uuid)']) then
          execute format('grant execute on function public.%s to %I', f, r);
        end if;
      end if;
    end loop;
  end loop;
end;
$$;

-- ---------------------------------------------------------------------------
-- 7. Connections disconnected before this file existed. The time is the best one recorded.
-- ---------------------------------------------------------------------------
alter table public.provider_connections disable trigger provider_connections_transition;
update public.provider_connections set disconnected_at = updated_at where status = 'disconnected';
alter table public.provider_connections enable trigger provider_connections_transition;
select public.provider_connection_retire(id) from public.provider_connections where status = 'disconnected';
