-- ===========================================================================
-- 0017 — who may call the four RPC functions, stated by role rather than
-- inherited from the platform's defaults.
--
-- Run after 0015. Independent of 0016: it touches no table, no constraint and
-- no function body, only the EXECUTE privilege on four existing functions, so
-- it applies the same with or without whatever 0016 does.
--
-- WHAT WAS WRONG
-- Every earlier migration that created one of these functions followed it with
-- `revoke execute ... from public` and a grant to the one role meant to call
-- it (0008:1282-1294, 0009:436-437, 0012:415-428 and 537-548, restated in
-- 0014:247-261 and 340-352). Their comments say what that was for — "service
-- role alone" for the queue, "the grant below is the whole truth about who can
-- call it" for the strategy save.
--
-- On Supabase it was not the whole truth. The platform ships
--
--   alter default privileges in schema public
--     grant all on functions to anon, authenticated, service_role;
--
-- so every function created in `public` is born with EXECUTE granted to those
-- three roles *by name*. `revoke ... from public` removes only the grant to the
-- PUBLIC pseudo-role; it does not touch a grant made to a named role, and so
-- every one of the four functions below ended up callable by `anon` and
-- `authenticated`. Reproduced on local PostgreSQL 16 + Supabase shims after
-- 0001-0015: proacl was {postgres=X, anon=X, authenticated=X, service_role=X}
-- on all four. Whether the hosted project carries the same grants has not been
-- checked from here — supabase/checks/0017_function_privileges_check.sql is a
-- read-only query that answers that, and is worth running before and after.
--
-- WHAT IT COST, MEASURED RATHER THAN ASSUMED
-- Nothing, today, and that is the point of fixing it now. Every function is
-- SECURITY INVOKER, so it runs with the caller's own table privileges and RLS:
--
--   provider_claim_sync_jobs      anon/authenticated claimed 0 jobs, global or
--                                 aimed at another tenant. provider_sync_jobs
--                                 has a SELECT-only policy (0008 §14), so the
--                                 UPDATE inside the function matches no row.
--   provider_count_runnable_...   authenticated counted its own jobs only — the
--                                 same rows it can already SELECT. anon: 0.
--   claim_connector_pairing       refused with "permission denied for table
--                                 connector_pairings": 0012 §4 revoked the
--                                 table privileges, so even a correct code hash
--                                 claimed nothing and minted no device.
--   save_strategy_version         anon: "Strategy not found". authenticated:
--                                 bumps its own strategy (intended), "Strategy
--                                 not found" on anyone else's.
--
-- Every one of those outcomes rests on a property of a *table* — a missing
-- policy, a revoked grant — rather than on who may call the function. One
-- `own rows` UPDATE policy on provider_sync_jobs, or one re-grant on
-- connector_pairings, and the browser can take leases on the queue or mint a
-- device credential. A function privilege that holds by itself is what makes
-- those two later mistakes survivable.
--
-- WHO NEEDS WHAT, FROM THE CALL SITES
--   provider_claim_sync_jobs        service_role only. Called from
--   provider_count_runnable_...     integrations/repo/db.ts:614 and :630, on the
--                                   service-role client built at
--                                   integrations/index.ts:611.
--   claim_connector_pairing         service_role only. connector/repo.ts:118,
--                                   on serviceClient() (connector/shared.ts:68,
--                                   used at connector/index.ts:293).
--   save_strategy_version           authenticated only. The browser, through
--                                   strategyService.ts:272 on the publishable
--                                   key plus the trader's session. Nothing calls
--                                   it with the service-role key, and there it
--                                   would be wrong to: service_role bypasses
--                                   RLS, so the comment on the function — "Runs
--                                   as the caller, so RLS applies to both
--                                   writes" — would be false for that caller and
--                                   it could bump any trader's strategy. Locally
--                                   it did exactly that. Revoked here so the
--                                   function's own safety claim is true for
--                                   every role that can reach it.
-- No SQL — trigger, function or view — calls any of the four.
--
-- Idempotent. GRANT and REVOKE are no-ops when already in the target state,
-- and the closing check reads the result rather than trusting the statements.
--
-- NOTHING HERE WIDENS ACCESS. No policy, table privilege or function body is
-- touched. The only GRANTs re-state privileges the intended role already holds,
-- so that this file says what each function's privileges are instead of
-- leaving a reader to reconstruct them from four earlier migrations.
--
-- NOT DONE HERE, DELIBERATELY: THE DEFAULT PRIVILEGES THEMSELVES
-- The cause is the platform default, and this file fixes four symptoms of it.
-- The next function added to `public` will be born executable by `anon` again.
-- The structural fix is a project-level
--
--   alter default privileges for role postgres in schema public
--     revoke execute on functions from public, anon, authenticated;
--
-- which is left as a proposal, not shipped, because:
--   + every future function would start closed, and the browser-facing ones
--     would need the explicit `grant ... to authenticated` this project already
--     writes by habit;
--   - default privileges are per *creating* role. Functions created by
--     `supabase_admin`, by the dashboard, or by a tool that connects as another
--     role are unaffected, so it would read as a guarantee while not being one;
--   - code generated outside this repo (the Lovable editor writes migrations
--     too) may assume new RPCs are callable by default, and would fail as
--     "permission denied for function" at runtime rather than at deploy;
--   - it changes a platform-owned setting in a way that does not show up in
--     any table definition, which is the sort of drift a later reader cannot
--     find by grepping migrations.
-- It is worth doing, once, deliberately, with the checks script run before and
-- after. Until then, the convention is the one this file enforces: every
-- `create function` in `public` is followed by an explicit revoke from
-- `public, anon, authenticated` and a grant to the role that needs it.
-- ===========================================================================


-- ---------------------------------------------------------------------------
-- 1. PUBLIC. Unconditional: the pseudo-role exists on every Postgres.
--
-- Already revoked by the creating migrations. Restated so this file is the
-- complete statement, and because it costs nothing.
-- ---------------------------------------------------------------------------

revoke execute on function
  public.provider_claim_sync_jobs(integer, timestamptz, integer, integer, uuid) from public;
revoke execute on function
  public.provider_count_runnable_sync_jobs(timestamptz, integer, uuid) from public;
revoke execute on function
  public.claim_connector_pairing(text, timestamptz, uuid, text, text, text, text) from public;
revoke execute on function
  public.save_strategy_version(uuid, jsonb, text) from public;


-- ---------------------------------------------------------------------------
-- 2. The named Supabase roles.
--
-- Guarded on pg_roles for the reason 0008 §17 gives: these are Supabase's
-- roles, and on a plain Postgres this file should still apply rather than
-- abort. Each role is guarded on its own so a project missing one still gets
-- the rest.
--
-- Revokes before grants within each function, so an interrupted run cannot
-- leave a function open that was meant to close. It is one transaction under
-- `supabase db push` in any case.
-- ---------------------------------------------------------------------------

do $$
begin
  if exists (select 1 from pg_roles where rolname = 'anon') then
    revoke execute on function
      public.provider_claim_sync_jobs(integer, timestamptz, integer, integer, uuid) from anon;
    revoke execute on function
      public.provider_count_runnable_sync_jobs(timestamptz, integer, uuid) from anon;
    revoke execute on function
      public.claim_connector_pairing(text, timestamptz, uuid, text, text, text, text) from anon;
    -- The browser only calls this once signed in: saveVersion() reads the
    -- strategy first and throws "Strategy not found" without a session, before
    -- the RPC is ever sent (strategyService.ts:266-267).
    revoke execute on function
      public.save_strategy_version(uuid, jsonb, text) from anon;
  end if;

  if exists (select 1 from pg_roles where rolname = 'authenticated') then
    revoke execute on function
      public.provider_claim_sync_jobs(integer, timestamptz, integer, integer, uuid)
      from authenticated;
    revoke execute on function
      public.provider_count_runnable_sync_jobs(timestamptz, integer, uuid)
      from authenticated;
    revoke execute on function
      public.claim_connector_pairing(text, timestamptz, uuid, text, text, text, text)
      from authenticated;
    grant execute on function
      public.save_strategy_version(uuid, jsonb, text) to authenticated;
  end if;

  if exists (select 1 from pg_roles where rolname = 'service_role') then
    grant execute on function
      public.provider_claim_sync_jobs(integer, timestamptz, integer, integer, uuid)
      to service_role;
    grant execute on function
      public.provider_count_runnable_sync_jobs(timestamptz, integer, uuid)
      to service_role;
    grant execute on function
      public.claim_connector_pairing(text, timestamptz, uuid, text, text, text, text)
      to service_role;
    -- See the header: under service_role this function bypasses RLS and could
    -- version any trader's strategy. No caller uses it that way.
    revoke execute on function
      public.save_strategy_version(uuid, jsonb, text) from service_role;
  end if;
end $$;


-- ---------------------------------------------------------------------------
-- 3. Read the result back, and refuse to commit if it is not what §1-§2 say.
--
-- A REVOKE that names a grant the executing role did not make is not an
-- error: Postgres warns and carries on. If the hosted project's grants were
-- made by a different grantor than the role running this migration, every
-- statement above would "succeed" and change nothing. This block is what turns
-- that into a failed deploy instead of a false sense of safety.
--
-- has_function_privilege() follows role membership, so it answers what the
-- role can actually do, not merely what proacl names it as holding.
-- ---------------------------------------------------------------------------

do $$
declare
  r record;
  actual boolean;
begin
  for r in
    select e.rolname, e.fn, e.expected
      from (values
        ('anon',          'public.provider_claim_sync_jobs(integer, timestamptz, integer, integer, uuid)', false),
        ('anon',          'public.provider_count_runnable_sync_jobs(timestamptz, integer, uuid)',          false),
        ('anon',          'public.claim_connector_pairing(text, timestamptz, uuid, text, text, text, text)', false),
        ('anon',          'public.save_strategy_version(uuid, jsonb, text)',                                false),
        ('authenticated', 'public.provider_claim_sync_jobs(integer, timestamptz, integer, integer, uuid)', false),
        ('authenticated', 'public.provider_count_runnable_sync_jobs(timestamptz, integer, uuid)',          false),
        ('authenticated', 'public.claim_connector_pairing(text, timestamptz, uuid, text, text, text, text)', false),
        ('authenticated', 'public.save_strategy_version(uuid, jsonb, text)',                                true),
        ('service_role',  'public.provider_claim_sync_jobs(integer, timestamptz, integer, integer, uuid)', true),
        ('service_role',  'public.provider_count_runnable_sync_jobs(timestamptz, integer, uuid)',          true),
        ('service_role',  'public.claim_connector_pairing(text, timestamptz, uuid, text, text, text, text)', true),
        ('service_role',  'public.save_strategy_version(uuid, jsonb, text)',                                false)
      ) as e(rolname, fn, expected)
      join pg_roles as pr on pr.rolname = e.rolname
  loop
    actual := has_function_privilege(r.rolname, r.fn, 'execute');
    if actual is distinct from r.expected then
      raise exception
        '0017: % % EXECUTE on %, expected %. A grant made by another grantor survived the revoke; '
        'see supabase/checks/0017_function_privileges_check.sql.',
        r.rolname, case when actual then 'holds' else 'lacks' end, r.fn,
        case when r.expected then 'granted' else 'revoked' end;
    end if;
  end loop;
end $$;
