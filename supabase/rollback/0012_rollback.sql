-- Rollback for 0012_mt5_connector.sql
--
-- WHY THIS FILE IS NOT IN ../migrations/
--   `supabase db push` sweeps every .sql in migrations/ in sorted order and reads the
--   version from the numeric prefix, so a rollback filed there would be version 0012
--   too and would run immediately after the thing it undoes. Same reasoning as
--   0001_rollback.sql, 0009_rollback.sql and 0011_rollback.sql. Paste this into the
--   SQL Editor by hand, on purpose, or not at all.
--
-- WHAT IT COSTS
--   Every paired connector. Dropping connector_devices destroys the token hashes, so
--   every trader who installed the connector has to pair again from a fresh code —
--   their local token will authenticate against nothing and the connector will exit on
--   401, which is the correct behaviour but looks like a broken install. There is no
--   partial recovery: a hash cannot be reconstructed from the token, and the token
--   only exists on the trader's own machine.
--
--   It also costs every MetaTrader stop, target, swap, commission, magic number,
--   broker comment and margin level promoted out of `raw` since 0012 was applied —
--   but only from the *columns*. The connector writes the untouched payload to `raw`
--   as well, so unlike 0011 the values are still there and a re-applied 0012 can be
--   backfilled from jsonb rather than from a re-sync. That is the whole reason `raw`
--   exists (0008:399-404).
--
--   Take a verified, encrypted backup first (scripts/ops/backup-gate) if there is any
--   chance of re-applying, or every trader re-pairs. Do NOT copy the rows into another
--   table or schema here: such a copy stays behind when a person deletes their account, and
--   0032 then stops every deletion until somebody removes it
--   (docs/operations/account-data-runbook.md).
--
-- ORDER MATTERS
--   The queue functions go back FIRST. They are the mechanism that advances every
--   sync in the deployment, and restoring them last would leave a window where the
--   four-argument signature does not exist and every claim returns PGRST202. Tables
--   can wait; the queue cannot.


-- ---------------------------------------------------------------------------
-- 1. Restore the queue functions to their 0008 signatures.
--
-- Drop-and-recreate again, for the same reason as in 0012: `create or replace`
-- cannot shorten an argument list either. Any caller already passing p_user_id
-- will start getting PGRST202, so roll the Edge Function back first or accept
-- that ticks fail until you do.
-- ---------------------------------------------------------------------------

drop function if exists public.provider_claim_sync_jobs(
  integer, timestamptz, integer, integer, uuid
);
drop function if exists public.provider_count_runnable_sync_jobs(
  timestamptz, integer, uuid
);

create function public.provider_claim_sync_jobs(
  p_max          integer,
  p_now          timestamptz,
  p_lease_ms     integer,
  p_max_attempts integer default null
)
returns setof public.provider_sync_jobs
language sql
volatile
as $$
  with claimable as (
    select id
      from public.provider_sync_jobs
     where (p_max_attempts is null or attempts < p_max_attempts)
       and (
            (status in ('queued', 'failed')
              and (locked_until is null or locked_until <= p_now))
         or (status = 'running'
              and locked_until is not null and locked_until <= p_now)
       )
     order by created_at, id
     limit greatest(coalesce(p_max, 0), 0)
       for update skip locked
  )
  update public.provider_sync_jobs as j
     set status       = 'running',
         locked_until = p_now
                        + make_interval(secs => coalesce(p_lease_ms, 0)::double precision
                                               / 1000),
         attempts     = j.attempts + 1,
         started_at   = p_now
    from claimable as c
   where j.id = c.id
  returning j.*;
$$;

create function public.provider_count_runnable_sync_jobs(
  p_now          timestamptz,
  p_max_attempts integer default null
)
returns bigint
language sql
stable
as $$
  select count(*)
    from public.provider_sync_jobs
   where (p_max_attempts is null or attempts < p_max_attempts)
     and (
          (status in ('queued', 'failed')
            and (locked_until is null or locked_until <= p_now))
       or (status = 'running'
            and locked_until is not null and locked_until <= p_now)
     );
$$;

-- 0008 §17's privileges, re-issued against the restored signatures. A freshly
-- created function is executable by PUBLIC, so skipping this hands the queue to
-- every signed-in user — the exact hole 0008 closed.
revoke execute on function
  public.provider_claim_sync_jobs(integer, timestamptz, integer, integer) from public;
revoke execute on function
  public.provider_count_runnable_sync_jobs(timestamptz, integer) from public;

do $$
begin
  if exists (select 1 from pg_roles where rolname = 'service_role') then
    grant execute on function
      public.provider_claim_sync_jobs(integer, timestamptz, integer, integer)
      to service_role;
    grant execute on function
      public.provider_count_runnable_sync_jobs(timestamptz, integer)
      to service_role;
  end if;
end $$;


-- ---------------------------------------------------------------------------
-- 2. Drop the promoted MetaTrader columns.
--
-- The values survive in each table's `raw` jsonb, so this is recoverable in a way
-- the device tokens are not.
-- ---------------------------------------------------------------------------

alter table public.provider_positions
  drop column if exists stop_loss,
  drop column if exists take_profit,
  drop column if exists swap,
  drop column if exists commission;

alter table public.provider_orders
  drop column if exists stop_loss,
  drop column if exists take_profit;

alter table public.provider_executions
  drop column if exists magic,
  drop column if exists comment;

alter table public.provider_accounts
  drop column if exists margin_level;


-- ---------------------------------------------------------------------------
-- 3. Drop the two tables.
--
-- Devices before pairings: connector_pairings.claimed_device_id references
-- connector_devices, so the constraint has to go first. Dropping the constraint
-- explicitly rather than relying on `cascade` keeps the failure legible if
-- something else has since started referencing either table.
--
-- The triggers and the RLS state go with the tables; there is nothing to restore
-- separately, because 0012 added no policy to either one.
-- ---------------------------------------------------------------------------

alter table if exists public.connector_pairings
  drop constraint if exists connector_pairings_device_fkey;

-- The pairing claim goes before its tables. It writes to both of them, so dropping
-- it first means there is no window in which a `pair` request could reach a function
-- whose tables have gone -- it fails as PGRST202, a missing endpoint, rather than as
-- an internal error about a missing relation. Both are failures; only one of them
-- says what happened.
drop function if exists public.claim_connector_pairing(
  text, timestamptz, uuid, text, text, text, text
);

drop trigger if exists connector_devices_touch  on public.connector_devices;
drop trigger if exists connector_pairings_touch on public.connector_pairings;

drop table if exists public.connector_devices;
drop table if exists public.connector_pairings;

-- Indexes were created on the dropped tables and went with them. Nothing on
-- provider_* was indexed by 0012, so no index needs recreating here.
