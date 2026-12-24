-- ===========================================================================
-- Rollback for 0031 (disconnecting a provider connection is one transaction, and final).
--
-- Restores the schema to exactly its state before 0031 (proved by
-- tests/sql/connection_disconnect_rollback_parity.sql). Rows are kept: devices revoked, codes
-- expired, jobs cancelled and credentials deleted by a disconnect stay that way. The three
-- evidence columns are dropped with what they recorded.
--
-- AFTER THIS, a paired MetaTrader 5 computer can again send data to a connection disconnected
-- later. Redeploy the previous `integrations` and `connector` functions first: the new
-- `integrations` calls functions this file drops, and its disconnect then fails (it says so
-- and changes nothing).
-- ===========================================================================
do $$
declare
  t text;
begin
  foreach t in array array['provider_credentials', 'provider_accounts', 'connector_pairings', 'connector_devices',
      'provider_sync_jobs', 'provider_instruments', 'provider_orders', 'provider_executions',
      'provider_transactions', 'provider_sync_cursors', 'provider_positions', 'provider_balances'] loop
    execute format('drop trigger if exists %I on public.%I', t || '_fence', t);
  end loop;
end;
$$;
drop trigger if exists provider_sync_jobs_cancel_is_final on public.provider_sync_jobs;
drop trigger if exists connector_devices_revocation_is_final on public.connector_devices;
drop trigger if exists provider_connections_after_disconnect on public.provider_connections;
drop trigger if exists provider_connections_transition on public.provider_connections;

drop function if exists public.purge_provider_connection(uuid, uuid);
drop function if exists public.disconnect_provider_connection(uuid, uuid);
drop function if exists public.provider_sync_job_cancel_is_final();
drop function if exists public.connector_device_revocation_is_final();
drop function if exists public.provider_connection_fence();
drop function if exists public.provider_connection_after_disconnect();
drop function if exists public.provider_connection_transition();
drop function if exists public.provider_connection_retire(uuid);

alter table public.connector_devices drop column if exists unpaired_at, drop column if exists refused_at;
alter table public.provider_connections drop column if exists disconnected_at;

-- 0014's definition, unchanged. `create or replace` keeps the grants.
create or replace function public.claim_connector_pairing(
  p_code_hash         text,
  p_now               timestamptz,
  p_device_id         uuid,
  p_token_hash        text,
  p_label             text,
  p_platform          text,
  p_connector_version text default null
)
-- The tenancy the caller must then use. Returned rather than accepted: the Edge
-- Function has no user id at this point and must not take one from the request
-- body, so the pairing row is the only place these two values can come from.
returns table (user_id uuid, connection_id uuid)
language sql
volatile
security invoker
set search_path = ''
as $$
  with won as (
    update public.connector_pairings as p
       set claimed_at        = p_now,
           claimed_device_id = p_device_id,
           updated_at        = p_now
     where p.code_hash  = p_code_hash
       and p.claimed_at is null
       and p.expires_at >  p_now
    returning p.user_id, p.connection_id
  ),
  created as (
    insert into public.connector_devices (
      id,
      user_id,
      connection_id,
      label,
      platform,
      connector_version,
      token_hash,
      created_at,
      updated_at
    )
    select
      p_device_id,
      w.user_id,
      w.connection_id,
      p_label,
      p_platform,
      p_connector_version,
      p_token_hash,
      p_now,
      p_now
      from won as w
    returning connector_devices.user_id, connector_devices.connection_id
  )
  select created.user_id, created.connection_id from created;
$$;

do $$
begin
  if pg_catalog.to_regclass('supabase_migrations.schema_migrations') is not null then
    delete from supabase_migrations.schema_migrations where version = '0031';
  end if;
end;
$$;
