-- ===========================================================================
-- Two-tenant DATABASE probe for a hosted Supabase project (staging only).
--
-- WHAT IT IS
-- One statement. It creates two genuinely separate users (Alice and Bob) and their
-- rows, then acts as each Data-API role the way PostgREST does — `SET ROLE anon |
-- authenticated | service_role`, with the request's JWT claims in
-- `request.jwt.claims` — and records what each role can see and change. It ends with
-- RAISE EXCEPTION, so EVERYTHING it created is rolled back; the result is the error
-- message:
--
--   QA_PROBE_RESULT pass=N fail=M | owner=a/b denied=c/d isolation=e/f service=g/h
--                   cascade=i/j catalog=k/l | run=qa-probe-… | failures: …
--
-- The categories are reported separately on purpose. "denied" counts operations that
-- must be refused outright with 42501. "isolation" counts reads and writes of another
-- user's rows that must see or change nothing. "owner" counts the positive cases: the
-- owner's own create, read, update and delete must work. A table the API roles cannot
-- touch at all (broker_credentials) is therefore counted under "denied" and "service",
-- never as a complete owner CRUD test.
--
-- WHAT IT DOES NOT DO
-- It never writes to `storage.objects`, `storage.buckets` or any other Storage table.
-- Supabase documents the Storage schema as managed by the Storage API: uploads, moves,
-- copies and deletes go through the API, not SQL
-- (https://supabase.com/docs/guides/storage/schema/design). Object ownership is tested
-- over HTTP by tests/integration/storage-ownership.test.ts and the browser harness.
-- This probe only READS the Storage catalogue: the bucket is private and its policies
-- scope every operation to the caller's own `<uid>/…` folder.
--
-- It does not test PostgREST or the Storage API themselves (JWT secret, exposed schemas,
-- bucket privacy over HTTP); it tests the grants, RLS policies, constraints and triggers
-- those services run on.
--
-- Nothing it creates is ever read into the output, and existing rows are never
-- modified: every write targets a row this probe created, marked `qa-probe-<run id>`.
-- Its users have no password and an undeliverable address: they cannot sign in.
--
-- HOW TO RUN
-- Supabase SQL Editor, or psql as `postgres` (a member of anon, authenticated and
-- service_role on hosted Supabase). STAGING ONLY:
--   psql "$STAGING_DATABASE_URL" -X -f tests/sql/staging_two_tenant_probe.sql
-- Expected: ERROR ... QA_PROBE_RESULT pass=<all> fail=0 ...
-- ===========================================================================
do $probe$
declare
  run     text := 'qa-probe-' || substr(md5(clock_timestamp()::text), 1, 8);
  a       uuid := gen_random_uuid();          -- Alice
  b       uuid := gen_random_uuid();          -- Bob
  conn_a  uuid; conn_a2 uuid; conn_b uuid;
  strat_a uuid; strat_b uuid; strat_tmp uuid;
  -- Migration 0023 (FFB-006) routes strategy writes for API roles through create_strategy /
  -- save_strategy_version and refuses direct INSERTs and rule edits. The owner checks use
  -- the supported path for the schema under test; every negative check is unchanged.
  rpc23 boolean := to_regprocedure('public.create_strategy(jsonb,text,jsonb,uuid)') is not null;
  v_cur uuid;
  n       bigint;
  t       text;
  ok      boolean;
  results text[] := '{}';                      -- 'category|name|PASS' or '…|FAIL'
  summary text := '';
  fails   text := '';
  cats    text[] := array['owner', 'denied', 'isolation', 'service', 'cascade', 'catalog'];
  c       text;
  tf      text := (select enumlabel from pg_enum where enumtypid = 'public.timeframe'::regtype order by enumsortorder limit 1);
  plat    text := (select enumlabel from pg_enum where enumtypid = 'public.broker_platform'::regtype order by enumsortorder limit 1);
begin
  -- ---------------------------------------------------------------- fixtures
  -- Only the columns handle_new_user() reads; the rest are nullable on hosted auth.users.
  insert into auth.users (id, email, raw_user_meta_data)
  values (a, run || '-alice@example.invalid', '{"full_name":"QA Probe Alice"}'),
         (b, run || '-bob@example.invalid',   '{"full_name":"QA Probe Bob"}');
  ok := (select count(*) from public.profiles where id in (a, b)) = 2;
  results := results || ('owner|signup trigger created both profiles|' || case when ok then 'PASS' else 'FAIL' end);

  execute format('insert into public.strategies (user_id, name, timeframe) values (%L, %L, %L::public.timeframe) returning id', b, run || '-bob-strategy', tf) into strat_b;

  -- ------------------------------------------------- service_role (server side)
  -- What the broker Edge Function does with its service-role key.
  perform set_config('request.jwt.claims', json_build_object('role', 'service_role')::text, true);
  set local role service_role;
  begin
    execute format('insert into public.broker_connections (user_id, platform, account_login, label) values (%L, %L::public.broker_platform, %L, %L) returning id', a, plat, run || '-a', run) into conn_a;
    execute format('insert into public.broker_connections (user_id, platform, account_login, label) values (%L, %L::public.broker_platform, %L, %L) returning id', a, plat, run || '-a2', run) into conn_a2;
    execute format('insert into public.broker_connections (user_id, platform, account_login, label) values (%L, %L::public.broker_platform, %L, %L) returning id', b, plat, run || '-b', run) into conn_b;
    insert into public.broker_credentials (connection_id, user_id, secret)
    values (conn_a, a, jsonb_build_object('qa_probe', run)), (conn_a2, a, jsonb_build_object('qa_probe', run)), (conn_b, b, jsonb_build_object('qa_probe', run));
    results := results || 'service|INSERT broker_credentials|PASS'::text;
  exception when others then
    results := results || ('service|INSERT broker_credentials (' || sqlstate || ')|FAIL');
  end;
  select count(*) into n from public.broker_credentials where connection_id in (conn_a, conn_a2, conn_b);
  results := results || ('service|SELECT broker_credentials|' || case when n = 3 then 'PASS' else 'FAIL' end);
  update public.broker_credentials set expires_at = now() + interval '1 hour' where connection_id = conn_a;
  get diagnostics n = row_count;
  results := results || ('service|UPDATE broker_credentials|' || case when n = 1 then 'PASS' else 'FAIL' end);
  delete from public.broker_credentials where connection_id = conn_a2;
  get diagnostics n = row_count;
  results := results || ('service|DELETE broker_credentials|' || case when n = 1 then 'PASS' else 'FAIL' end);
  reset role;

  -- ---------------------------------------------- broker_credentials, API roles
  -- Every operation, by anon and by an authenticated owner of the row, must be refused
  -- outright with 42501, not merely filtered to zero rows.
  foreach t in array array['anon', 'authenticated'] loop
    if t = 'anon' then
      perform set_config('request.jwt.claims', json_build_object('role', 'anon')::text, true);
      set local role anon;
    else
      perform set_config('request.jwt.claims', json_build_object('sub', a, 'role', 'authenticated')::text, true);
      set local role authenticated;
    end if;

    begin perform 1 from public.broker_credentials where connection_id = conn_a;
      results := results || ('denied|' || t || ' SELECT broker_credentials|FAIL');
    exception when insufficient_privilege then results := results || ('denied|' || t || ' SELECT broker_credentials|PASS'); end;
    begin insert into public.broker_credentials (connection_id, user_id, secret) values (conn_a, a, '{}');
      results := results || ('denied|' || t || ' INSERT broker_credentials|FAIL');
    exception when insufficient_privilege then results := results || ('denied|' || t || ' INSERT broker_credentials|PASS');
              when others then results := results || ('denied|' || t || ' INSERT broker_credentials (' || sqlstate || ')|FAIL'); end;
    begin update public.broker_credentials set secret = '{}' where connection_id = conn_a;
      results := results || ('denied|' || t || ' UPDATE broker_credentials|FAIL');
    exception when insufficient_privilege then results := results || ('denied|' || t || ' UPDATE broker_credentials|PASS'); end;
    begin delete from public.broker_credentials where connection_id = conn_a;
      results := results || ('denied|' || t || ' DELETE broker_credentials|FAIL');
    exception when insufficient_privilege then results := results || ('denied|' || t || ' DELETE broker_credentials|PASS'); end;
    begin truncate public.broker_credentials;
      results := results || ('denied|' || t || ' TRUNCATE broker_credentials|FAIL');
    exception when insufficient_privilege then results := results || ('denied|' || t || ' TRUNCATE broker_credentials|PASS'); end;
    reset role;
  end loop;

  -- ----------------------------------------------------- Alice: her own rows (positive)
  perform set_config('request.jwt.claims', json_build_object('sub', a, 'role', 'authenticated')::text, true);
  set local role authenticated;
  begin
    if rpc23 then
      execute 'select ((public.create_strategy($1, $2, null, gen_random_uuid())) -> ''strategy'' ->> ''id'')::uuid'
        into strat_a using jsonb_build_object('name', run || '-alice-strategy', 'timeframe', tf), 'qa probe';
    else
      execute format('insert into public.strategies (user_id, name, timeframe) values (%L, %L, %L::public.timeframe) returning id', a, run || '-alice-strategy', tf) into strat_a;
    end if;
    results := results || 'owner|Alice INSERT own strategy|PASS'::text;
  exception when others then results := results || ('owner|Alice INSERT own strategy (' || sqlstate || ')|FAIL'); end;
  select count(*) into n from public.strategies where id = strat_a;
  results := results || ('owner|Alice SELECT own strategy|' || case when n = 1 then 'PASS' else 'FAIL' end);
  begin
    if rpc23 then
      -- A filing column is still a direct UPDATE under RLS; a rule edit is a new version.
      update public.strategies set status = 'archived' where id = strat_a;
      get diagnostics n = row_count;
      select v.id into v_cur from public.strategy_versions v where v.strategy_id = strat_a;
      execute 'select public.save_strategy_version($1, $2, ''qa probe'', $3, gen_random_uuid())'
        using strat_a, jsonb_build_object('name', run || '-alice-renamed'), v_cur;
      n := n * (select count(*) from public.strategies where id = strat_a and name = run || '-alice-renamed')::int;
    else
      update public.strategies set name = run || '-alice-renamed' where id = strat_a;
      get diagnostics n = row_count;
    end if;
    results := results || ('owner|Alice UPDATE own strategy|' || case when n = 1 then 'PASS' else 'FAIL' end);
  exception when others then results := results || ('owner|Alice UPDATE own strategy (' || sqlstate || ')|FAIL'); end;
  begin
    if rpc23 then
      execute 'select ((public.create_strategy($1, $2, null, gen_random_uuid())) -> ''strategy'' ->> ''id'')::uuid'
        into strat_tmp using jsonb_build_object('name', run || '-alice-temp', 'timeframe', tf), 'qa probe';
    else
      execute format('insert into public.strategies (user_id, name, timeframe) values (%L, %L, %L::public.timeframe) returning id', a, run || '-alice-temp', tf) into strat_tmp;
    end if;
    delete from public.strategies where id = strat_tmp;
    get diagnostics n = row_count;
    results := results || ('owner|Alice DELETE own strategy|' || case when n = 1 then 'PASS' else 'FAIL' end);
  exception when others then results := results || ('owner|Alice DELETE own strategy (' || sqlstate || ')|FAIL'); end;
  select count(*) into n from public.broker_connections where id = conn_a;
  results := results || ('owner|Alice SELECT own broker connection|' || case when n = 1 then 'PASS' else 'FAIL' end);
  update public.broker_connections set label = run || '-alice-relabelled' where id = conn_a;
  get diagnostics n = row_count;
  results := results || ('owner|Alice UPDATE own broker connection|' || case when n = 1 then 'PASS' else 'FAIL' end);
  select count(*) into n from public.profiles where id = a;
  results := results || ('owner|Alice SELECT own profile|' || case when n = 1 then 'PASS' else 'FAIL' end);
  update public.profiles set name = 'QA Probe Alice (edited)' where id = a;
  get diagnostics n = row_count;
  results := results || ('owner|Alice UPDATE own profile|' || case when n = 1 then 'PASS' else 'FAIL' end);

  -- ------------------------------------------------- Alice vs Bob's rows (negative)
  -- Every user-owned table shows Alice nothing that is not hers. A table she cannot
  -- read at all is reported as "denied", not as isolation.
  for t in
    select c.relname from pg_class c
      join pg_attribute at on at.attrelid = c.oid and at.attname = 'user_id' and not at.attisdropped
     where c.relnamespace = 'public'::regnamespace and c.relkind in ('r', 'p') and c.relname <> 'broker_credentials'
     order by 1
  loop
    begin
      execute format('select count(*) from public.%I where user_id <> %L', t, a) into n;
      results := results || ('isolation|' || t || ' shows Alice no other user''s rows|' || case when n = 0 then 'PASS' else 'FAIL' end);
    exception when insufficient_privilege then
      results := results || ('denied|' || t || ' not readable by authenticated|PASS');
    end;
  end loop;
  select count(*) into n from public.profiles where id = b;
  results := results || ('isolation|Alice cannot read Bob''s profile|' || case when n = 0 then 'PASS' else 'FAIL' end);
  select count(*) into n from public.strategies where id = strat_b;
  results := results || ('isolation|Alice cannot read Bob''s strategy|' || case when n = 0 then 'PASS' else 'FAIL' end);
  update public.strategies set name = run || '-hijacked' where id = strat_b;
  get diagnostics n = row_count;
  results := results || ('isolation|Alice cannot update Bob''s strategy|' || case when n = 0 then 'PASS' else 'FAIL' end);
  delete from public.strategies where id = strat_b;
  get diagnostics n = row_count;
  results := results || ('isolation|Alice cannot delete Bob''s strategy|' || case when n = 0 then 'PASS' else 'FAIL' end);
  update public.broker_connections set label = run || '-hijacked' where id = conn_b;
  get diagnostics n = row_count;
  results := results || ('isolation|Alice cannot update Bob''s connection|' || case when n = 0 then 'PASS' else 'FAIL' end);
  delete from public.broker_connections where id = conn_b;
  get diagnostics n = row_count;
  results := results || ('isolation|Alice cannot delete Bob''s connection|' || case when n = 0 then 'PASS' else 'FAIL' end);
  update public.profiles set name = run || '-hijacked' where id = b;
  get diagnostics n = row_count;
  results := results || ('isolation|Alice cannot update Bob''s profile|' || case when n = 0 then 'PASS' else 'FAIL' end);
  begin
    execute format('insert into public.strategies (user_id, name, timeframe) values (%L, %L, %L::public.timeframe)', b, run || '-planted', tf);
    results := results || 'isolation|Alice cannot insert a strategy owned by Bob|FAIL'::text;
  exception when insufficient_privilege then results := results || 'isolation|Alice cannot insert a strategy owned by Bob|PASS'::text; end;
  begin
    execute format('insert into public.broker_connections (user_id, platform, account_login) values (%L, %L::public.broker_platform, %L)', b, plat, run || '-planted');
    results := results || 'isolation|Alice cannot insert a connection owned by Bob|FAIL'::text;
  exception when insufficient_privilege then results := results || 'isolation|Alice cannot insert a connection owned by Bob|PASS'::text; end;
  begin
    update public.strategies set user_id = b where id = strat_a;
    get diagnostics n = row_count;
    results := results || ('isolation|Alice cannot reassign her strategy to Bob|' || case when n = 0 then 'PASS' else 'FAIL' end);
  exception when insufficient_privilege or foreign_key_violation then
    results := results || 'isolation|Alice cannot reassign her strategy to Bob|PASS'::text;
  end;

  -- ------------------------------- cascade: an owner delete reaches credentials
  -- The app deletes broker_connections as the user; the FK cascade must remove the
  -- credential although the user holds no privilege on broker_credentials.
  delete from public.broker_connections where id = conn_a;
  get diagnostics n = row_count;
  results := results || ('cascade|Alice deletes her own connection|' || case when n = 1 then 'PASS' else 'FAIL' end);
  reset role;
  select count(*) into n from public.broker_credentials where connection_id = conn_a;
  results := results || ('cascade|her credential went with it|' || case when n = 0 then 'PASS' else 'FAIL' end);
  select count(*) into n from public.broker_credentials where connection_id = conn_b;
  results := results || ('cascade|Bob''s credential is untouched|' || case when n = 1 then 'PASS' else 'FAIL' end);

  -- ------------------------------------------ anon: no user data at all
  perform set_config('request.jwt.claims', json_build_object('role', 'anon')::text, true);
  set local role anon;
  foreach t in array array['profiles', 'strategies', 'broker_connections'] loop
    begin
      -- The whole table: anon must see no row at all, whoever it belongs to.
      execute format('select count(*) from public.%I', t) into n;
      results := results || ('isolation|anon sees no ' || t || '|' || case when n = 0 then 'PASS' else 'FAIL' end);
    exception when insufficient_privilege then
      results := results || ('denied|anon cannot read ' || t || '|PASS');
    end;
  end loop;
  reset role;

  -- -------------------------------------- Storage catalogue (READ ONLY, no objects)
  ok := exists (select 1 from storage.buckets where id = 'journal-images' and not public);
  results := results || ('catalog|journal-images bucket exists and is private|' || case when ok then 'PASS' else 'FAIL' end);
  select count(*) into n from pg_policies
   where schemaname = 'storage' and tablename = 'objects'
     and coalesce(qual, '') || coalesce(with_check, '') like '%journal-images%'
     and coalesce(qual, '') || coalesce(with_check, '') like '%foldername%'
     and coalesce(qual, '') || coalesce(with_check, '') like '%auth.uid()%'
     and roles = array['authenticated']::name[];
  results := results || ('catalog|journal-images policies scope all four operations to the caller''s folder|' || case when n = 4 then 'PASS' else 'FAIL' end);
  select count(*) into n from pg_policies
   where schemaname = 'storage' and tablename = 'objects'
     and (coalesce(qual, '') || coalesce(with_check, '')) like '%journal-images%'
     and ('anon' = any (roles) or 'public' = any (roles));
  results := results || ('catalog|no journal-images policy grants anon or public|' || case when n = 0 then 'PASS' else 'FAIL' end);
  ok := (select relrowsecurity from pg_class where oid = 'storage.objects'::regclass);
  results := results || ('catalog|RLS is on for storage.objects|' || case when ok then 'PASS' else 'FAIL' end);

  -- ---------------------------------------------------------------- summary
  foreach c in array cats loop
    summary := summary || ' ' || c || '='
      || (select count(*) from unnest(results) r where split_part(r, '|', 1) = c and split_part(r, '|', 3) = 'PASS')
      || '/' || (select count(*) from unnest(results) r where split_part(r, '|', 1) = c);
  end loop;
  select coalesce(string_agg(split_part(r, '|', 1) || ':' || split_part(r, '|', 2), '; '), 'none')
    into fails from unnest(results) r where split_part(r, '|', 3) <> 'PASS';

  raise exception 'QA_PROBE_RESULT pass=% fail=% |%| run=% | failures: %',
    (select count(*) from unnest(results) r where split_part(r, '|', 3) = 'PASS'),
    (select count(*) from unnest(results) r where split_part(r, '|', 3) <> 'PASS'),
    summary, run, fails
    using hint = 'Raised on purpose: everything this probe created has been rolled back.';
end
$probe$;
