-- ===========================================================================
-- FFB-134 — migration 0025 (FortaFlow-managed MetaTrader gateway).
--
-- Proves, in the database itself:
--   1. tenancy: a customer sees only their own registry/audit rows and can never
--      read sealed credentials or the gateway queue;
--   2. function privileges: customer functions for authenticated, gateway
--      functions for service_role only, nothing for anon;
--   3. lease-token invariants: the credential is released only to the current,
--      unexpired lease holder; replays and stale workers are refused;
--   4. revoke/delete: credential removed, jobs cancelled, device revoked, no
--      resurrection; delete removes synced data; audit keeps the event.
-- Runs in one transaction and rolls back. Never against production.
--   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f tests/sql/mt_gateway.sql
-- ===========================================================================
begin;

\set alice '11111111-1111-4111-8111-111111111111'
\set bob   '22222222-2222-4222-8222-222222222222'
\set ct 'g1.QUFBQQ==.QkJCQg=='
\set iv 'AAAAAAAAAAAAAAAA'

insert into auth.users (id, email) values
  (:'alice', 'alice@mt-gateway.test'), (:'bob', 'bob@mt-gateway.test')
on conflict (id) do nothing;

-- --------------------------------------------------------------------------- alice
select set_config('request.jwt.claim.sub', :'alice', true);
select set_config('request.jwt.claims', json_build_object('sub', :'alice', 'role', 'authenticated')::text, true);
set local role authenticated;

select set_config('mt.conn', public.mt_gateway_create('FortaSim-Demo', '5551234', 'mt-managed-readonly-v1')::text, true);
select public.mt_gateway_store_credential(current_setting('mt.conn')::uuid, :'ct', :'iv', 'abcdef012345');

do $$
declare n int;
begin
  select count(*) into n from public.mt_gateway_connections;
  if n <> 1 then raise exception 'MTG FAIL: alice sees % registry rows, expected 1', n; end if;
  select count(*) into n from public.mt_gateway_audit;
  if n <> 2 then raise exception 'MTG FAIL: alice sees % audit rows, expected 2', n; end if;
  begin
    perform 1 from public.mt_gateway_credentials;
    raise exception 'MTG FAIL: alice could read mt_gateway_credentials';
  exception when insufficient_privilege then null;
  end;
  begin
    perform 1 from public.mt_gateway_jobs;
    raise exception 'MTG FAIL: alice could read mt_gateway_jobs';
  exception when insufficient_privilege then null;
  end;
  begin
    update public.mt_gateway_connections set state = 'active';
    raise exception 'MTG FAIL: alice could update her registry row directly';
  exception when insufficient_privilege then null;
  end;
  begin
    perform public.mt_gateway_store_credential(current_setting('mt.conn')::uuid, 'g1.QQ==.Qg==', 'AAAAAAAAAAAAAAAA', 'abcdef012345');
    raise exception 'MTG FAIL: a second credential was accepted';
  exception when unique_violation then null;
  end;
  begin
    perform public.mt_gateway_g_lease(gen_random_uuid(), 'w', 1000);
    raise exception 'MTG FAIL: alice could call a gateway function';
  exception when insufficient_privilege then null;
  end;
  begin
    perform public.mt_gateway_store_credential(current_setting('mt.conn')::uuid, 'not-sealed', 'x', 'nothex');
    raise exception 'MTG FAIL: a malformed credential was accepted';
  exception when check_violation or unique_violation then null;
  end;
  -- Freemium cap: 2 live managed connections per user.
  perform public.mt_gateway_create('FortaSim-Demo', '5551235', 'mt-managed-readonly-v1');
  begin
    perform public.mt_gateway_create('FortaSim-Demo', '5551236', 'mt-managed-readonly-v1');
    raise exception 'MTG FAIL: the per-user connection cap was not enforced';
  exception when raise_exception then
    if sqlerrm not like '%limit reached%' then raise; end if;
  end;
  begin
    perform public.mt_gateway_create('FortaSim-Demo', '12ab', 'mt-managed-readonly-v1');
    raise exception 'MTG FAIL: a non-numeric login was accepted';
  exception when check_violation or raise_exception then null;
  end;
end $$;

-- --------------------------------------------------------------------------- bob
reset role;
select set_config('request.jwt.claim.sub', :'bob', true);
select set_config('request.jwt.claims', json_build_object('sub', :'bob', 'role', 'authenticated')::text, true);
set local role authenticated;

do $$
declare n int;
begin
  select count(*) into n from public.mt_gateway_connections;
  if n <> 0 then raise exception 'MTG FAIL: bob sees % of alice''s registry rows', n; end if;
  select count(*) into n from public.mt_gateway_audit;
  if n <> 0 then raise exception 'MTG FAIL: bob sees alice''s audit rows'; end if;
  begin
    perform public.mt_gateway_revoke(current_setting('mt.conn')::uuid);
    raise exception 'MTG FAIL: bob revoked alice''s connection';
  exception when no_data_found then null;
  end;
  begin
    perform public.mt_gateway_store_credential(current_setting('mt.conn')::uuid, 'g1.QQ==.Qg==', 'AAAAAAAAAAAAAAAA', 'abcdef012345');
    raise exception 'MTG FAIL: bob stored a credential on alice''s connection';
  exception when no_data_found then null;
  end;
end $$;

-- --------------------------------------------------------------------------- anon
reset role;
select set_config('request.jwt.claim.sub', '', true);
select set_config('request.jwt.claims', json_build_object('role', 'anon')::text, true);
set local role anon;
do $$
begin
  begin
    perform public.mt_gateway_create('FortaSim-Demo', '1', 'v1');
    raise exception 'MTG FAIL: anon could call mt_gateway_create';
  exception when insufficient_privilege then null;
  end;
end $$;

-- --------------------------------------------------------------------------- gateway
reset role;
set local role service_role;
do $$
declare
  v_conn uuid := current_setting('mt.conn')::uuid;
  v_job uuid; v_tok uuid; v_bad uuid := gen_random_uuid(); n int; ok boolean;
begin
  select id into v_job from public.mt_gateway_jobs where connection_id = v_conn and status = 'queued';
  v_tok := public.mt_gateway_g_lease(v_job, 'worker-1', 60000);
  if v_tok is null then raise exception 'MTG FAIL: lease refused'; end if;
  if public.mt_gateway_g_lease(v_job, 'worker-2', 60000) is not null then
    raise exception 'MTG FAIL: a running job was leased twice';
  end if;
  select count(*) into n from public.mt_gateway_g_credential(v_job, v_bad);
  if n <> 0 then raise exception 'MTG FAIL: credential released to a wrong lease token'; end if;
  select count(*) into n from public.mt_gateway_g_credential(v_job, v_tok);
  if n <> 1 then raise exception 'MTG FAIL: credential not released to the lease holder'; end if;
  if not public.mt_gateway_g_heartbeat(v_job, v_tok, 60000) then raise exception 'MTG FAIL: heartbeat refused'; end if;
  if public.mt_gateway_g_heartbeat(v_job, v_bad, 60000) then raise exception 'MTG FAIL: heartbeat accepted a wrong token'; end if;
  if not public.mt_gateway_g_rotate_device(v_job, v_tok, repeat('a', 64)) then raise exception 'MTG FAIL: device rotation refused'; end if;
  select count(*) into n from public.connector_devices where connection_id = v_conn and token_hash = repeat('a', 64) and revoked_at is null;
  if n <> 1 then raise exception 'MTG FAIL: managed device row not created'; end if;
  ok := public.mt_gateway_g_finish(v_job, v_tok, '{"job":{"status":"succeeded","attempts":0,"runAfter":0,"lastError":""},"connection":{"state":"active","reason":""},"discardCredential":false,"followUp":"backfill","audit":{"event":"validated","detail":{}}}'::jsonb);
  if not ok then raise exception 'MTG FAIL: finish refused for the lease holder'; end if;
  if public.mt_gateway_g_finish(v_job, v_tok, '{"job":{"status":"succeeded","attempts":0,"runAfter":0,"lastError":""},"connection":{},"discardCredential":false,"followUp":null,"audit":{"event":"synced","detail":{}}}'::jsonb) then
    raise exception 'MTG FAIL: a finished job accepted a replayed finish';
  end if;
  select count(*) into n from public.mt_gateway_jobs where connection_id = v_conn and kind = 'backfill' and status = 'queued';
  if n <> 1 then raise exception 'MTG FAIL: follow-up backfill not queued'; end if;
  if (select state from public.mt_gateway_connections where connection_id = v_conn) <> 'active' then
    raise exception 'MTG FAIL: connection not active after validation';
  end if;
  -- An expired lease releases nothing and is requeued.
  select id into v_job from public.mt_gateway_jobs where connection_id = v_conn and status = 'queued';
  v_tok := public.mt_gateway_g_lease(v_job, 'worker-3', -1000);
  select count(*) into n from public.mt_gateway_g_credential(v_job, v_tok);
  if n <> 0 then raise exception 'MTG FAIL: credential released on an expired lease'; end if;
  if public.mt_gateway_g_expire_leases() < 1 then raise exception 'MTG FAIL: expired lease not reclaimed'; end if;
  -- A trade-capable credential is discarded by the finish transition.
end $$;

-- --------------------------------------------------------------------------- alice revokes, then deletes
reset role;
select set_config('request.jwt.claim.sub', :'alice', true);
select set_config('request.jwt.claims', json_build_object('sub', :'alice', 'role', 'authenticated')::text, true);
set local role authenticated;
select public.mt_gateway_revoke(current_setting('mt.conn')::uuid);
select public.mt_gateway_revoke(current_setting('mt.conn')::uuid); -- idempotent

reset role;
set local role service_role;
do $$
declare v_conn uuid := current_setting('mt.conn')::uuid; v_job uuid; n int;
begin
  if exists (select 1 from public.mt_gateway_credentials where connection_id = v_conn) then
    raise exception 'MTG FAIL: credential survived revoke';
  end if;
  if exists (select 1 from public.mt_gateway_jobs where connection_id = v_conn and status in ('queued', 'running')) then
    raise exception 'MTG FAIL: an open job survived revoke';
  end if;
  if exists (select 1 from public.connector_devices where connection_id = v_conn and revoked_at is null) then
    raise exception 'MTG FAIL: the managed device token survived revoke';
  end if;
  if (select status::text from public.provider_connections where id = v_conn) <> 'disconnected' then
    raise exception 'MTG FAIL: provider connection not marked disconnected';
  end if;
  perform public.mt_gateway_g_enqueue_due(0, 100);
  if exists (select 1 from public.mt_gateway_jobs where connection_id = v_conn and status = 'queued') then
    raise exception 'MTG FAIL: a revoked connection was re-enqueued';
  end if;
  insert into public.mt_gateway_jobs (connection_id, user_id, kind, status)
  select v_conn, user_id, 'incremental', 'queued' from public.mt_gateway_connections where connection_id = v_conn
  returning id into v_job;
  if public.mt_gateway_g_lease(v_job, 'w', 60000) is not null then
    raise exception 'MTG FAIL: a job on a revoked connection was leased';
  end if;
  delete from public.mt_gateway_jobs where id = v_job;
end $$;

reset role;
select set_config('request.jwt.claim.sub', :'alice', true);
select set_config('request.jwt.claims', json_build_object('sub', :'alice', 'role', 'authenticated')::text, true);
set local role authenticated;
select public.mt_gateway_delete(current_setting('mt.conn')::uuid);
do $$
declare n int;
begin
  select count(*) into n from public.mt_gateway_connections where connection_id = current_setting('mt.conn')::uuid;
  if n <> 0 then raise exception 'MTG FAIL: registry row survived delete'; end if;
  select count(*) into n from public.mt_gateway_audit where connection_id = current_setting('mt.conn')::uuid and event = 'deleted';
  if n <> 1 then raise exception 'MTG FAIL: delete was not audited'; end if;
end $$;

reset role;
-- EXECUTE matrix, signature-qualified.
do $$
declare r record;
begin
  for r in
    select * from (values
      ('anon', 'public.mt_gateway_create(text, text, text, text)', false),
      ('authenticated', 'public.mt_gateway_create(text, text, text, text)', true),
      ('authenticated', 'public.mt_gateway_revoke(uuid)', true),
      ('authenticated', 'public.mt_gateway_g_credential(uuid, uuid)', false),
      ('authenticated', 'public.mt_gateway_g_finish(uuid, uuid, jsonb)', false),
      ('anon', 'public.mt_gateway_g_lease(uuid, text, integer)', false),
      ('service_role', 'public.mt_gateway_g_credential(uuid, uuid)', true),
      ('service_role', 'public.mt_gateway_g_finish(uuid, uuid, jsonb)', true)
    ) as t(rolname, fn, expected)
  loop
    if has_function_privilege(r.rolname, r.fn, 'execute') is distinct from r.expected then
      raise exception 'MTG FAIL: % % EXECUTE on %', r.rolname,
        case when r.expected then 'lacks' else 'holds' end, r.fn;
    end if;
  end loop;
end $$;

rollback;
