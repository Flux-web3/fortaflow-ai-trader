-- ===========================================================================
-- EXECUTE-privilege tests for the four RPC functions migration 0017 pins down:
--
--   provider_claim_sync_jobs(integer, timestamptz, integer, integer, uuid)
--   provider_count_runnable_sync_jobs(timestamptz, integer, uuid)
--   claim_connector_pairing(text, timestamptz, uuid, text, text, text, text)
--   save_strategy_version(uuid, jsonb, text)
--
-- WHY THIS IS A SEPARATE FILE FROM rls.sql AND rls_core.sql
-- Those two prove that a *table* refuses another tenant. This proves that a
-- *function* refuses a role that has no business calling it, which is a
-- different door: on Supabase every function in `public` is born executable by
-- `anon` and `authenticated` (platform default privileges), and `revoke ...
-- from public` does not undo a grant made to a named role. Before 0017 the
-- table-level checks were the only thing between the browser and the sync
-- queue or the device-credential mint. See 0017's header for the measurements.
--
-- WHAT IT ASSERTS
--   1. The privilege matrix, signature-qualified, for anon, authenticated and
--      service_role on all four functions, plus no EXECUTE for PUBLIC.
--   2. All four are still SECURITY INVOKER with an empty search_path — the
--      reasoning in 0017 depends on both, so a change to either should be
--      noticed here rather than in production.
--   3. Behaviour, not just the catalogue:
--        service_role claims and counts queued jobs and claims a pairing;
--        authenticated saves a new version of its OWN strategy, and cannot
--        version another tenant's;
--        anon and authenticated calling a backend-only function, and anon
--        calling save_strategy_version, fail with "permission denied for
--        function" — specifically the function, not a table underneath it,
--        because before 0017 claim_connector_pairing already failed on the
--        table and a check that accepted any 42501 would have passed on the
--        broken schema.
--
-- HOW TO RUN IT
-- Same shape and same rules as rls.sql: against local PostgreSQL with the
-- Supabase shims, or a staging project — never production. It writes seed rows
-- before rolling them back.
--
--   psql "$STAGING_DATABASE_URL" -v ON_ERROR_STOP=1 -f tests/sql/function_privileges.sql
--
-- The service_role claims are scoped with p_user_id to the two seeded test
-- users, so on a database with real jobs in it this run neither claims nor
-- row-locks anybody else's.
--
-- Everything runs in one transaction that ends in ROLLBACK. A failure is an
-- error, so ON_ERROR_STOP turns it into a non-zero exit code.
-- ===========================================================================

begin;

-- The same tenant ids rls.sql, rls_core.sql and tests/support/repo.ts use.
\set alice '11111111-1111-4111-8111-111111111111'
\set bob   '22222222-2222-4222-8222-222222222222'
\set alice_conn 'aaaaaaaa-0000-4000-8000-000000000001'
\set bob_conn   'bbbbbbbb-0000-4000-8000-000000000002'

-- ---------------------------------------------------------------------------
-- 1. THE PRIVILEGE MATRIX
--
-- Failure device as in rls.sql: a guarded select whose projection is an invalid
-- uuid cast, reached only when the check has failed. Every projection names a
-- column: a cast of a constant string alone is folded by the planner and raises
-- whether or not any row matches.
-- ---------------------------------------------------------------------------

create temporary table expected_privileges (rolname text, fn text, expected boolean);
insert into expected_privileges values
  ('anon',          'public.provider_claim_sync_jobs(integer, timestamptz, integer, integer, uuid)',  false),
  ('anon',          'public.provider_count_runnable_sync_jobs(timestamptz, integer, uuid)',           false),
  ('anon',          'public.claim_connector_pairing(text, timestamptz, uuid, text, text, text, text)', false),
  ('anon',          'public.save_strategy_version(uuid, jsonb, text)',                                 false),
  ('authenticated', 'public.provider_claim_sync_jobs(integer, timestamptz, integer, integer, uuid)',  false),
  ('authenticated', 'public.provider_count_runnable_sync_jobs(timestamptz, integer, uuid)',           false),
  ('authenticated', 'public.claim_connector_pairing(text, timestamptz, uuid, text, text, text, text)', false),
  ('authenticated', 'public.save_strategy_version(uuid, jsonb, text)',                                 true),
  ('service_role',  'public.provider_claim_sync_jobs(integer, timestamptz, integer, integer, uuid)',  true),
  ('service_role',  'public.provider_count_runnable_sync_jobs(timestamptz, integer, uuid)',           true),
  ('service_role',  'public.claim_connector_pairing(text, timestamptz, uuid, text, text, text, text)', true),
  ('service_role',  'public.save_strategy_version(uuid, jsonb, text)',                                 false),
  -- 0026 (FFR-070): server-only alert functions; trigger functions callable by nobody.
  ('anon',          'public.vie_alert_apply(uuid, uuid, integer, text, timestamptz, text, text, jsonb)', false),
  ('authenticated', 'public.vie_alert_apply(uuid, uuid, integer, text, timestamptz, text, text, jsonb)', false),
  ('service_role',  'public.vie_alert_apply(uuid, uuid, integer, text, timestamptz, text, text, jsonb)', true),
  ('anon',          'public.vie_alert_expire_due(uuid)', false),
  ('authenticated', 'public.vie_alert_expire_due(uuid)', false),
  ('service_role',  'public.vie_alert_expire_due(uuid)', true),
  ('anon',          'public.vie_alert_acquire_lease(uuid, integer)', false),
  ('authenticated', 'public.vie_alert_acquire_lease(uuid, integer)', false),
  ('service_role',  'public.vie_alert_acquire_lease(uuid, integer)', true),
  ('anon',          'public.vie_alert_renew_lease(uuid, integer)', false),
  ('authenticated', 'public.vie_alert_renew_lease(uuid, integer)', false),
  ('service_role',  'public.vie_alert_renew_lease(uuid, integer)', true),
  ('anon',          'public.vie_alert_release_lease(uuid)', false),
  ('authenticated', 'public.vie_alert_release_lease(uuid)', false),
  ('service_role',  'public.vie_alert_release_lease(uuid)', true),
  ('anon',          'public.vie_alert_claim_deliveries(integer, integer)', false),
  ('authenticated', 'public.vie_alert_claim_deliveries(integer, integer)', false),
  ('service_role',  'public.vie_alert_claim_deliveries(integer, integer)', true),
  ('anon',          'public.vie_alert_finish_delivery(uuid, integer, text, text, text, integer)', false),
  ('authenticated', 'public.vie_alert_finish_delivery(uuid, integer, text, text, text, integer)', false),
  ('service_role',  'public.vie_alert_finish_delivery(uuid, integer, text, text, text, integer)', true),
  ('anon',          'public.vie_alert_purge(integer)', false),
  ('authenticated', 'public.vie_alert_purge(integer)', false),
  ('service_role',  'public.vie_alert_purge(integer)', true),
  ('anon'          , 'public.vie_alert_rule_version()', false),
  ('authenticated' , 'public.vie_alert_rule_version()', false),
  ('service_role'  , 'public.vie_alert_rule_version()', false),
  ('anon'          , 'public.vie_alert_caps()', false),
  ('authenticated' , 'public.vie_alert_caps()', false),
  ('service_role'  , 'public.vie_alert_caps()', false),
  -- 0031: disconnect; trigger functions callable by nobody.
  ('anon', 'public.disconnect_provider_connection(uuid, uuid)', false),
  ('authenticated', 'public.disconnect_provider_connection(uuid, uuid)', false),
  ('service_role', 'public.disconnect_provider_connection(uuid, uuid)', true),
  ('anon', 'public.purge_provider_connection(uuid, uuid)', false),
  ('authenticated', 'public.purge_provider_connection(uuid, uuid)', false),
  ('service_role', 'public.purge_provider_connection(uuid, uuid)', true),
  ('anon', 'public.provider_connection_retire(uuid)', false),
  ('authenticated', 'public.provider_connection_retire(uuid)', false),
  ('service_role', 'public.provider_connection_retire(uuid)', true),
  ('anon', 'public.provider_connection_fence()', false),
  ('authenticated', 'public.provider_connection_fence()', false),
  ('service_role', 'public.provider_connection_fence()', false),
  ('anon', 'public.provider_connection_transition()', false),
  ('authenticated', 'public.provider_connection_transition()', false),
  ('service_role', 'public.provider_connection_transition()', false),
  ('anon', 'public.provider_connection_after_disconnect()', false),
  ('authenticated', 'public.provider_connection_after_disconnect()', false),
  ('service_role', 'public.provider_connection_after_disconnect()', false),
  ('anon', 'public.connector_device_revocation_is_final()', false),
  ('authenticated', 'public.connector_device_revocation_is_final()', false),
  ('service_role', 'public.connector_device_revocation_is_final()', false),
  ('anon', 'public.provider_sync_job_cancel_is_final()', false),
  ('authenticated', 'public.provider_sync_job_cancel_is_final()', false),
  ('service_role', 'public.provider_sync_job_cancel_is_final()', false);

-- Each signature must resolve. to_regprocedure returns null rather than raising,
-- so a renamed or re-typed function is reported by name instead of as a cast error.
select ('PRIV FAIL: function ' || fn || ' does not exist')::uuid
from (select distinct fn from expected_privileges) f
where to_regprocedure(fn) is null;

-- Each role must exist; has_function_privilege would raise on a missing one, but
-- with a message about the role rather than about this test.
select ('PRIV FAIL: role ' || rolname || ' does not exist')::uuid
from (select distinct rolname from expected_privileges) r
where not exists (select 1 from pg_roles p where p.rolname = r.rolname);

select ('PRIV FAIL: ' || rolname || ' ' ||
        case when expected then 'lacks' else 'holds' end ||
        ' EXECUTE on ' || fn)::uuid
from expected_privileges
where has_function_privilege(rolname, fn, 'execute') is distinct from expected;

-- PUBLIC (grantee 0 in aclexplode). A null proacl means the built-in default,
-- which grants EXECUTE to PUBLIC, so it is expanded rather than skipped.
select ('PRIV FAIL: PUBLIC holds EXECUTE on ' || p.oid::regprocedure::text)::uuid
from (select distinct to_regprocedure(fn) as oid from expected_privileges) f
join pg_proc p on p.oid = f.oid
where exists (
  select 1 from aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
  where a.grantee = 0 and a.privilege_type = 'EXECUTE'
);

-- ---------------------------------------------------------------------------
-- 2. THE PROPERTIES 0017's REASONING RESTS ON
-- ---------------------------------------------------------------------------

select ('PRIV FAIL: ' || p.oid::regprocedure::text || ' is SECURITY DEFINER')::uuid
from (select distinct to_regprocedure(fn) as oid from expected_privileges) f
join pg_proc p on p.oid = f.oid
where p.prosecdef;

select ('PRIV FAIL: ' || p.oid::regprocedure::text || ' does not pin search_path to empty')::uuid
from (select distinct to_regprocedure(fn) as oid from expected_privileges) f
join pg_proc p on p.oid = f.oid
where not coalesce('search_path=""' = any (p.proconfig), false);

-- ---------------------------------------------------------------------------
-- 3. BEHAVIOUR
--
-- Seeded as the owning role, which bypasses RLS. One queued job per tenant, an
-- open (unclaimed, unexpired) pairing for Bob, and one strategy per tenant.
-- ---------------------------------------------------------------------------

insert into auth.users (id, email)
values (:'alice', 'priv-alice@fortaflow.invalid'),
       (:'bob',   'priv-bob@fortaflow.invalid')
on conflict (id) do nothing;

insert into public.provider_connections (id, user_id, provider_id, label, status)
values (:'alice_conn', :'alice', 'binance', 'Alice Binance', 'connected'),
       (:'bob_conn',   :'bob',   'binance', 'Bob Binance',   'connected');

insert into public.provider_sync_jobs (user_id, connection_id, scope)
values (:'alice', :'alice_conn', '{executions}'),
       (:'bob',   :'bob_conn',   '{executions}');

-- 64 lower-case hex, the shape of a real sha256 pairing-code hash.
insert into public.connector_pairings (id, user_id, connection_id, code_hash, expires_at)
values ('bbbbbbbb-0000-4000-8000-0000000000c2', :'bob', :'bob_conn',
        'f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1',
        now() + interval '10 minutes');

insert into public.strategies (id, user_id, name, timeframe, version)
values ('a0000000-0000-4000-8000-000000000001', :'alice', 'Alice strategy', 'H1', 'v1.0'),
       ('b0000000-0000-4000-8000-000000000001', :'bob',   'Bob strategy',   'H1', 'v1.0');

-- Read by the plpgsql blocks below, which cannot see psql variables.
select set_config('fortaflow.alice', :'alice', true);
select set_config('fortaflow.bob', :'bob', true);

-- The refusal every unauthorised call below must produce. A helper rather than
-- six copies, so "what counts as refused" is defined once. Created as the owning
-- role in pg_temp; executable by the roles that call it.
create function pg_temp.expect_function_denied(label text, stmt text, fn_name text)
returns void language plpgsql as $f$
begin
  execute stmt;
  raise exception 'PRIV FAIL: % — call succeeded as %; expected permission denied for function %',
    label, current_user, fn_name;
exception
  when insufficient_privilege then
    if sqlerrm <> 'permission denied for function ' || fn_name then
      raise exception 'PRIV FAIL: % — refused as %, but by "%" rather than by the function privilege',
        label, current_user, sqlerrm;
    end if;
end $f$;
grant execute on function pg_temp.expect_function_denied(text, text, text)
  to anon, authenticated, service_role;

-- 3a. service_role: the Edge Functions' role. The authorised path must work.
select set_config('request.jwt.claim.sub', '', true);
select set_config('request.jwt.claims', json_build_object('role', 'service_role')::text, true);
set local role service_role;

do $$
declare
  alice uuid := current_setting('fortaflow.alice')::uuid;
  bob uuid := current_setting('fortaflow.bob')::uuid;
  n bigint;
  claimed record;
begin
  select public.provider_count_runnable_sync_jobs(now(), null, alice) into n;
  if n <> 1 then raise exception 'PRIV FAIL (service_role): counted % runnable job(s) for alice, expected 1', n; end if;

  select count(*) into n from public.provider_claim_sync_jobs(10, now(), 60000, null, alice);
  if n <> 1 then raise exception 'PRIV FAIL (service_role): claimed % job(s) for alice, expected 1', n; end if;
  select count(*) into n from public.provider_claim_sync_jobs(10, now(), 60000, null, bob);
  if n <> 1 then raise exception 'PRIV FAIL (service_role): claimed % job(s) for bob, expected 1', n; end if;

  -- Leased now, so no longer runnable.
  select public.provider_count_runnable_sync_jobs(now(), null, alice) into n;
  if n <> 0 then raise exception 'PRIV FAIL (service_role): % job(s) still runnable after the claim', n; end if;

  select * into claimed from public.claim_connector_pairing(
    'f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1', now(),
    'bbbbbbbb-0000-4000-8000-0000000000d9', repeat('e', 64), 'Priv test VPS', 'mt5', null);
  if claimed.user_id is distinct from bob then
    raise exception 'PRIV FAIL (service_role): claim_connector_pairing returned %, expected bob', claimed.user_id;
  end if;

  -- service_role must NOT be able to version a strategy: it bypasses RLS, so it
  -- could version anyone's.
  perform pg_temp.expect_function_denied('service_role save_strategy_version',
    $s$select public.save_strategy_version('a0000000-0000-4000-8000-000000000001'::uuid, '{}'::jsonb, 'x')$s$,
    'save_strategy_version');
end $$;

reset role;

-- The job and pairing really were taken by the authorised call: proves the
-- checks above observed side effects rather than return values alone.
select ('PRIV FAIL: service_role claim left ' || count(*) || ' job(s) unleased')::uuid
from public.provider_sync_jobs
where user_id in (:'alice', :'bob') and (status <> 'running' or attempts <> 1)
having count(*) <> 0;

select ('PRIV FAIL: pairing ' || id || ' was not claimed by the service_role call')::uuid
from public.connector_pairings
where id = 'bbbbbbbb-0000-4000-8000-0000000000c2'
  and claimed_device_id is distinct from 'bbbbbbbb-0000-4000-8000-0000000000d9';

-- Reset both for the unauthorised attempts below, so a call that slipped through
-- would have something to change.
update public.provider_sync_jobs set status = 'queued', locked_until = null, attempts = 0
where user_id in (:'alice', :'bob');
insert into public.connector_pairings (id, user_id, connection_id, code_hash, expires_at)
values ('bbbbbbbb-0000-4000-8000-0000000000c3', :'bob', :'bob_conn',
        'f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2',
        now() + interval '10 minutes');

-- 3b. authenticated, as Alice: the browser's role.
select set_config('request.jwt.claim.sub', :'alice', true);
select set_config('request.jwt.claims',
  json_build_object('sub', :'alice', 'role', 'authenticated')::text, true);
set local role authenticated;

select ('PRIV FAIL: the harness is not authenticated as alice; auth.uid() is ' ||
  coalesce(auth.uid()::text, 'null'))::uuid
where auth.uid() is distinct from :'alice'::uuid;

do $$
declare
  saved public.strategies;
  n bigint;
  refused boolean;
  want text;
begin
  -- Authorised: her own strategy.
  -- 0023 replaced the save with a form that names the edited-from version and a request
  -- id; the 0009 form now refuses. Either way the privilege contract is the same.
  if to_regprocedure('public.create_strategy(jsonb,text,jsonb,uuid)') is not null then
    saved := jsonb_populate_record(null::public.strategies, public.save_strategy_version(
      'a0000000-0000-4000-8000-000000000001'::uuid, '{"name":"Alice renamed"}'::jsonb, 'priv test',
      (select v.id from public.strategy_versions v
       where v.strategy_id = 'a0000000-0000-4000-8000-000000000001'
         and public.strategy_version_label(v.version) = '1.0'),
      gen_random_uuid(), null::jsonb) -> 'strategy');
    -- 0023 bumps the CANONICAL label: the legacy 'v1.0' strategy saves '1.1' (G9).
    want := '1.1';
  else
    saved := public.save_strategy_version(
      'a0000000-0000-4000-8000-000000000001'::uuid, '{"name":"Alice renamed"}'::jsonb, 'priv test');
    -- Before 0023 the 0009 save bumped the raw label, so 'v1.0' saved 'v1.1'. That is the
    -- defect 0023 fixes; at 0017-0022 it is still the behaviour, asserted as such.
    want := 'v1.1';
  end if;
  if saved.version <> want or saved.name <> 'Alice renamed' then
    raise exception 'PRIV FAIL (alice): own save returned version % name % (wanted %)', saved.version, saved.name, want;
  end if;
  select count(*) into n from public.strategy_versions
  where strategy_id = 'a0000000-0000-4000-8000-000000000001' and version = want;
  if n <> 1 then raise exception 'PRIV FAIL (alice): own save wrote % version row(s), expected 1', n; end if;

  -- Not hers: allowed to call, but RLS makes Bob's strategy invisible.
  begin
    perform public.save_strategy_version(
      'b0000000-0000-4000-8000-000000000001'::uuid, '{"name":"hijacked"}'::jsonb, 'planted');
    refused := false;
  exception when others then refused := true;
  end;
  if not refused then raise exception 'PRIV FAIL (alice): save_strategy_version versioned bob''s strategy'; end if;

  -- Backend-only: refused by the function privilege itself.
  perform pg_temp.expect_function_denied('authenticated provider_claim_sync_jobs',
    'select * from public.provider_claim_sync_jobs(10, now(), 60000, null, null)',
    'provider_claim_sync_jobs');
  perform pg_temp.expect_function_denied('authenticated provider_count_runnable_sync_jobs',
    'select public.provider_count_runnable_sync_jobs(now(), null, null)',
    'provider_count_runnable_sync_jobs');
  perform pg_temp.expect_function_denied('authenticated claim_connector_pairing',
    $s$select * from public.claim_connector_pairing(
         'f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2', now(),
         gen_random_uuid(), repeat('e', 64), 'evil', 'mt5', null)$s$,
    'claim_connector_pairing');
end $$;

reset role;

-- 3c. anon: the publishable key with no session. Nothing at all.
select set_config('request.jwt.claim.sub', '', true);
select set_config('request.jwt.claims', json_build_object('role', 'anon')::text, true);
set local role anon;

do $$
begin
  perform pg_temp.expect_function_denied('anon provider_claim_sync_jobs',
    'select * from public.provider_claim_sync_jobs(10, now(), 60000, null, null)',
    'provider_claim_sync_jobs');
  perform pg_temp.expect_function_denied('anon provider_count_runnable_sync_jobs',
    'select public.provider_count_runnable_sync_jobs(now(), null, null)',
    'provider_count_runnable_sync_jobs');
  perform pg_temp.expect_function_denied('anon claim_connector_pairing',
    $s$select * from public.claim_connector_pairing(
         'f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2f2', now(),
         gen_random_uuid(), repeat('e', 64), 'evil', 'mt5', null)$s$,
    'claim_connector_pairing');
  perform pg_temp.expect_function_denied('anon save_strategy_version',
    $s$select public.save_strategy_version('b0000000-0000-4000-8000-000000000001'::uuid, '{}'::jsonb, 'x')$s$,
    'save_strategy_version');
end $$;

reset role;

-- Nothing the refused calls aimed at changed.
select ('PRIV FAIL: an unauthorised call leased ' || count(*) || ' job(s)')::uuid
from public.provider_sync_jobs
where user_id in (:'alice', :'bob') and (status <> 'queued' or attempts <> 0)
having count(*) <> 0;

select ('PRIV FAIL: an unauthorised call claimed the open pairing ' || id)::uuid
from public.connector_pairings
where id = 'bbbbbbbb-0000-4000-8000-0000000000c3' and claimed_at is not null;

select ('PRIV FAIL: bob''s strategy changed to ' || name || ' ' || version)::uuid
from public.strategies
where id = 'b0000000-0000-4000-8000-000000000001' and (name <> 'Bob strategy' or version <> 'v1.0');

\echo 'Function privilege tests passed: the role x function matrix for all four RPCs,'
\echo 'SECURITY INVOKER and empty search_path on each, the authorised paths for'
\echo 'service_role and authenticated, and a function-level refusal for every'
\echo 'unauthorised caller. Nothing was left behind; the transaction rolls back.'

rollback;
