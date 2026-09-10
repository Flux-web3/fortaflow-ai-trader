-- ===========================================================================
-- 0014 — commission and swap on fills, and search_path on 0012's functions.
--
-- Run after 0013. Two changes that look unrelated travel together because both
-- are purely additive, both are verifiable by reading rather than by running,
-- and neither depends on the other:
--   1. provider_executions gains the two fee components MetaTrader reports
--      separately, so a fill's cost stops being a single opaque total.
--   2. the functions 0012 created gain `set search_path = ''`, which
--      0012:333-339 deferred by name and left as a separate testable change.
--
-- Idempotent. Both column adds carry `if not exists`, and every function is
-- re-declared with `create or replace`, so re-running this file against a
-- project that already has it changes nothing.
--
-- NOTHING HERE WIDENS ACCESS. No policy is added and none is relaxed. The
-- three tables that deliberately run RLS-enabled-with-no-policy —
-- provider_credentials (0008:1271-1274), connector_devices and
-- connector_pairings (0012:247-258) — keep exactly that shape and keep their
-- revoked grants; they are named here only as the tables two of the restated
-- function bodies write to. A migration that hardens one thing while quietly
-- loosening another is worse than no migration at all.
-- ===========================================================================


-- ---------------------------------------------------------------------------
-- 1. provider_executions.commission and .swap — the fee, itemised.
--
-- `fee` (0008:587) is a single signed total, and 0008:554-557 already records
-- that brokers book swap and commission after the fill, which is the reason
-- the sync re-reads a three-day window at all. MetaTrader reports those two
-- amounts separately on every deal and we have been summing them into `fee`
-- and discarding the split, so "how much of last month went on overnight
-- financing" is a question the journal cannot answer from its own fills. The
-- number exists upstream and nowhere in our schema.
--
-- `fee` KEEPS ITS EXISTING MEANING: commission plus swap plus any other
-- charge, summed and signed. These two columns are additional detail beside
-- it, not a replacement for it. Every existing reader of `fee` — P&L, the
-- journal, analytics — stays correct as written and none of them changes.
-- Anything that starts reading the new columns must not also add them to
-- `fee`, or it double-counts the cost of every trade.
--
-- The sibling columns on provider_positions (0012:207-213) hold the same two
-- quantities for an *open* position, so these are their realised counterparts
-- on a fill. They take the same names and the same numeric(38, 18) as those
-- and as `fee` itself: one shape for one concept, so the connector serialises
-- the amount identically wherever it appears and no arithmetic between the
-- three columns can round differently depending on which one it started from.
--
-- NULLABLE, NO DEFAULT, AND THE ABSENCE OF A DEFAULT IS THE POINT
-- Every fill already in this table was written before these columns existed.
-- Its commission and swap components were never stored separately — they were
-- summed into `fee` and the split was dropped — so there is nothing to
-- backfill from and NULL is the only honest answer for a historical row.
--
-- `default 0` would write a number that reads as data. It asserts that a fill
-- which certainly did carry commission carried none, and a trader summing the
-- column across a year of trading would be shown a financing bill of zero with
-- nothing to indicate the figure was invented by a migration. NULL renders as
-- unavailable. Zero renders as free. Only one of those is true.
--
-- Nullable-and-defaultless is also what decouples this migration from the
-- connector release, in both directions, for the reason 0012:193-197 sets out:
-- a NOT NULL column with no default rejects every insert from code that
-- predates it, and new code reading a column that predates the migration fails
-- the other way. Either deploy order works here, so neither has to wait.
-- ---------------------------------------------------------------------------

alter table public.provider_executions
  -- The broker's charge on the deal itself. Signed on `fee`'s convention
  -- (0008:559-562): negative when it cost the trader, positive for a rebate.
  -- An unsigned column sums to the wrong net for any account that ever earned
  -- one, which is the same trap that made `fee` signed.
  add column if not exists commission numeric(38, 18),
  -- Overnight financing attributed to this deal. Signed because a carry trade
  -- earns it, matching the provider_positions column this mirrors.
  add column if not exists swap       numeric(38, 18);

comment on column public.provider_executions.commission is
  'The broker commission component of this fill, signed like fee (negative when it cost the trader). NULL means the split was never recorded, not that the fill was free: fills written before migration 0014 summed commission into fee and discarded the component. Render it as unavailable rather than substituting zero, and never add it to fee — fee already includes it.';

comment on column public.provider_executions.swap is
  'The overnight financing component of this fill, signed (positive when a carry trade earned it). NULL means the split was never recorded, not that financing was zero: fills written before migration 0014 summed swap into fee and discarded the component. Render it as unavailable rather than substituting zero, and never add it to fee — fee already includes it.';


-- ---------------------------------------------------------------------------
-- 2. `set search_path = ''` on the functions 0012 created.
--
-- 0012:333-339 named this and deferred it: "NOT DONE HERE: `set search_path =
-- ''` on both functions. It is a real hardening and this is the natural moment
-- for it, but it cannot be verified from this machine ... Left as a separate,
-- testable change rather than bundled into a feature migration." This is that
-- separate change, and it is the whole of what this section does.
--
-- WHAT IT PREVENTS
-- A function with an unpinned search_path resolves its unqualified names at
-- execution time against whatever the *caller's* search_path says. Anyone able
-- to set a search_path and create objects can therefore put a table or
-- function of their own in front of the one the body meant, and the body runs
-- against it with the privileges of whoever invoked the function. Pinning the
-- path empty removes the caller's influence entirely: nothing resolves unless
-- this file says where it lives.
--
-- WHY ALL THREE FUNCTIONS AND NOT ONLY THE TWO 0012'S NOTE NAMES
-- The note is attached to §5 and speaks of "both functions", meaning the two
-- queue functions. But 0012 also creates claim_connector_pairing in §6, and
-- 0012:470-474 defends it with "Object names are schema-qualified throughout,
-- which is the mitigation that actually matters for search_path" — which is
-- true, and is also an argument for pinning the path, not against it, since
-- qualification is only a mitigation for as long as nobody adds an unqualified
-- name later. Leaving one of three functions unpinned would make the next
-- reader ask which of the two rules applies. All three, and the question
-- stops.
--
-- WHY `create or replace` AND NOT 0012'S DROP-AND-RECREATE
-- 0012:317-319 had to drop, because it was changing argument lists and
-- `create or replace function` cannot do that. This file changes no signature
-- at all, so replace is available — and it is strictly the safer of the two
-- here, because replace preserves the function's existing privileges while a
-- drop discards them (0012:329-331 records what that costs: service_role loses
-- EXECUTE and every queue claim comes back as insufficient_privilege). There
-- is no window in which the function does not exist.
--
-- The revoke/grant blocks from 0012 §5 and §6 are restated below anyway, after
-- the definitions. They are no-ops against a `create or replace` and are here
-- so this file states the intended privileges rather than inheriting them
-- invisibly.
--
-- WHAT CHANGED INSIDE THE BODIES, AND WHAT DID NOT
-- Every table was already schema-qualified in 0012, so no table reference
-- moved. The only edits are `pg_catalog.` prefixes on two built-in calls —
-- `make_interval` and `count` — plus one whitespace re-wrap where the prefix
-- pushed a line past the width the rest of the file keeps to. Nothing else in
-- any of the three bodies differs from 0012 by a character.
--
-- Those two prefixes are belt-and-braces rather than load-bearing: pg_catalog
-- is searched implicitly, and first, whenever it is not named in search_path,
-- so neither call was reachable by a shadowing attack even before this change.
-- They are written out so a future editor extending a body has the convention
-- in front of them instead of having to know that rule.
--
-- `coalesce` and `greatest` are deliberately NOT prefixed. They are parser
-- constructs, not catalog functions, and `pg_catalog.coalesce(...)` is a
-- syntax error rather than a stylistic choice — they never consulted
-- search_path and cannot be shadowed. 0009:301 leaves `coalesce` bare inside
-- an already-pinned function for the same reason.
--
-- `security invoker` is now stated outright on all three. It was the default
-- 0012 relied on by omission, so this changes no behaviour whatsoever; it is
-- spelled out because 0009:276 and 0010:65 spell it out, and on a migration
-- whose subject is privilege resolution the reader should not have to infer it.
--
-- THE ONE COST
-- A SQL function carrying a SET clause cannot be inlined by the planner. Of
-- these three only provider_count_runnable_sync_jobs was ever a candidate —
-- the other two contain data-modifying CTEs and were never inlinable — and it
-- is invoked as a top-level RPC rather than nested inside a larger query, so
-- there is no plan for it to have been folded into. Nothing measurable is
-- given up. It would matter if one of these were ever called from inside
-- another query, which is worth knowing before writing that call.
-- ---------------------------------------------------------------------------

-- The `status in ('queued', 'failed')` comparisons below survive an empty
-- search_path untouched, which is worth stating because it looks like it should
-- not. `status` is provider_job_status (0008:217, 0008:797), a type in `public`
-- that is never named here: the literals are untyped and get coerced to
-- whatever the column already is, and the column's type is carried by the
-- column reference itself rather than looked up by name. Had 0012 written an
-- explicit `::provider_job_status` cast anywhere, that cast WOULD have needed
-- qualifying and would have failed loudly at first call. It did not.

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
security invoker
set search_path = ''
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
                        + pg_catalog.make_interval(
                            secs => coalesce(p_lease_ms, 0)::double precision / 1000
                          ),
         attempts     = j.attempts + 1,
         started_at   = p_now
    from claimable as c
   where j.id = c.id
  returning j.*;
$$;

create or replace function public.provider_count_runnable_sync_jobs(
  p_now          timestamptz,
  p_max_attempts integer default null,
  p_user_id      uuid default null
)
returns bigint
language sql
stable
security invoker
set search_path = ''
as $$
  select pg_catalog.count(*)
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

-- Restated from 0012:410-429, unchanged. `create or replace` kept the existing
-- privileges, so these are no-ops today; they are written out so this file
-- states what the queue's privileges are meant to be instead of leaving a
-- reader to go and check. The revoke from PUBLIC is the one that matters: a
-- freshly created function is executable by PUBLIC by default, and if a later
-- migration ever does drop and recreate these, omitting it hands the whole
-- queue to every signed-in user.
revoke execute on function
  public.provider_claim_sync_jobs(integer, timestamptz, integer, integer, uuid) from public;
revoke execute on function
  public.provider_count_runnable_sync_jobs(timestamptz, integer, uuid) from public;

do $$
begin
  if exists (select 1 from pg_roles where rolname = 'service_role') then
    grant execute on function
      public.provider_claim_sync_jobs(integer, timestamptz, integer, integer, uuid)
      to service_role;
    grant execute on function
      public.provider_count_runnable_sync_jobs(timestamptz, integer, uuid)
      to service_role;
  end if;
end $$;


-- The pairing claim. Its body is reproduced below character for character from
-- 0012:497-533 — not "essentially unchanged", identical. It needed no
-- qualification at all: both tables were already written `public.`-prefixed
-- (0012:473 says so explicitly) and the body calls no function whatsoever,
-- taking its timestamp as p_now rather than reading the clock. `set search_path
-- = ''` is therefore the only difference between this definition and 0012's,
-- and that is deliberate on the riskiest path in the file: this function mints
-- the credential a connector authenticates with for the rest of its life, and a
-- transcription slip here does not fail loudly — it fails as pairing that
-- appears to succeed and produces a device that cannot sync.
--
-- Its own reasoning is not repeated here. 0012:433-475 explains why the two
-- writes must be one statement, why every check lives in the `where`, and why
-- it is SECURITY INVOKER; that comment is still the authority and nothing in
-- this migration changes anything it asserts.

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

-- Restated from 0012:535-548, unchanged, and for the same reason as the queue
-- grants above: no-ops against a `create or replace`, present so the file is
-- self-contained about who may mint a device credential.
revoke execute on function
  public.claim_connector_pairing(text, timestamptz, uuid, text, text, text, text)
  from public;

do $$
begin
  if exists (select 1 from pg_roles where rolname = 'service_role') then
    grant execute on function
      public.claim_connector_pairing(text, timestamptz, uuid, text, text, text, text)
      to service_role;
  end if;
end $$;
