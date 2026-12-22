-- ===========================================================================
-- Tests for migration 0018 — the Supabase security advisor's findings:
--
--   A. table privileges on public.broker_credentials
--   B. the search_path of public.touch_updated_at()
--   C. EXECUTE on public.handle_new_user() (signup)
--   D. EXECUTE on public.rls_auto_enable(), only where it exists
--
-- WHAT IT ASSERTS
--   1. Privileges, from the catalogue, for PUBLIC, anon, authenticated and
--      service_role: broker_credentials at table and column level, and
--      handle_new_user().
--   2. touch_updated_at() is SECURITY INVOKER with search_path = '', still on
--      all 17 tables; handle_new_user() is unchanged otherwise.
--   3. Behaviour:
--        A. broker_credentials refuses anon and authenticated outright for
--           every statement, TRUNCATE included (RLS does not filter it); still
--           serves service_role; and still loses its row when the owner
--           deletes the parent broker connection from the browser.
--        B. every table carrying the touch trigger gets updated_at = now() on
--           UPDATE, first under a hostile search_path that puts a fake now()
--           ahead of pg_catalog — which, before 0018, the trigger called —
--           then under the session's own.
--        C. an insert into auth.users by a role with no EXECUTE on
--           handle_new_user() still creates the profile; anon and authenticated
--           calling it directly are refused by the function privilege.
--        D. FUNCTION ABSENT (a database at 0018/0019, before 0020 — staging
--           until 0020 is applied): 0018 — applied again here with \ir —
--           creates no function and no event trigger. FUNCTION PRESENT
--           (production, and every database from 0020 on, where it is 0020's
--           fail-closed body): a copy of production's function and
--           `ensure_rls` trigger is created inside this transaction (unless
--           the database already has them), 0018 is applied again,
--           PUBLIC/anon/authenticated lose EXECUTE, and the trigger still
--           turns RLS on for tables created by the owner and by
--           `authenticated`, which now holds no EXECUTE on it. The
--           fail-closed behaviour itself is tests/sql/ensure_rls.sql's.
--
-- It FAILS on 0001-0017 (the first failure is A's privilege matrix) and passes
-- on 0001-0018, with or without 0019.
--
-- WHAT A LOCAL RUN PROVES, AND WHAT IT CANNOT
-- Against local PostgreSQL 16 + Supabase shims, `postgres` is a superuser and
-- supautils is absent. The local run proves the SQL: the catalogue state, that
-- trigger and event-trigger functions run without the caller's EXECUTE, that
-- now() resolves under search_path = '', and broker_credentials' privilege
-- behaviour. It cannot prove:
--   * the real signup path — GoTrue inserting into auth.users as
--     supabase_auth_admin. C stands in for it with `authenticated`, which,
--     like supabase_auth_admin after 0018, holds no EXECUTE on handle_new_user();
--   * hosted event-trigger behaviour: D's local copy is created by a real
--     superuser, and supautils (which skips non-superuser-owned event
--     triggers when a superuser runs the DDL) is absent.
-- Run this file on staging after 0018, and sign up a throwaway account there.
--
-- HOW TO RUN IT
-- With -f, because D includes the migration with \ir, relative to this file.
-- Local PostgreSQL with the Supabase shims, or a staging project — never
-- production. It writes seed rows and DDL, including (in D) an event trigger,
-- before rolling all of it back.
--
--   psql "$STAGING_DATABASE_URL" -X -v ON_ERROR_STOP=1 -f tests/sql/advisor_hardening.sql
--
-- On hosted Supabase, the CREATE EVENT TRIGGER in D needs `postgres` (a member
-- of supautils.privileged_role), and the grants C and D make for this
-- transaction on auth.users and schema public may be refused; each then falls
-- back to running as `postgres` and says so in a NOTICE, which proves less.
--
-- One transaction, ending in ROLLBACK. A failure is an error, so ON_ERROR_STOP
-- turns it into a non-zero exit code.
-- ===========================================================================

begin;

-- The same tenant ids rls.sql, rls_core.sql and tests/support/repo.ts use.
\set alice '11111111-1111-4111-8111-111111111111'
\set carol '33333333-3333-4333-8333-333333333333'
\set alice_conn 'aaaaaaaa-0000-4000-8000-000000000001'
\set alice_broker 'a0000000-0000-4000-8000-00000000000b'

-- ---------------------------------------------------------------------------
-- 1. PRIVILEGES
--
-- Failure device as in rls.sql: a guarded select whose projection is an invalid
-- uuid cast, reached only when the check has failed. Every projection names a
-- column, so the planner cannot fold the cast and raise unconditionally.
-- ---------------------------------------------------------------------------

select ('ADV FAIL: ' || what || ' does not exist')::uuid
from (values ('function public.handle_new_user()', to_regprocedure('public.handle_new_user()') is null),
             ('function public.touch_updated_at()', to_regprocedure('public.touch_updated_at()') is null),
             ('table public.broker_credentials', to_regclass('public.broker_credentials') is null)) f(what, missing)
where missing;

select ('ADV FAIL: role ' || rolname || ' does not exist')::uuid
from (values ('anon'), ('authenticated'), ('service_role')) r(rolname)
where not exists (select 1 from pg_roles p where p.rolname = r.rolname);

-- 1A. broker_credentials, every table privilege, one at a time:
-- has_table_privilege() given a list answers "any of". service_role's
-- TRUNCATE/REFERENCES/TRIGGER are whatever the platform gave it; 0018 neither
-- grants nor revokes them, so they are not asserted.
create temporary table expected_tbl_privileges (rolname text, priv text, expected boolean);
insert into expected_tbl_privileges
select r.rolname, p.priv,
       r.rolname = 'service_role' and p.priv in ('SELECT', 'INSERT', 'UPDATE', 'DELETE')
from (values ('anon'), ('authenticated'), ('service_role')) r(rolname),
     (values ('SELECT'), ('INSERT'), ('UPDATE'), ('DELETE'),
             ('TRUNCATE'), ('REFERENCES'), ('TRIGGER')) p(priv)
where not (r.rolname = 'service_role' and p.priv in ('TRUNCATE', 'REFERENCES', 'TRIGGER'));

select ('ADV FAIL: ' || rolname || ' ' || case when expected then 'lacks' else 'holds' end ||
        ' ' || priv || ' on public.broker_credentials')::uuid
from expected_tbl_privileges
where has_table_privilege(rolname, 'public.broker_credentials', priv) is distinct from expected;

-- Column-level grants survive a table-level REVOKE only if made separately;
-- 0018's REVOKE ALL removes them too. Asserted so a later column grant shows up.
select ('ADV FAIL: ' || r.rolname || ' holds a column privilege on public.broker_credentials')::uuid
from (values ('anon'), ('authenticated')) r(rolname)
where has_any_column_privilege(r.rolname, 'public.broker_credentials',
                               'SELECT, INSERT, UPDATE, REFERENCES');

select ('ADV FAIL: PUBLIC holds ' || a.privilege_type || ' on public.broker_credentials')::uuid
from pg_class c, aclexplode(coalesce(c.relacl, acldefault('r', c.relowner))) a
where c.oid = 'public.broker_credentials'::regclass and a.grantee = 0;

-- RLS on and no policy: 0018's revoke is a second wall, not a replacement.
select ('ADV FAIL: broker_credentials has RLS ' ||
        case when relrowsecurity then 'on' else 'OFF' end || ' and ' ||
        (select count(*) from pg_policy where polrelid = c.oid) || ' policies')::uuid
from pg_class c
where c.oid = 'public.broker_credentials'::regclass
  and (not c.relrowsecurity or exists (select 1 from pg_policy where polrelid = c.oid));

-- 1C. EXECUTE on handle_new_user(). service_role keeps it: 0018 does not touch
-- it. touch_updated_at() is SECURITY INVOKER and its EXECUTE grants are
-- deliberately unchanged by 0018, so they are not asserted.
select ('ADV FAIL: ' || e.rolname || ' ' || case when e.expected then 'lacks' else 'holds' end ||
        ' EXECUTE on handle_new_user()')::uuid
from (values ('anon', false), ('authenticated', false), ('service_role', true)) e(rolname, expected)
where has_function_privilege(e.rolname, 'public.handle_new_user()', 'execute') is distinct from e.expected;

-- PUBLIC (grantee 0). A null proacl is the built-in default, which grants
-- EXECUTE to PUBLIC, so it is expanded rather than read as "no grants".
select ('ADV FAIL: PUBLIC holds EXECUTE on ' || p.oid::regprocedure::text)::uuid
from pg_proc p
where p.oid in (to_regprocedure('public.handle_new_user()'), to_regprocedure('public.rls_auto_enable()'))
  and exists (
    select 1 from aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
    where a.grantee = 0 and a.privilege_type = 'EXECUTE'
  );

-- ---------------------------------------------------------------------------
-- 2. SECURITY, search_path, AND WHERE THE TOUCH TRIGGER LIVES
-- ---------------------------------------------------------------------------

select ('ADV FAIL: ' || p.oid::regprocedure::text || ' is ' ||
        case when p.prosecdef then 'SECURITY DEFINER' else 'SECURITY INVOKER' end ||
        ' with settings ' || coalesce(p.proconfig::text, 'none') ||
        '; expected ' || e.security || ' with ' || e.config::text)::uuid
from (values
  ('public.handle_new_user()',  true,  array['search_path=public'], 'SECURITY DEFINER'),
  ('public.touch_updated_at()', false, array['search_path=""'],     'SECURITY INVOKER')
) as e(fn, definer, config, security)
join pg_proc p on p.oid = to_regprocedure(e.fn)
where p.prosecdef is distinct from e.definer
   or p.proconfig is distinct from e.config;

-- The tables carrying the touch trigger, as 0001, 0006, 0008, 0012 and 0024 created
-- them (identical on staging and production when 0018 was written). §3B checks
-- whatever carries it; this catches one that silently lost it.
select ('ADV FAIL: public.' || e.tbl || ' has no enabled touch_updated_at trigger')::uuid
from (values ('profiles'), ('strategies'), ('broker_connections'), ('broker_credentials'),
             ('provider_connections'), ('provider_credentials'), ('provider_accounts'),
             ('provider_instruments'), ('provider_orders'), ('provider_executions'),
             ('provider_positions'), ('provider_balances'), ('provider_transactions'),
             ('provider_sync_cursors'), ('provider_sync_jobs'), ('connector_devices'),
             ('connector_pairings'), ('strategy_drafts'), ('vie_watchlists'), ('vie_alert_rules'),
             ('vie_alert_events'), ('vie_alert_deliveries')) e(tbl)
where not exists (
  select 1 from pg_trigger tg
   where tg.tgrelid = to_regclass('public.' || e.tbl)
     and tg.tgfoid = to_regprocedure('public.touch_updated_at()')
     and tg.tgenabled <> 'D'
     and not tg.tgisinternal
);

-- ---------------------------------------------------------------------------
-- 3. BEHAVIOUR
-- ---------------------------------------------------------------------------

-- What counts as refused, defined once. Created as the owning role in pg_temp
-- and executable by the roles that call it.
create function pg_temp.expect_denied(label text, stmt text, expected_msg text)
returns void language plpgsql as $f$
begin
  execute stmt;
  raise exception 'ADV FAIL: % — succeeded as %; expected "%"', label, current_user, expected_msg;
exception
  when raise_exception then
    raise;
  when others then
    if sqlerrm <> expected_msg then
      raise exception 'ADV FAIL: % — refused as %, but by "%" rather than "%"',
        label, current_user, sqlerrm, expected_msg;
    end if;
end $f$;
grant execute on function pg_temp.expect_denied(text, text, text)
  to anon, authenticated, service_role;

-- Seed, as the owning role, one row per touch-trigger table for Alice, in the
-- shapes rls.sql and rls_core.sql use. Alice's profile comes from
-- handle_new_user(). A table that gains the trigger later and is not seeded
-- here fails §3B as "updated 0 rows", loudly, rather than being skipped.
insert into auth.users (id, email)
values (:'alice', 'adv-alice@fortaflow.invalid')
on conflict (id) do nothing;

insert into public.strategies (id, user_id, name, timeframe)
values ('a0000000-0000-4000-8000-000000000001', :'alice', 'Alice strategy', 'H1');
insert into public.strategy_drafts (user_id, method, spec)
values (:'alice', 'visual', '{"schema": "fortaflow.strategy/1"}'::jsonb);

insert into public.provider_connections (id, user_id, provider_id, label, status)
values (:'alice_conn', :'alice', 'binance', 'Alice Binance', 'connected');
insert into public.provider_credentials (connection_id, user_id, ciphertext, iv, key_version)
values (:'alice_conn', :'alice', 'YWxpY2UtY2lwaGVydGV4dA==', 'MTIzNDU2Nzg5MDEy', 'a1b2c3d4e5f6');
insert into public.provider_accounts (id, user_id, connection_id, external_id, label)
values ('aaaaaaaa-0000-4000-8000-0000000000a1', :'alice', :'alice_conn', 'alice-spot', 'Spot');
insert into public.provider_instruments (user_id, account_id, provider_symbol)
values (:'alice', 'aaaaaaaa-0000-4000-8000-0000000000a1', 'BTCUSDT');
insert into public.provider_orders (user_id, account_id, external_id, provider_symbol, side)
values (:'alice', 'aaaaaaaa-0000-4000-8000-0000000000a1', 'alice-order-1', 'BTCUSDT', 'buy');
insert into public.provider_executions (user_id, account_id, external_id, provider_symbol, side)
values (:'alice', 'aaaaaaaa-0000-4000-8000-0000000000a1', 'alice-fill-1', 'BTCUSDT', 'buy');
insert into public.provider_positions (user_id, account_id, provider_symbol, side)
values (:'alice', 'aaaaaaaa-0000-4000-8000-0000000000a1', 'BTCUSDT', 'long');
insert into public.provider_balances (user_id, account_id, asset)
values (:'alice', 'aaaaaaaa-0000-4000-8000-0000000000a1', 'USDT');
insert into public.provider_transactions (user_id, account_id, kind, external_id)
values (:'alice', 'aaaaaaaa-0000-4000-8000-0000000000a1', 'deposit', 'alice-tx-1');
insert into public.provider_sync_cursors (user_id, account_id, capability, "cursor")
values (:'alice', 'aaaaaaaa-0000-4000-8000-0000000000a1', 'executions', '1700000000000');
insert into public.provider_sync_jobs (user_id, connection_id, account_id, scope)
values (:'alice', :'alice_conn', 'aaaaaaaa-0000-4000-8000-0000000000a1', '{executions}');
insert into public.connector_devices (id, user_id, connection_id, label, platform, token_hash)
values ('aaaaaaaa-0000-4000-8000-0000000000d1', :'alice', :'alice_conn', 'Alice VPS', 'mt5',
        'a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2a2');
insert into public.connector_pairings (id, user_id, connection_id, code_hash, expires_at)
values ('aaaaaaaa-0000-4000-8000-0000000000c1', :'alice', :'alice_conn',
        'a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1',
        now() + interval '10 minutes');
insert into public.broker_connections (id, user_id, platform, account_login)
values (:'alice_broker', :'alice', 'mt5', '1001');
insert into public.broker_credentials (connection_id, user_id)
values (:'alice_broker', :'alice');

-- 0026 (FFR-070): watchlist, alert rule, alert event and delivery for Alice.
insert into public.vie_watchlists (id, user_id, name)
values ('aaaaaaaa-0000-4000-8000-0000000000e1', :'alice', 'Alice VIE watchlist');
insert into public.vie_alert_rules (id, user_id, watchlist_id, name, timeframe, min_multiple,
                                    cooldown_minutes, expiry_minutes)
values ('aaaaaaaa-0000-4000-8000-0000000000e2', :'alice', 'aaaaaaaa-0000-4000-8000-0000000000e1',
        'Alice rule', '5m', 3, 60, 30);
insert into public.vie_alert_events (id, user_id, rule_id, rule_version, signal_rule_id, signal_rule_version,
  market_key, product_type, base_asset, quote_asset, timeframe, dedupe_key, episode_start, last_window_start,
  expires_at, severity, synthetic, title, body, evidence)
values ('aaaaaaaa-0000-4000-8000-0000000000e3', :'alice', 'aaaaaaaa-0000-4000-8000-0000000000e2', 1,
        'vie.rvol-7d-mean', 1, 'spot:BTC/USDT', 'spot', 'BTC', 'USDT', '5m',
        'vie1:' || repeat('a', 64), now(), now(), now() + interval '30 minutes', 'threshold', true,
        'Seed', 'Seed', '{"schema": "fortaflow.vie-alert-evidence/1"}'::jsonb);
insert into public.vie_alert_deliveries (event_id, user_id)
values ('aaaaaaaa-0000-4000-8000-0000000000e3', :'alice');

select set_config('adv.alice', :'alice', true);

-- 3A. broker_credentials. Every statement from the API roles is refused by the
-- table privilege. Before 0018 SELECT/UPDATE/DELETE returned zero rows under
-- RLS — and TRUNCATE, which RLS does not filter, emptied the table.
select set_config('request.jwt.claim.sub', '', true);
select set_config('request.jwt.claims', json_build_object('role', 'anon')::text, true);
set local role anon;

do $$
begin
  perform pg_temp.expect_denied('anon select broker_credentials',
    'select * from public.broker_credentials', 'permission denied for table broker_credentials');
end $$;

reset role;

select set_config('request.jwt.claim.sub', :'alice', true);
select set_config('request.jwt.claims',
  json_build_object('sub', :'alice', 'role', 'authenticated')::text, true);
set local role authenticated;

do $$
declare
  alice uuid := current_setting('adv.alice')::uuid;
  denied constant text := 'permission denied for table broker_credentials';
begin
  perform pg_temp.expect_denied('authenticated select own broker_credentials',
    format('select * from public.broker_credentials where user_id = %L', alice), denied);
  perform pg_temp.expect_denied('authenticated insert broker_credentials',
    format('insert into public.broker_credentials (connection_id, user_id) values (gen_random_uuid(), %L)', alice),
    denied);
  perform pg_temp.expect_denied('authenticated update broker_credentials',
    $s$update public.broker_credentials set secret = '{"planted": true}'$s$, denied);
  perform pg_temp.expect_denied('authenticated delete broker_credentials',
    'delete from public.broker_credentials', denied);
  perform pg_temp.expect_denied('authenticated truncate broker_credentials',
    'truncate public.broker_credentials', denied);
end $$;

reset role;

select ('ADV FAIL: a refused statement changed broker_credentials.secret to ' || secret::text)::uuid
from public.broker_credentials
where connection_id = :'alice_broker' and secret <> '{}'::jsonb;

select ('ADV FAIL: ' || count(*) || ' broker credential row(s) for alice before the service_role test, expected 1')::uuid
from public.broker_credentials
where connection_id = :'alice_broker'
having count(*) <> 1;

-- service_role, the broker Edge Function's role, still reads and writes it,
-- and the touch trigger fires for it.
select set_config('request.jwt.claim.sub', '', true);
select set_config('request.jwt.claims', json_build_object('role', 'service_role')::text, true);
set local role service_role;

do $$
declare
  n bigint;
begin
  select count(*) into n from public.broker_credentials
   where connection_id = 'a0000000-0000-4000-8000-00000000000b';
  if n <> 1 then raise exception 'ADV FAIL (service_role): sees % broker credential row(s), expected 1', n; end if;

  update public.broker_credentials
     set secret = '{"accessToken": "t", "refreshToken": "r"}'::jsonb,
         updated_at = timestamptz '2000-01-01 00:00:00+00'
   where connection_id = 'a0000000-0000-4000-8000-00000000000b';
  get diagnostics n = row_count;
  if n <> 1 then raise exception 'ADV FAIL (service_role): updated % broker credential row(s), expected 1', n; end if;

  select count(*) into n from public.broker_credentials
   where connection_id = 'a0000000-0000-4000-8000-00000000000b' and updated_at = now();
  if n <> 1 then raise exception 'ADV FAIL (service_role): touch trigger did not set updated_at on broker_credentials'; end if;
end $$;

reset role;

-- 3B. The touch trigger, on every table that carries it.
--
-- The fake now(): what a caller with CREATE somewhere and control of its own
-- search_path could put in front of pg_catalog. Before 0018 the touch trigger
-- had no search_path of its own and called this.
create schema adv_hostile;
create function adv_hostile.now() returns timestamptz
  language sql as $$ select timestamptz '1999-01-01 00:00:00+00' $$;

do $$
declare
  alice uuid := current_setting('adv.alice')::uuid;
  t record;
  key_col text;
  n bigint;
  bad bigint;
  pass text;
  tables_checked int := 0;
  original_path text := current_setting('search_path');
begin
  -- The hostile path first, then the session's own: the second pass shows the
  -- trigger still behaves once the path is ordinary again.
  foreach pass in array array['hostile search_path', 'default search_path'] loop
    perform pg_catalog.set_config('search_path',
      case when pass = 'hostile search_path' then 'adv_hostile, pg_catalog, public'
           else original_path end, true);

    for t in
      select tg.tgrelid::regclass as tbl, tg.tgname
        from pg_catalog.pg_trigger tg
       where tg.tgfoid = pg_catalog.to_regprocedure('public.touch_updated_at()')
         and not tg.tgisinternal
       order by tg.tgrelid::regclass::text
    loop
      -- profiles is keyed by id = the user's id; every other table by user_id.
      key_col := case when exists (
                   select 1 from pg_catalog.pg_attribute
                    where attrelid = t.tbl and attname = 'user_id' and not attisdropped)
                 then 'user_id' else 'id' end;

      execute pg_catalog.format(
        'update %s set updated_at = timestamptz ''2000-01-01 00:00:00+00'' where %I = $1',
        t.tbl, key_col) using alice;
      get diagnostics n = row_count;
      if n = 0 then
        raise exception 'ADV FAIL (%): updated 0 rows of % — seed it in advisor_hardening.sql §3',
          pass, t.tbl;
      end if;

      execute pg_catalog.format(
        'select pg_catalog.count(*) from %s where %I = $1 and updated_at is distinct from pg_catalog.now()',
        t.tbl, key_col) into bad using alice;
      if bad <> 0 then
        raise exception 'ADV FAIL (%): % row(s) of % did not get updated_at = now() from % (trigger %)',
          pass, bad, t.tbl, 'touch_updated_at', t.tgname;
      end if;

      tables_checked := tables_checked + 1;
    end loop;
  end loop;

  perform pg_catalog.set_config('search_path', original_path, true);

  if tables_checked = 0 then
    raise exception 'ADV FAIL: no table carries the touch_updated_at trigger';
  end if;
  raise notice 'ADV: touch_updated_at checked on % table(s) per pass', tables_checked / 2;
end $$;

-- 3A, continued. The browser's one indirect path: Alice deletes her own broker
-- connection (brokerService, under RLS), and the credential row goes with it by
-- the foreign key's ON DELETE CASCADE, which runs as the table owner.
select set_config('request.jwt.claim.sub', :'alice', true);
select set_config('request.jwt.claims',
  json_build_object('sub', :'alice', 'role', 'authenticated')::text, true);
set local role authenticated;

delete from public.broker_connections where id = :'alice_broker';

reset role;

select ('ADV FAIL: deleting the broker connection as alice left ' || count(*) ||
        ' credential row(s) behind')::uuid
from public.broker_credentials
where connection_id = :'alice_broker'
having count(*) <> 0;

-- 3C. Signup. On Supabase, GoTrue inserts into auth.users as
-- supabase_auth_admin, which after 0018 holds no EXECUTE on handle_new_user()
-- (it had it only through PUBLIC). Stood in for by `authenticated`, which also
-- holds none, given INSERT on auth.users for this transaction. Falls back to
-- the owning role, with a NOTICE, where that grant or auth.users' own RLS
-- refuses it.
do $$
begin
  grant insert on auth.users to authenticated;
  perform set_config('adv.signup_role', 'authenticated', true);
exception when insufficient_privilege then
  perform set_config('adv.signup_role', current_user, true);
  raise notice 'ADV NOTE: could not grant INSERT on auth.users to authenticated; 3C runs as % instead', current_user;
end $$;

select current_setting('adv.signup_role') as signup_role \gset
set local role :"signup_role";

select ('ADV FAIL: ' || current_user || ' holds EXECUTE on handle_new_user(); 3C would prove nothing')::uuid
where current_user = 'authenticated'
  and has_function_privilege('public.handle_new_user()', 'execute');

do $$
begin
  insert into auth.users (id, email, raw_user_meta_data)
  values ('33333333-3333-4333-8333-333333333333', 'adv-carol@fortaflow.invalid',
          '{"full_name": "Carol Danvers"}'::jsonb);
  perform set_config('adv.signup_done', 'yes', true);
exception when insufficient_privilege then
  perform set_config('adv.signup_done', 'no', true);
  raise notice 'ADV NOTE: % may not insert into auth.users here (%); retrying as the owning role',
    current_user, sqlerrm;
end $$;

reset role;

insert into auth.users (id, email, raw_user_meta_data)
select :'carol', 'adv-carol@fortaflow.invalid', '{"full_name": "Carol Danvers"}'::jsonb
where current_setting('adv.signup_done') = 'no';

-- handle_new_user() catches its own errors and only WARNs (0002), so the
-- profile row is the only proof it ran — and ran to completion.
select ('ADV FAIL: signup created ' || count(*) || ' profile(s) for carol, expected 1')::uuid
from public.profiles
where id = :'carol'
having count(*) <> 1;

select ('ADV FAIL: signup profile is ' || name || ' / ' || initials || ', expected Carol Danvers / CD')::uuid
from public.profiles
where id = :'carol' and (name <> 'Carol Danvers' or initials <> 'CD');

-- Direct calls. Before 0018 these were refused too, but by "trigger functions
-- can only be called as triggers" — the return type, not the privilege — which
-- is exactly the difference the advisor could not see.
select set_config('request.jwt.claim.sub', '', true);
select set_config('request.jwt.claims', json_build_object('role', 'anon')::text, true);
set local role anon;
do $$
begin
  perform pg_temp.expect_denied('anon calls handle_new_user()',
    'select public.handle_new_user()', 'permission denied for function handle_new_user');
end $$;
reset role;

select set_config('request.jwt.claim.sub', :'alice', true);
select set_config('request.jwt.claims',
  json_build_object('sub', :'alice', 'role', 'authenticated')::text, true);
set local role authenticated;
do $$
begin
  perform pg_temp.expect_denied('authenticated calls handle_new_user()',
    'select public.handle_new_user()', 'permission denied for function handle_new_user');
end $$;
reset role;

-- 3D. rls_auto_enable(): absent and present.
select to_regprocedure('public.rls_auto_enable()') is not null as adv_rls_fn_at_start \gset

\if :adv_rls_fn_at_start
\echo 'ADV D: rls_auto_enable() exists here (production, or 0020 applied); checking 0018''s revokes hold.'
\else
\echo 'ADV D: rls_auto_enable() is absent (before 0020); checking 0018 is a no-op, then the present case.'

-- Absent: 0018 left no trace, and applying it again still leaves none.
select ('ADV FAIL: an event trigger named ensure_rls exists without rls_auto_enable(), calling ' ||
        evtfoid::regprocedure::text)::uuid
from pg_event_trigger where evtname = 'ensure_rls';

\ir ../../supabase/migrations/0018_advisor_hardening.sql

select ('ADV FAIL: applying 0018 with rls_auto_enable() absent created ' || what)::uuid
from (values ('the function', to_regprocedure('public.rls_auto_enable()') is not null),
             ('an ensure_rls event trigger',
              exists (select 1 from pg_event_trigger where evtname = 'ensure_rls'))) x(what, created)
where created;

-- Present: production's function and trigger, created here, exactly as
-- production has them (body from pg_get_functiondef, read-only, 2026-11-18).
-- Born with EXECUTE for PUBLIC and, through the platform default privileges,
-- for anon and authenticated — the state 0018 finds on production.
create function public.rls_auto_enable()
returns event_trigger
language plpgsql
security definer
set search_path = pg_catalog
as $function$
DECLARE
  cmd record;
BEGIN
  FOR cmd IN
    SELECT *
    FROM pg_event_trigger_ddl_commands()
    WHERE command_tag IN ('CREATE TABLE', 'CREATE TABLE AS', 'SELECT INTO')
      AND object_type IN ('table','partitioned table')
  LOOP
     IF cmd.schema_name IS NOT NULL AND cmd.schema_name IN ('public') AND cmd.schema_name NOT IN ('pg_catalog','information_schema') AND cmd.schema_name NOT LIKE 'pg_toast%' AND cmd.schema_name NOT LIKE 'pg_temp%' THEN
      BEGIN
        EXECUTE format('alter table if exists %s enable row level security', cmd.object_identity);
        RAISE LOG 'rls_auto_enable: enabled RLS on %', cmd.object_identity;
      EXCEPTION
        WHEN OTHERS THEN
          RAISE LOG 'rls_auto_enable: failed to enable RLS on %', cmd.object_identity;
      END;
     ELSE
        RAISE LOG 'rls_auto_enable: skip % (either system schema or not in enforced list: %.)', cmd.object_identity, cmd.schema_name;
     END IF;
  END LOOP;
END;
$function$;

create event trigger ensure_rls
  on ddl_command_end
  when tag in ('CREATE TABLE', 'CREATE TABLE AS', 'SELECT INTO')
  execute function public.rls_auto_enable();

select ('ADV FAIL: the local copy of rls_auto_enable() differs from production''s body (md5 ' ||
        md5(prosrc) || ')')::uuid
from pg_proc
where oid = 'public.rls_auto_enable()'::regprocedure
  and md5(prosrc) <> '99be20677b456ea8d3be47bdd44fb369';

-- So that the re-run below has something to revoke; otherwise it proves nothing.
select ('ADV FAIL: before 0018, ' || r.rolname || ' cannot EXECUTE the fresh copy; the setup is wrong')::uuid
from (values ('anon'), ('authenticated')) r(rolname)
where not has_function_privilege(r.rolname, 'public.rls_auto_enable()', 'execute');

\ir ../../supabase/migrations/0018_advisor_hardening.sql
\endif

-- Both cases from here: the revoke applied, nothing else about the function or
-- trigger changed.
select ('ADV FAIL: ' || e.rolname || ' ' || case when e.expected then 'lacks' else 'holds' end ||
        ' EXECUTE on rls_auto_enable()')::uuid
from (values ('anon', false), ('authenticated', false)) e(rolname, expected)
where has_function_privilege(e.rolname, 'public.rls_auto_enable()', 'execute') is distinct from e.expected;

select ('ADV FAIL: PUBLIC holds EXECUTE on ' || p.oid::regprocedure::text)::uuid
from pg_proc p
where p.oid = 'public.rls_auto_enable()'::regprocedure
  and exists (select 1 from aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
               where a.grantee = 0 and a.privilege_type = 'EXECUTE');

select ('ADV FAIL: rls_auto_enable() is ' ||
        case when prosecdef then 'SECURITY DEFINER' else 'SECURITY INVOKER' end ||
        ' with ' || coalesce(proconfig::text, 'no settings') || '; 0018 must not change it')::uuid
from pg_proc
where oid = 'public.rls_auto_enable()'::regprocedure
  and (not prosecdef or proconfig is distinct from array['search_path=pg_catalog']);

select ('ADV FAIL: ' || n || ' event trigger(s) call rls_auto_enable(), expected exactly 1')::uuid
from (select count(*) as n from pg_event_trigger
       where evtfoid = 'public.rls_auto_enable()'::regprocedure) c
where n <> 1;

-- The trigger still fires: every tag it listens for, and a partitioned table,
-- created by the owning role ...
create table public.adv_probe_plain (id int);
create table public.adv_probe_as as select 1 as id;
select 1 as id into public.adv_probe_into;
create table public.adv_probe_parted (id int) partition by range (id);
create temporary table adv_probe_temp (id int);

select ('ADV FAIL: ' || c.oid::regclass::text || ' was created with RLS off — ensure_rls did not fire')::uuid
from pg_class c
where c.oid in ('public.adv_probe_plain'::regclass, 'public.adv_probe_as'::regclass,
                'public.adv_probe_into'::regclass, 'public.adv_probe_parted'::regclass)
  and not c.relrowsecurity;

select ('ADV FAIL: temporary table ' || c.oid::regclass::text || ' got RLS; ensure_rls reached outside public')::uuid
from pg_class c
where c.oid = 'pg_temp.adv_probe_temp'::regclass and c.relrowsecurity;

-- ... and by `authenticated`, which holds no EXECUTE on the function: event
-- triggers fire regardless of the DDL author's EXECUTE. Needs CREATE on schema
-- public for this transaction; falls back to the owning role with a NOTICE.
do $$
begin
  grant create on schema public to authenticated;
  perform set_config('adv.ddl_role', 'authenticated', true);
exception when insufficient_privilege then
  perform set_config('adv.ddl_role', current_user, true);
  raise notice 'ADV NOTE: could not grant CREATE on public to authenticated; 3D runs as % instead', current_user;
end $$;

select current_setting('adv.ddl_role') as ddl_role \gset
set local role :"ddl_role";

select ('ADV FAIL: ' || current_user || ' holds EXECUTE on rls_auto_enable(); 3D would prove nothing')::uuid
where current_user = 'authenticated'
  and has_function_privilege('public.rls_auto_enable()', 'execute');

create table public.adv_probe_by_api_role (id int);

reset role;

select ('ADV FAIL: a table created by ' || pg_get_userbyid(c.relowner) || ' came out with RLS off')::uuid
from pg_class c
where c.oid = 'public.adv_probe_by_api_role'::regclass and not c.relrowsecurity;

-- Direct calls are refused by the privilege, not by the return type.
select set_config('request.jwt.claim.sub', '', true);
select set_config('request.jwt.claims', json_build_object('role', 'anon')::text, true);
set local role anon;
do $$
begin
  perform pg_temp.expect_denied('anon calls rls_auto_enable()',
    'select public.rls_auto_enable()', 'permission denied for function rls_auto_enable');
end $$;
reset role;

\echo 'Advisor hardening tests passed: broker_credentials refuses anon and authenticated'
\echo 'at table and column level and still serves service_role and the cascade;'
\echo 'touch_updated_at pinned and working on every table, also under a hostile'
\echo 'search_path; signup works without EXECUTE on handle_new_user; rls_auto_enable'
\echo 'untouched where absent, revoked where present, and its trigger still fires.'
\echo 'Nothing was left behind; the transaction rolls back.'

rollback;
