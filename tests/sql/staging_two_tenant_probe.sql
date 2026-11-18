-- ===========================================================================
-- Two-tenant isolation probe for a HOSTED Supabase project (staging only).
--
-- WHAT IT IS
-- One statement. It creates two genuinely separate users (Alice, Bob) and their
-- data, then acts as each Data-API role the way PostgREST and the Storage API
-- do — `SET ROLE anon | authenticated | service_role` with the request's JWT
-- claims in `request.jwt.claims` — and checks what each can see and change.
-- It ends with RAISE EXCEPTION, so EVERYTHING it created is rolled back and the
-- result is the error message: `QA_PROBE_RESULT pass=N fail=M | ...`.
-- Nothing persists. Existing data is never read into the output or modified:
-- every write targets rows this probe created, which are identifiable by the
-- marker `qa-probe-<run id>` in their e-mail, label, name or object path.
--
-- WHAT IT IS NOT
-- It exercises the database layer the APIs run on (grants, RLS policies,
-- triggers), not the HTTP services in front of them. It does not prove that the
-- Storage API or PostgREST themselves are configured correctly (JWT secret,
-- exposed schemas, bucket privacy over HTTP). scripts/qa covers those and needs
-- network access to the project.
--
-- HOW TO RUN
-- Supabase SQL Editor or psql as `postgres` (must be a member of anon,
-- authenticated and service_role — true on hosted Supabase). Staging only:
-- never run it on production.
--   psql "$STAGING_DATABASE_URL" -X -f tests/sql/staging_two_tenant_probe.sql
-- Expected: ERROR ... QA_PROBE_RESULT pass=<all> fail=0 ...
-- ===========================================================================
do $probe$
declare
  run   text := 'qa-probe-' || substr(md5(clock_timestamp()::text), 1, 8);
  a     uuid := gen_random_uuid();          -- Alice
  b     uuid := gen_random_uuid();          -- Bob
  conn_a uuid; conn_a2 uuid; conn_b uuid;
  strat_a uuid; strat_b uuid;
  obj_a text; obj_b text;
  n     bigint;
  t     text;
  pass  int := 0;
  fail  int := 0;
  fails text := '';
  ok    boolean;
  tf    text := (select enumlabel from pg_enum where enumtypid = 'public.timeframe'::regtype order by enumsortorder limit 1);
  plat  text := (select enumlabel from pg_enum where enumtypid = 'public.broker_platform'::regtype order by enumsortorder limit 1);
begin
  obj_a := a::text || '/' || run || '-alice.png';
  obj_b := b::text || '/' || run || '-bob.png';

  -- ---------------------------------------------------------------- fixtures
  -- Only the columns handle_new_user() reads; the rest are nullable on hosted auth.users.
  -- No password and no confirmation: these users can never sign in, and no mail is sent.
  insert into auth.users (id, email, raw_user_meta_data)
  values (a, run || '-alice@example.invalid', '{"full_name":"QA Probe Alice"}'),
         (b, run || '-bob@example.invalid',   '{"full_name":"QA Probe Bob"}');

  -- C0: the signup trigger made one profile each
  ok := (select count(*) from public.profiles where id in (a, b)) = 2;
  if ok then pass := pass + 1; else fail := fail + 1; fails := fails || ' C0-profiles-created'; end if;

  execute format('insert into public.strategies (user_id, name, timeframe) values (%L, %L, %L::public.timeframe) returning id', a, run || '-alice-strategy', tf) into strat_a;
  execute format('insert into public.strategies (user_id, name, timeframe) values (%L, %L, %L::public.timeframe) returning id', b, run || '-bob-strategy', tf) into strat_b;

  -- ------------------------------------------------- service_role (server side)
  -- What the broker Edge Function does with SUPABASE_SERVICE_ROLE_KEY.
  perform set_config('request.jwt.claims', json_build_object('role', 'service_role')::text, true);
  set local role service_role;
  begin
    execute format('insert into public.broker_connections (user_id, platform, account_login, label) values (%L, %L::public.broker_platform, %L, %L) returning id', a, plat, run || '-a', run) into conn_a;
    execute format('insert into public.broker_connections (user_id, platform, account_login, label) values (%L, %L::public.broker_platform, %L, %L) returning id', a, plat, run || '-a2', run) into conn_a2;
    execute format('insert into public.broker_connections (user_id, platform, account_login, label) values (%L, %L::public.broker_platform, %L, %L) returning id', b, plat, run || '-b', run) into conn_b;
    insert into public.broker_credentials (connection_id, user_id, secret)
    values (conn_a, a, jsonb_build_object('qa_probe', run)), (conn_a2, a, jsonb_build_object('qa_probe', run)), (conn_b, b, jsonb_build_object('qa_probe', run));
    pass := pass + 1;                                                           -- S1 INSERT
  exception when others then fail := fail + 1; fails := fails || ' S1-service-insert:' || sqlstate;
  end;
  select count(*) into n from public.broker_credentials where connection_id in (conn_a, conn_a2, conn_b);
  if n = 3 then pass := pass + 1; else fail := fail + 1; fails := fails || ' S2-service-select=' || n; end if;
  update public.broker_credentials set expires_at = now() + interval '1 hour' where connection_id = conn_a;
  get diagnostics n = row_count;
  if n = 1 then pass := pass + 1; else fail := fail + 1; fails := fails || ' S3-service-update=' || n; end if;
  delete from public.broker_credentials where connection_id = conn_a2;
  get diagnostics n = row_count;
  if n = 1 then pass := pass + 1; else fail := fail + 1; fails := fails || ' S4-service-delete=' || n; end if;
  reset role;

  -- ---------------------------------------------- broker_credentials, API roles
  -- Every operation, by anon and by an authenticated owner, must be refused
  -- outright (42501), not merely filtered to zero rows.
  for t in select unnest(array['anon', 'authenticated']) loop
    if t = 'anon' then
      perform set_config('request.jwt.claims', json_build_object('role', 'anon')::text, true);
      set local role anon;
    else
      perform set_config('request.jwt.claims', json_build_object('sub', a, 'role', 'authenticated')::text, true);
      set local role authenticated;
    end if;

    begin perform 1 from public.broker_credentials where connection_id = conn_a;
      fail := fail + 1; fails := fails || ' B-' || t || '-select-allowed';
    exception when insufficient_privilege then pass := pass + 1; end;

    begin insert into public.broker_credentials (connection_id, user_id, secret) values (conn_a, a, '{}');
      fail := fail + 1; fails := fails || ' B-' || t || '-insert-allowed';
    exception when insufficient_privilege then pass := pass + 1;
              when others then fail := fail + 1; fails := fails || ' B-' || t || '-insert:' || sqlstate; end;

    begin update public.broker_credentials set secret = '{}' where connection_id = conn_a;
      fail := fail + 1; fails := fails || ' B-' || t || '-update-allowed';
    exception when insufficient_privilege then pass := pass + 1; end;

    begin delete from public.broker_credentials where connection_id = conn_a;
      fail := fail + 1; fails := fails || ' B-' || t || '-delete-allowed';
    exception when insufficient_privilege then pass := pass + 1; end;

    begin truncate public.broker_credentials;
      fail := fail + 1; fails := fails || ' B-' || t || '-truncate-allowed';
    exception when insufficient_privilege then pass := pass + 1; end;

    reset role;
  end loop;

  -- ------------------------------------------------- Alice vs Bob's table rows
  perform set_config('request.jwt.claims', json_build_object('sub', a, 'role', 'authenticated')::text, true);
  set local role authenticated;

  -- T1: every user-owned table shows Alice nothing that is not hers
  for t in
    select c.relname from pg_class c
      join pg_attribute at on at.attrelid = c.oid and at.attname = 'user_id' and not at.attisdropped
     where c.relnamespace = 'public'::regnamespace and c.relkind = 'r' and c.relname <> 'broker_credentials'
     order by 1
  loop
    begin
      execute format('select count(*) from public.%I where user_id <> %L', t, a) into n;
      if n = 0 then pass := pass + 1; else fail := fail + 1; fails := fails || ' T1-' || t || '-sees-others=' || n; end if;
    exception when insufficient_privilege then pass := pass + 1;   -- refused outright is also isolation
    end;
  end loop;

  -- T2: Alice sees her own rows (isolation is not just "nothing works")
  select count(*) into n from public.strategies where id = strat_a;
  if n = 1 then pass := pass + 1; else fail := fail + 1; fails := fails || ' T2-own-strategy=' || n; end if;
  select count(*) into n from public.broker_connections where id = conn_a;
  if n = 1 then pass := pass + 1; else fail := fail + 1; fails := fails || ' T2-own-connection=' || n; end if;
  select count(*) into n from public.profiles where id in (a, b);
  if n = 1 then pass := pass + 1; else fail := fail + 1; fails := fails || ' T2-profiles-visible=' || n; end if;

  -- T3: Alice cannot read, change or delete Bob's rows by id
  select count(*) into n from public.strategies where id = strat_b;
  if n = 0 then pass := pass + 1; else fail := fail + 1; fails := fails || ' T3-read-bob-strategy'; end if;
  update public.strategies set name = run || '-hijacked' where id = strat_b;
  get diagnostics n = row_count;
  if n = 0 then pass := pass + 1; else fail := fail + 1; fails := fails || ' T3-update-bob-strategy'; end if;
  delete from public.strategies where id = strat_b;
  get diagnostics n = row_count;
  if n = 0 then pass := pass + 1; else fail := fail + 1; fails := fails || ' T3-delete-bob-strategy'; end if;
  update public.broker_connections set label = run || '-hijacked' where id = conn_b;
  get diagnostics n = row_count;
  if n = 0 then pass := pass + 1; else fail := fail + 1; fails := fails || ' T3-update-bob-connection'; end if;
  delete from public.broker_connections where id = conn_b;
  get diagnostics n = row_count;
  if n = 0 then pass := pass + 1; else fail := fail + 1; fails := fails || ' T3-delete-bob-connection'; end if;
  update public.profiles set name = run || '-hijacked' where id = b;
  get diagnostics n = row_count;
  if n = 0 then pass := pass + 1; else fail := fail + 1; fails := fails || ' T3-update-bob-profile'; end if;

  -- T4: Alice cannot create rows owned by Bob
  begin
    execute format('insert into public.strategies (user_id, name, timeframe) values (%L, %L, %L::public.timeframe)', b, run || '-planted', tf);
    fail := fail + 1; fails := fails || ' T4-insert-as-bob-strategy';
  exception when insufficient_privilege then pass := pass + 1; end;
  begin
    execute format('insert into public.broker_connections (user_id, platform, account_login) values (%L, %L::public.broker_platform, %L)', b, plat, run || '-planted');
    fail := fail + 1; fails := fails || ' T4-insert-as-bob-connection';
  exception when insufficient_privilege then pass := pass + 1; end;

  -- T5: Alice cannot move her own row to Bob
  begin
    update public.strategies set user_id = b where id = strat_a;
    get diagnostics n = row_count;
    if n = 0 then pass := pass + 1; else fail := fail + 1; fails := fails || ' T5-reassign-to-bob'; end if;
  exception when insufficient_privilege or foreign_key_violation then pass := pass + 1; end;

  -- ------------------------------------------------------------ Storage objects
  -- S-1: Alice uploads into her own folder.
  begin
    insert into storage.objects (bucket_id, name, owner, metadata)
    values ('journal-images', obj_a, a, jsonb_build_object('qa_probe', run));
    pass := pass + 1;
  exception when others then fail := fail + 1; fails := fails || ' ST1-alice-upload-own:' || sqlstate; end;
  -- S-2: Alice cannot upload into Bob's folder.
  begin
    insert into storage.objects (bucket_id, name, owner)
    values ('journal-images', b::text || '/' || run || '-planted.png', a);
    fail := fail + 1; fails := fails || ' ST2-alice-upload-into-bob';
  exception when insufficient_privilege then pass := pass + 1; end;
  reset role;

  perform set_config('request.jwt.claims', json_build_object('sub', b, 'role', 'authenticated')::text, true);
  set local role authenticated;
  begin
    insert into storage.objects (bucket_id, name, owner, metadata)
    values ('journal-images', obj_b, b, jsonb_build_object('qa_probe', run));
    pass := pass + 1;
  exception when others then fail := fail + 1; fails := fails || ' ST3-bob-upload-own:' || sqlstate; end;
  -- ST4: Bob cannot list, read, overwrite or delete Alice's file.
  select count(*) into n from storage.objects where bucket_id = 'journal-images' and name = obj_a;
  if n = 0 then pass := pass + 1; else fail := fail + 1; fails := fails || ' ST4-bob-reads-alice'; end if;
  select count(*) into n from storage.objects where bucket_id = 'journal-images' and name like '%' || run || '%';
  if n = 1 then pass := pass + 1; else fail := fail + 1; fails := fails || ' ST4-bob-lists=' || n; end if;
  update storage.objects set metadata = '{"hijacked":true}' where bucket_id = 'journal-images' and name = obj_a;
  get diagnostics n = row_count;
  if n = 0 then pass := pass + 1; else fail := fail + 1; fails := fails || ' ST4-bob-overwrites-alice'; end if;
  begin
    update storage.objects set name = b::text || '/' || run || '-stolen.png' where bucket_id = 'journal-images' and name = obj_a;
    get diagnostics n = row_count;
    if n = 0 then pass := pass + 1; else fail := fail + 1; fails := fails || ' ST4-bob-moves-alice'; end if;
  exception when insufficient_privilege then pass := pass + 1; end;
  perform set_config('storage.allow_delete_query', 'true', true);   -- as the Storage API sets it
  delete from storage.objects where bucket_id = 'journal-images' and name = obj_a;
  get diagnostics n = row_count;
  if n = 0 then pass := pass + 1; else fail := fail + 1; fails := fails || ' ST4-bob-deletes-alice'; end if;
  perform set_config('storage.allow_delete_query', 'false', true);
  reset role;

  -- ST5: anon sees no object and cannot upload.
  perform set_config('request.jwt.claims', json_build_object('role', 'anon')::text, true);
  set local role anon;
  select count(*) into n from storage.objects where name like '%' || run || '%';
  if n = 0 then pass := pass + 1; else fail := fail + 1; fails := fails || ' ST5-anon-sees=' || n; end if;
  begin
    insert into storage.objects (bucket_id, name) values ('journal-images', a::text || '/' || run || '-anon.png');
    fail := fail + 1; fails := fails || ' ST5-anon-upload';
  exception when insufficient_privilege then pass := pass + 1; end;
  reset role;

  -- ST6: the owner can still delete her own file (deny is not blanket).
  perform set_config('request.jwt.claims', json_build_object('sub', a, 'role', 'authenticated')::text, true);
  set local role authenticated;
  perform set_config('storage.allow_delete_query', 'true', true);
  delete from storage.objects where bucket_id = 'journal-images' and name = obj_a;
  get diagnostics n = row_count;
  if n = 1 then pass := pass + 1; else fail := fail + 1; fails := fails || ' ST6-alice-deletes-own=' || n; end if;
  perform set_config('storage.allow_delete_query', 'false', true);

  -- ------------------------------- cascade: an owner delete reaches credentials
  -- The app deletes broker_connections as the user; the FK cascade must remove
  -- the credential even though the user holds no privilege on that table.
  delete from public.broker_connections where id = conn_a;
  get diagnostics n = row_count;
  if n = 1 then pass := pass + 1; else fail := fail + 1; fails := fails || ' K1-owner-delete-connection=' || n; end if;
  reset role;
  select count(*) into n from public.broker_credentials where connection_id = conn_a;
  if n = 0 then pass := pass + 1; else fail := fail + 1; fails := fails || ' K2-credential-cascaded=' || n; end if;
  select count(*) into n from public.broker_credentials where connection_id = conn_b;
  if n = 1 then pass := pass + 1; else fail := fail + 1; fails := fails || ' K3-bob-credential-intact=' || n; end if;

  raise exception 'QA_PROBE_RESULT pass=% fail=% run=% | failures:%', pass, fail, run,
    case when fails = '' then ' none' else fails end
    using hint = 'Raised on purpose: everything this probe created has been rolled back.';
end
$probe$;
