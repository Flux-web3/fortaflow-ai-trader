-- ---------------------------------------------------------------------------
-- Rollback for 0014_provider_read_surface.sql
--
-- NOT in supabase/migrations/ on purpose: `supabase db push` applies every .sql
-- in that directory in sorted order and reads the version from the numeric
-- prefix, so a rollback filed there would be version 0014 too and would undo
-- its own migration on the very next deploy. Same reasoning as
-- 0001_rollback.sql, 0009_rollback.sql, 0012_rollback.sql and
-- 0013_rollback.sql. Paste this into the SQL Editor by hand, on purpose, or
-- not at all.
--
-- THIS FILE REOPENS A SECURITY HOLE. THAT IS WHAT IT IS FOR.
-- Section 1 puts the three functions back the way 0012 left them, which means
-- taking `set search_path = ''` off again and returning them to resolving
-- unqualified names against whatever search_path the caller brought. That is
-- the exact exposure 0014 closed. Run this to unblock a deploy that 0014
-- broke — not because the hardening is inconvenient, and not as a preference.
-- If it is run, the hardening is still owed and should come back as its own
-- migration once whatever failed is understood.
--
-- The blast radius of leaving 0014's §2 in place while something else is wrong
-- is nil, so prefer reverting only the part that actually broke. The two
-- sections below are independent and neither needs the other.
--
-- ORDER MATTERS, AND SECTION 2 IS USUALLY NOT WANTED AT ALL
-- The functions go back first. They advance every sync in the deployment and
-- mint every connector credential, so if this file is being run under pressure
-- that is the part that is urgent. The columns are inert: nothing breaks by
-- leaving them in place, and dropping them destroys data that the migration
-- itself never wrote. Read section 2's own warning before running it.
-- ---------------------------------------------------------------------------


-- ---------------------------------------------------------------------------
-- 1. The three functions, back to their 0012 definitions.
--
-- `create or replace` again, not drop-and-recreate: no signature changes here
-- either, and replace keeps the existing grants where a drop would discard
-- them (0012:329-331 records what that costs — service_role loses EXECUTE and
-- every queue claim returns insufficient_privilege). It also means the
-- functions never stop existing, so a tick landing mid-rollback still resolves.
--
-- The explicit `reset search_path` after each one is belt-and-braces. A
-- `create or replace` that omits the SET clause is supposed to clear it, but
-- that cannot be confirmed from this machine — the same no-psql, no-Docker
-- constraint 0012:334-336 recorded — and a rollback that silently half-applies
-- is worse than one that repeats itself. RESET on a function that has no such
-- setting is a no-op, so the statement is safe either way.
-- ---------------------------------------------------------------------------

create or replace function public.provider_claim_sync_jobs(
  p_max          integer,
  p_now          timestamptz,
  p_lease_ms     integer,
  p_max_attempts integer default null,
  -- Null means every user's jobs, which is what a scheduled worker wants and
  -- what a browser-triggered tick must not have.
  p_user_id      uuid default null
)
returns setof public.provider_sync_jobs
language sql
volatile
as $$
  with claimable as (
    select id
      from public.provider_sync_jobs
     where (p_max_attempts is null or attempts < p_max_attempts)
       and (p_user_id is null or user_id = p_user_id)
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

alter function
  public.provider_claim_sync_jobs(integer, timestamptz, integer, integer, uuid)
  reset search_path;

create or replace function public.provider_count_runnable_sync_jobs(
  p_now          timestamptz,
  p_max_attempts integer default null,
  p_user_id      uuid default null
)
returns bigint
language sql
stable
as $$
  select count(*)
    from public.provider_sync_jobs
   where (p_max_attempts is null or attempts < p_max_attempts)
     and (p_user_id is null or user_id = p_user_id)
     and (
          (status in ('queued', 'failed')
            and (locked_until is null or locked_until <= p_now))
       or (status = 'running'
            and locked_until is not null and locked_until <= p_now)
     );
$$;

alter function
  public.provider_count_runnable_sync_jobs(timestamptz, integer, uuid)
  reset search_path;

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

alter function
  public.claim_connector_pairing(text, timestamptz, uuid, text, text, text, text)
  reset search_path;


-- ---------------------------------------------------------------------------
-- 2. The two columns. OPTIONAL, LOSSY, AND USUALLY THE WRONG THING TO RUN.
--
-- Stop here unless the columns themselves are the problem. They are nullable
-- with no default, nothing in the schema depends on them, and no existing
-- reader of `fee` was changed by 0014 — so leaving them in place while
-- section 1 above is reverted costs nothing and breaks nothing. Dropping them
-- is only correct if a later migration must reintroduce the names with a
-- different type, which is not a situation that exists today.
--
-- WHAT IT COSTS IF RUN
-- Every commission and swap split written since 0014 was applied, from the
-- columns. As with 0012's rollback, that is recoverable rather than gone: the
-- connector writes the untouched provider payload to `provider_executions.raw`
-- as well (0008:399-404, and 0012_rollback.sql:18-23 relies on the same
-- property), so a re-applied 0014 can be backfilled from jsonb instead of from
-- a re-sync. Confirm that for the fills that matter before running this rather
-- than assuming it — the guarantee is the connector's, not the schema's.
--
-- `drop column` also takes the two `comment on column` texts with it, which is
-- correct: a comment that says "NULL means the split was never recorded" would
-- be describing a column that no longer exists.
-- ---------------------------------------------------------------------------

alter table public.provider_executions
  drop column if exists commission,
  drop column if exists swap;
