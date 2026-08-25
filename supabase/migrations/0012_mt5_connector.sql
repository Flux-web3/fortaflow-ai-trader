-- ===========================================================================
-- 0012 — the MT5 connector: device pairing, device identity, and the MetaTrader
--        fields that stop living in `raw`.
--
-- MetaTrader sync used to run through a hosted third party that charged per
-- connected account. It now runs through a connector the trader installs on
-- their own Windows machine, which reads their own already-authenticated MT5
-- terminal and pushes to us. Nothing in this file knows that: what changes at
-- the database layer is only that a *push* needs an identity, because the
-- caller is no longer a signed-in browser holding a JWT.
--
-- Four sections, in dependency order:
--   1. connector_pairings   — the one-time code that turns a click into a device
--   2. connector_devices    — the long-lived identity, and the liveness the UI reads
--   3. MetaTrader columns   — four groups promoted out of `raw`
--   4. the queue functions  — an optional p_user_id, so a tick can be scoped
--
-- WHAT THIS FILE DELIBERATELY DOES NOT ADD
-- No `trading_accounts`, `trading_positions`, `trading_orders`, `trading_deals`
-- or `trading_account_snapshots`. Those six entities already exist as
-- provider_accounts / provider_positions / provider_orders / provider_executions,
-- with the idempotency keys the connector needs already indexed, and 0008:340-346
-- records why a separate snapshot table was rejected. Creating a parallel set
-- would fork the read model: analytics would have to know which of two shapes a
-- trade came from, which is exactly the coupling the provider_* layer exists to
-- prevent. `provider_id` is plain text (0008:252-255), so a connector-backed
-- provider needs no migration to be storable at all.
-- ===========================================================================


-- ---------------------------------------------------------------------------
-- 1. connector_pairings — a short-lived, one-time code.
--
-- The trader clicks "Connect MT5" in a browser that is already authenticated,
-- and later a program on their desktop has to prove it is acting for that same
-- person. The code is the only thing that crosses that gap, so it is the whole
-- security boundary of the pairing step.
--
-- WHY THE CODE IS HASHED AND NOT STORED
-- Same reason a password is. This row is readable by anything holding the
-- service-role key and appears in any backup; a plaintext code in either place
-- is a credential that pairs a device to someone else's account. SHA-256 rather
-- than bcrypt is deliberate and is NOT the usual mistake: the code is 256 bits
-- of `crypto.getRandomValues`, so there is no dictionary to slow an attacker
-- down and no human-chosen string to protect. Key stretching buys nothing
-- against a uniform 2^256 space, and the cost would be paid on every pairing.
--
-- WHY ONE-TIME USE IS A COLUMN AND NOT A CONVENTION
-- `claimed_at` plus a conditional update is what makes the claim atomic. Two
-- connectors racing on the same code — a trader who pasted it twice, or a leaked
-- code being used by someone else — must not both succeed, and "check then
-- write" in the Edge Function would let them, because the check and the write
-- are two round trips. The condition belongs in the UPDATE.
--
-- There is no `code` column, only `code_hash`. Nothing here can print the code.
-- ---------------------------------------------------------------------------

create table if not exists public.connector_pairings (
  id                uuid primary key default gen_random_uuid(),
  user_id           uuid not null references auth.users (id) on delete cascade,
  -- The connection the resulting device syncs into. A pairing is always for one
  -- specific connection, so a device can never be re-pointed at another one.
  connection_id     uuid not null
                    references public.provider_connections (id) on delete cascade,
  code_hash         text not null unique,
  -- Short. A pairing code is typed or pasted within a minute of being shown, and
  -- a code that stays valid for a day is a code that stays valid in a chat log.
  expires_at        timestamptz not null,
  -- Null until claimed. Set in the same statement that claims it.
  claimed_at        timestamptz,
  claimed_device_id uuid,
  created_at        timestamptz not null default now(),
  updated_at        timestamptz not null default now()
);

-- Expiry sweeps and the "is there a pairing in flight for this connection"
-- read the UI needs while the panel is open.
create index if not exists connector_pairings_user_idx
  on public.connector_pairings (user_id, created_at desc);
create index if not exists connector_pairings_connection_idx
  on public.connector_pairings (connection_id);
create index if not exists connector_pairings_expiry_idx
  on public.connector_pairings (expires_at)
  where claimed_at is null;


-- ---------------------------------------------------------------------------
-- 2. connector_devices — one row per installed connector.
--
-- WHY PER-DEVICE TOKENS AND NOT ONE DEPLOYMENT SECRET
-- `.env.example:59-63` already states the invariant for the ingest direction:
-- there must never be a single shared key, because a shared key would make every
-- trader's data reachable through one secret. A connector token is the same
-- shape of credential and gets the same answer. It also gives revocation a
-- meaning — a trader who reinstalls Windows can kill one device without
-- disconnecting the account.
--
-- WHY TENANCY LIVES HERE AND NOWHERE ELSE
-- `user_id` and `connection_id` on this row are the *only* source of tenancy for
-- an ingest. The Edge Function must never take a user id from a request body,
-- not even to validate it: a body field that is checked is a body field that a
-- later refactor can start trusting. Look the device up by token hash, and write
-- under whatever that row says.
--
-- THE LIVENESS COLUMNS EXIST BECAUSE `isConfigured` CANNOT ANSWER THIS
-- `isConfigured` is computed from the deployment's environment, so it can only
-- say "this deployment can offer MT5" — never "this trader's connector is
-- running". Those are different questions and the connection card has to answer
-- the second one. The three states it shows are derived, not stored:
--
--   Connected            last_seen_at is recent AND terminal_online
--   MT Terminal Offline  last_seen_at is recent AND NOT terminal_online
--   Offline              last_seen_at is stale or null
--
-- Derived rather than stored because a stored status would have to be written by
-- something when a machine goes to sleep, and a sleeping machine writes nothing.
-- The absence of a heartbeat is the signal, and only a read can notice absence.
-- This is also why none of it touches provider_connection_status: that enum is
-- about the connection, is closed, and "the trader shut their laptop" is not a
-- state of a connection.
-- ---------------------------------------------------------------------------

create table if not exists public.connector_devices (
  id                uuid primary key default gen_random_uuid(),
  user_id           uuid not null references auth.users (id) on delete cascade,
  connection_id     uuid not null
                    references public.provider_connections (id) on delete cascade,
  -- What the trader sees in the revoke list: 'DESKTOP-4F2A1C', 'Contabo VPS'.
  label             text not null default '',
  -- 'mt5' today. 'mt4' when the MQL4 EA lands, which feeds the same wire format
  -- through the same tables — hence text and not an enum, so adding a platform
  -- is a connector release rather than a migration.
  platform          text not null default 'mt5',
  connector_version text,
  token_hash        text not null unique,
  -- Set instead of deleting the row, so a revoked token can never be re-issued
  -- by a collision and so the trader keeps a record of what was connected.
  revoked_at        timestamptz,
  -- ---- liveness, overwritten by every heartbeat ----
  last_seen_at      timestamptz,
  -- NULL means "no heartbeat has said either way", which is not the same as
  -- false. False means the connector is running and MT5 is not, and that is the
  -- state that gets its own message in the UI.
  terminal_online   boolean,
  terminal_build    text,
  terminal_name     text,
  terminal_company  text,
  -- What the terminal says it is logged into, recorded so a mismatch against the
  -- account this connection was paired for is visible after the fact and not
  -- only at the moment the connector refuses to sync.
  mt_login          text,
  mt_server         text,
  created_at        timestamptz not null default now(),
  updated_at        timestamptz not null default now()
);

create index if not exists connector_devices_user_idx
  on public.connector_devices (user_id, created_at desc);
create index if not exists connector_devices_connection_idx
  on public.connector_devices (connection_id);
-- The liveness read for the connections list: live devices for a connection,
-- most recently seen first. Partial, because a revoked device is never live.
create index if not exists connector_devices_live_idx
  on public.connector_devices (connection_id, last_seen_at desc)
  where revoked_at is null;

-- Now that connector_devices exists, close the loop on the pairing that claimed
-- it. Deliberately `on delete set null`: revoking a device must not erase the
-- record that a pairing was used, or an audit of "was this code ever claimed"
-- would answer no.
do $$
begin
  if not exists (
    select 1 from pg_constraint where conname = 'connector_pairings_device_fkey'
  ) then
    alter table public.connector_pairings
      add constraint connector_pairings_device_fkey
      foreign key (claimed_device_id)
      references public.connector_devices (id) on delete set null;
  end if;
end $$;


-- ---------------------------------------------------------------------------
-- 3. The MetaTrader fields that stop living in `raw`.
--
-- Every one of these is already synced — the connector sends it and it lands in
-- the `raw` jsonb. Promoting them to columns is about what can be *queried*: a
-- stop-loss inside jsonb cannot be indexed usefully, cannot be summed, and
-- cannot be constrained, so "how often did I move my stop" is a question the
-- journal can only answer by parsing json in the client.
--
-- ALL NULLABLE, NONE WITH A DEFAULT, AND THAT IS THE POINT
-- A NOT NULL column with no default couples the two deploys in both directions:
-- old code inserting without the column fails, and new code reading it before
-- the migration fails. Nullable-and-defaultless means either order works, so
-- this migration and the connector release do not have to land together.
--
-- It also keeps `null` meaning "not read" rather than "zero", which for a
-- stop-loss is the difference between "no stop set" and "a stop at zero" — and
-- the second one, shown to a trader, is a claim that their downside is
-- unprotected in the opposite direction.
-- ---------------------------------------------------------------------------

-- Positions: the protective orders attached to an open MT5 position, and the two
-- costs MetaTrader accrues against it while it is open.
alter table public.provider_positions
  add column if not exists stop_loss   numeric(38, 18),
  add column if not exists take_profit numeric(38, 18),
  -- Overnight financing, accrued daily against an open position. Signed: a
  -- carry trade earns it. Distinct from `margin`, which is committed collateral.
  add column if not exists swap        numeric(38, 18),
  add column if not exists commission  numeric(38, 18);

-- Orders: SL/TP as *attached* levels, which are not the same thing as
-- `stop_price`. `stop_price` is what triggers a pending order into existence; an
-- MT5 order additionally carries the stop and target that the resulting position
-- will inherit. Collapsing them would make a pending stop-entry order with a
-- protective stop indistinguishable from one without.
alter table public.provider_orders
  add column if not exists stop_loss   numeric(38, 18),
  add column if not exists take_profit numeric(38, 18);

-- Executions: MetaTrader's two identity fields on a deal. `magic` is how an EA
-- stamps its own trades, which is the only reliable way to tell an automated
-- fill from a manual one — a distinction the journal cares about and cannot
-- reconstruct from anything else. `comment` is broker-set text and is where a
-- stop-out, a margin call and a partial close announce themselves.
--
-- `magic` is text, not an integer, for the same reason `external_id` is: it is an
-- identifier we group by and never do arithmetic on. MetaTrader declares it
-- `ulong`, whose top half does not fit in a signed bigint, so an EA using a
-- hash-derived magic would overflow the column — and it would overflow on
-- insert, silently rejecting that trader's fills rather than degrading.
alter table public.provider_executions
  add column if not exists magic   text,
  add column if not exists comment text;

-- Accounts: margin level, the percentage MetaTrader itself uses to decide a
-- margin call. Not derivable here — equity/margin_used is undefined at zero
-- margin and brokers apply their own rounding — so it is read, not computed.
alter table public.provider_accounts
  add column if not exists margin_level numeric(18, 4);


-- ---------------------------------------------------------------------------
-- 4. RLS on the two new tables: enabled, with no policy at all.
--
-- This is the provider_credentials pattern (0008:1271-1274) and it is
-- deliberate, not an omission. Both tables hold a `token_hash` or `code_hash`,
-- and RLS is row-level: any policy that let a browser read its own device row
-- would hand it the hash too, because there is no column-level filter to add.
--
-- Nothing is lost by that. The UI never queries these tables directly — `src/`
-- contains no reference to any provider_* table either, and reads everything
-- through the Edge Function under service_role, which bypasses RLS. Liveness
-- reaches the connection card as part of the connections payload, which is the
-- same path the balances already take.
--
-- Revoking the table privileges as well as omitting the policy is the second
-- door: a future migration that adds a policy by accident still cannot expose a
-- hash, because there is no privilege underneath the policy for it to unlock.
-- ---------------------------------------------------------------------------

alter table public.connector_pairings enable row level security;
alter table public.connector_devices  enable row level security;

-- Guarded on pg_roles because anon and authenticated are Supabase's roles: on a
-- plain Postgres this file should still apply rather than abort at the end.
do $$
begin
  if exists (select 1 from pg_roles where rolname = 'anon') then
    revoke all on public.connector_pairings from anon;
    revoke all on public.connector_devices  from anon;
  end if;

  if exists (select 1 from pg_roles where rolname = 'authenticated') then
    revoke all on public.connector_pairings from authenticated;
    revoke all on public.connector_devices  from authenticated;
  end if;
end $$;

-- public.touch_updated_at() comes from 0001 and is reused rather than
-- redefined, so `updated_at` means the same thing on every table in the schema.
drop trigger if exists connector_pairings_touch on public.connector_pairings;
create trigger connector_pairings_touch before update on public.connector_pairings
  for each row execute function public.touch_updated_at();

drop trigger if exists connector_devices_touch on public.connector_devices;
create trigger connector_devices_touch before update on public.connector_devices
  for each row execute function public.touch_updated_at();


-- ---------------------------------------------------------------------------
-- 5. The queue functions gain an optional p_user_id.
--
-- WHAT THIS FIXES
-- `run-jobs` is the worker tick. 0008:1281-1295 grants EXECUTE on both these
-- functions to service_role alone — `authenticated` never gets it — so the tick
-- necessarily reaches them through a service-role client, and a SECURITY INVOKER
-- function invoked as service_role runs as service_role and bypasses RLS. The
-- claim therefore spans every user's jobs. That is the correct worker model, and
-- the grant block is written on exactly that assumption.
--
-- The problem is the other end. The Edge Function demands a *user* JWT before it
-- will act, so the one caller the grants were locked down for is the only caller
-- that gets 401, while any signed-in user can trigger the privileged
-- cross-tenant claim. The database says "workers only", the function says "users
-- only", and the service-role client in the middle quietly reconciles them by
-- handing users worker privileges.
--
-- `p_user_id` is what lets the two agree: a browser-triggered tick passes its own
-- id and claims only its own jobs, while a scheduled worker authenticating with a
-- shared secret passes null and claims globally. The privilege stops depending on
-- who happened to open a tab.
--
-- WHY DROP-AND-RECREATE AND NOT CREATE OR REPLACE
-- `create or replace function` cannot change an argument list. It is not a
-- warning-level restriction; the statement is rejected.
--
-- WHY THIS DOES NOT BREAK THE DEPLOYED CALLERS
-- Both new arguments are defaulted, and PostgREST resolves an RPC by the *names*
-- of the arguments supplied. A caller that still sends only
-- (p_max, p_now, p_lease_ms, p_max_attempts) resolves to this function
-- unchanged, so this migration can land before, after, or with the function
-- release. Adding a *non*-defaulted argument would have coupled them, and
-- dropping one would return PGRST202 to every deployed caller.
--
-- Dropping a function drops its grants with it, so §17's grants are re-issued
-- below. Without that the queue would silently stop: service_role would lose
-- EXECUTE and every claim would come back as insufficient_privilege.
--
-- NOT DONE HERE: `set search_path = ''` on both functions. It is a real
-- hardening and this is the natural moment for it, but it cannot be verified
-- from this machine (no psql, no Docker, no database password), and the blast
-- radius of getting it wrong is that no trader's sync advances at all. Both
-- functions are SECURITY INVOKER and reachable only by service_role, so the
-- hijack it prevents requires already holding the service-role key. Left as a
-- separate, testable change rather than bundled into a feature migration.
-- ---------------------------------------------------------------------------

drop function if exists public.provider_claim_sync_jobs(
  integer, timestamptz, integer, integer
);
drop function if exists public.provider_count_runnable_sync_jobs(
  timestamptz, integer
);

create function public.provider_claim_sync_jobs(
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

create function public.provider_count_runnable_sync_jobs(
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

-- Re-issue 0008 §17's privileges against the new signatures. The revoke from
-- PUBLIC first is what makes the queue the Edge Function's and nobody else's:
-- a freshly created function is executable by PUBLIC by default, so omitting
-- this would hand the whole queue to every signed-in user.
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


-- ---------------------------------------------------------------------------
-- 6. Claiming a pairing, as one statement.
--
-- WHY THIS EXISTS AND IS NOT TWO CALLS FROM THE EDGE FUNCTION
-- Claiming a pairing means two writes: mark the pairing used, and create the
-- device it was used by. §2 adds a foreign key from
-- `connector_pairings.claimed_device_id` to `connector_devices.id`, and it is not
-- deferrable, so the two writes cannot be done in either order from PostgREST:
--
--   claim then insert -> the claim references a device row that does not exist
--                        yet, the constraint rejects it, and pairing fails every
--                        single time. Not a race -- always.
--   insert then claim -> the constraint is satisfied, but a connector that then
--                        loses the claim race has already been given a row in
--                        `connector_devices` carrying a live token hash. A device
--                        that can authenticate, for a code it did not win.
--
-- Neither is acceptable, and no ordering of two separate HTTP calls fixes it,
-- because each PostgREST call is its own transaction -- so `deferrable initially
-- deferred` would not help either. Deferral moves the check to COMMIT, and the
-- two writes commit separately.
--
-- One statement solves it because a non-deferred foreign key is enforced by an
-- AFTER ROW trigger that fires at *end of statement*: both data-modifying CTEs
-- below have run by then, so the referenced device exists when the check happens.
--
-- IT ALSO REMOVES A WAY TO BURN A CODE
-- With two calls, an error on the second one leaves the pairing consumed and no
-- device created -- the trader's code is spent and they got nothing for it. Here
-- either both rows are written or neither is.
--
-- EVERY CHECK IS IN THE `where`, DELIBERATELY
-- Wrong hash, expired and already-claimed are all absences of a matching row
-- rather than distinguishable outcomes, so the caller cannot learn which one it
-- hit. That is the same reasoning as `pair.ts`'s single `badCode()` message:
-- telling a guesser that a code was real but used turns a search of the keyspace
-- into a search for a live one.
--
-- NOT `security definer`. It runs as its caller, which is `service_role` and has
-- the table privileges already; §4 revoked those from `anon` and `authenticated`.
-- A definer function here would be a privilege-escalation surface bought for
-- nothing. Object names are schema-qualified throughout, which is the mitigation
-- that actually matters for search_path.
-- ---------------------------------------------------------------------------

drop function if exists public.claim_connector_pairing(
  text, timestamptz, uuid, text, text, text, text
);

create function public.claim_connector_pairing(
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

-- Same fencing as the queue functions above, and for the same reason: a freshly
-- created function is executable by PUBLIC, and this one mints a credential.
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
