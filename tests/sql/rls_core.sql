-- ===========================================================================
-- RLS boundary tests for the core trading tables: strategies and their versions,
-- backtests and everything hanging off them, the journal and its images, alerts,
-- adherence, the legacy broker tables, profiles, and the journal-image storage policies.
--
-- WHY THIS FILE EXISTS
-- `tests/sql/rls.sql` covers the integrations tables (provider_* and connector_*)
-- and nothing else. Every table a trader creates by hand — a strategy, a backtest,
-- a journal entry — had RLS enabled and an `own rows` policy, but no executed test
-- proving that policy stops one trader reading or writing another's rows. This is
-- that test, written in the same shape as `rls.sql` so the two read together.
--
-- WHAT IT ASSERTS
--   1. As each tenant, every core table returns that tenant's rows and none of the
--      other's (confidentiality, per table, both directions).
--   2. A write that names the other tenant as owner is refused (RLS `with check`).
--   3. An update or delete aimed at the other tenant's row touches nothing.
--   4. The journal-image storage policies scope every operation to the caller's own
--      `<uid>/` prefix, for `authenticated` only, on a private bucket. This is read from
--      the catalogue: the test never writes to `storage.objects`. Supabase's Storage
--      schema is managed by the Storage API (uploads, moves, deletes go through it, not
--      SQL), so object behaviour is tested over HTTP in
--      tests/integration/storage-ownership.test.ts.
--   5. `save_strategy_version` cannot bump another tenant's strategy.
--   6. The unauthenticated (`anon`) path sees nothing at all.
--
-- WHAT IT DOES NOT ASSERT
-- Referential ownership across tables — whether a tenant can create a row of their
-- own that *points at* another tenant's parent. That is a data-integrity question,
-- not a confidentiality one (the parent stays invisible), and it is enforced by the
-- composite (id, user_id) foreign keys from 0009 and 0016. It is asserted in
-- `tests/sql/parent_ownership.sql`, not here.
--
-- HOW TO RUN IT
-- Same as rls.sql: against a staging project, or any Postgres carrying the Supabase
-- `auth`/`storage` objects and roles, with ON_ERROR_STOP so a failure is an exit code:
--
--   psql "$STAGING_DATABASE_URL" -v ON_ERROR_STOP=1 -f tests/sql/rls_core.sql
--
-- Everything runs inside one transaction and ends in ROLLBACK, so it leaves nothing
-- behind. Assertions fail by the same device rls.sql uses: a guarded select whose
-- projection is an invalid uuid cast, reached only when the check has failed.
-- ===========================================================================

begin;

-- The same tenant ids rls.sql and tests/support/repo.ts use.
\set alice '11111111-1111-4111-8111-111111111111'
\set bob   '22222222-2222-4222-8222-222222222222'

-- ---------------------------------------------------------------------------
-- SEED (as the owning role, which bypasses RLS)
-- ---------------------------------------------------------------------------

insert into auth.users (id, email)
values (:'alice', 'alice@rls-core.test'),
       (:'bob',   'bob@rls-core.test')
on conflict (id) do nothing;

-- handle_new_user() normally creates the profile; insert defensively in case the
-- target project's trigger is absent, so the profile assertions still mean something.
insert into public.profiles (id, email)
values (:'alice', 'alice@rls-core.test'), (:'bob', 'bob@rls-core.test')
on conflict (id) do nothing;

insert into public.strategies (id, user_id, name, timeframe)
values ('a0000000-0000-4000-8000-000000000001', :'alice', 'Alice strategy', 'H1'),
       ('b0000000-0000-4000-8000-000000000001', :'bob',   'Bob strategy',   'H1');

-- Version rows are labelled '1.0': saved versions never carry a leading "v" (the app
-- has always written '1.0', and 0023 makes it a constraint). Only strategies.version and
-- backtests.strategy_version may still hold the 0001 default 'v1.0'.
insert into public.strategy_versions (id, strategy_id, user_id, version, definition)
values ('a0000000-0000-4000-8000-000000000002', 'a0000000-0000-4000-8000-000000000001',
        :'alice', '1.0', '{}'::jsonb),
       ('b0000000-0000-4000-8000-000000000002', 'b0000000-0000-4000-8000-000000000001',
        :'bob',   '1.0', '{}'::jsonb);

insert into public.backtests
  (id, user_id, strategy_id, instrument, timeframe, period_start, period_end)
values ('a0000000-0000-4000-8000-000000000003', :'alice',
        'a0000000-0000-4000-8000-000000000001', 'EURUSD', 'H1', '2025-01-01', '2025-06-30'),
       ('b0000000-0000-4000-8000-000000000003', :'bob',
        'b0000000-0000-4000-8000-000000000001', 'EURUSD', 'H1', '2025-01-01', '2025-06-30');

insert into public.backtest_trades
  (id, backtest_id, user_id, direction, entry_price, exit_price, instrument, pnl,
   r_multiple, session, traded_at)
values ('a0000000-0000-4000-8000-000000000004', 'a0000000-0000-4000-8000-000000000003',
        :'alice', 'long', 1.1, 1.2, 'EURUSD', 100, 1, 'London', now()),
       ('b0000000-0000-4000-8000-000000000004', 'b0000000-0000-4000-8000-000000000003',
        :'bob',   'long', 1.1, 1.2, 'EURUSD', 100, 1, 'London', now());

insert into public.stress_tests (id, backtest_id, user_id)
values ('a0000000-0000-4000-8000-000000000005', 'a0000000-0000-4000-8000-000000000003', :'alice'),
       ('b0000000-0000-4000-8000-000000000005', 'b0000000-0000-4000-8000-000000000003', :'bob');

insert into public.journal_entries
  (id, user_id, direction, entry_price, exit_price, instrument, outcome, session, traded_at)
values ('a0000000-0000-4000-8000-000000000006', :'alice', 'long', 1.1, 1.2, 'EURUSD',
        'win', 'London', now()),
       ('b0000000-0000-4000-8000-000000000006', :'bob',   'long', 1.1, 1.2, 'EURUSD',
        'win', 'London', now());

insert into public.journal_entry_images
  (id, entry_id, user_id, storage_path, content_type, byte_size)
values ('a0000000-0000-4000-8000-000000000007', 'a0000000-0000-4000-8000-000000000006',
        :'alice', :'alice' || '/a0000000-0000-4000-8000-000000000006/chart.png', 'image/png', 1024),
       ('b0000000-0000-4000-8000-000000000007', 'b0000000-0000-4000-8000-000000000006',
        :'bob',   :'bob'   || '/b0000000-0000-4000-8000-000000000006/chart.png', 'image/png', 1024);

-- Keyed by entry_id: one adherence record per journal entry.
insert into public.trade_adherence (entry_id, user_id)
values ('a0000000-0000-4000-8000-000000000006', :'alice'),
       ('b0000000-0000-4000-8000-000000000006', :'bob');

insert into public.adherence_violations (id, entry_id, user_id, category, type)
values ('a0000000-0000-4000-8000-000000000009', 'a0000000-0000-4000-8000-000000000006',
        :'alice', 'risk', 'oversized'),
       ('b0000000-0000-4000-8000-000000000009', 'b0000000-0000-4000-8000-000000000006',
        :'bob',   'risk', 'oversized');

insert into public.alerts (id, user_id, name, instrument, timeframe)
values ('a0000000-0000-4000-8000-00000000000a', :'alice', 'Alice alert', 'EURUSD', 'H1'),
       ('b0000000-0000-4000-8000-00000000000a', :'bob',   'Bob alert',   'EURUSD', 'H1');

insert into public.broker_connections (id, user_id, platform, account_login)
values ('a0000000-0000-4000-8000-00000000000b', :'alice', 'mt5', '1001'),
       ('b0000000-0000-4000-8000-00000000000b', :'bob',   'mt5', '2002');

-- Keyed by connection_id: one credential row per broker connection.
insert into public.broker_credentials (connection_id, user_id)
values ('a0000000-0000-4000-8000-00000000000b', :'alice'),
       ('b0000000-0000-4000-8000-00000000000b', :'bob');

insert into public.broker_trades (id, connection_id, user_id, external_id, closed_at)
values ('a0000000-0000-4000-8000-00000000000d', 'a0000000-0000-4000-8000-00000000000b',
        :'alice', 'A-1', now()),
       ('b0000000-0000-4000-8000-00000000000d', 'b0000000-0000-4000-8000-00000000000b',
        :'bob',   'B-1', now());

-- Read by the plpgsql blocks below, which cannot see psql variables.
select set_config('fortaflow.alice', :'alice', true);
select set_config('fortaflow.bob', :'bob', true);

-- A view of every core table's (table, owner) pairs, built once so each tenant pass
-- reads the same list and a table cannot be checked as one tenant but forgotten as
-- the other. Created as the owning role; queried below under the tenant's role, where
-- RLS on each underlying table still applies because the view is security_invoker.
create temporary view core_rows with (security_invoker = true) as
  select 'profiles'::text as tbl, id as uid from public.profiles
  union all select 'strategies', user_id from public.strategies
  union all select 'strategy_versions', user_id from public.strategy_versions
  union all select 'backtests', user_id from public.backtests
  union all select 'backtest_trades', user_id from public.backtest_trades
  union all select 'stress_tests', user_id from public.stress_tests
  union all select 'journal_entries', user_id from public.journal_entries
  union all select 'journal_entry_images', user_id from public.journal_entry_images
  union all select 'trade_adherence', user_id from public.trade_adherence
  union all select 'adherence_violations', user_id from public.adherence_violations
  union all select 'alerts', user_id from public.alerts
  union all select 'broker_connections', user_id from public.broker_connections
  union all select 'broker_trades', user_id from public.broker_trades;
grant select on core_rows to authenticated, anon;

-- The tables that must show the caller exactly one row of their own. broker_credentials
-- is deliberately absent: it has RLS enabled and no policy, so it must show nothing to
-- anyone (asserted separately below).
create temporary table expected_tables (tbl text primary key);
insert into expected_tables values
  ('profiles'), ('strategies'), ('strategy_versions'), ('backtests'), ('backtest_trades'),
  ('stress_tests'), ('journal_entries'), ('journal_entry_images'), ('trade_adherence'),
  ('adherence_violations'), ('alerts'), ('broker_connections'), ('broker_trades');
grant select on expected_tables to authenticated, anon;

-- ---------------------------------------------------------------------------
-- AS ALICE
-- ---------------------------------------------------------------------------

select set_config('request.jwt.claim.sub', :'alice', true);
select set_config('request.jwt.claims',
  json_build_object('sub', :'alice', 'role', 'authenticated')::text, true);
set local role authenticated;

select ('RLS FAIL: the harness is not authenticated as alice; auth.uid() is ' ||
  coalesce(auth.uid()::text, 'null'))::uuid
where auth.uid() is distinct from :'alice'::uuid;

-- 1. Confidentiality: no foreign row in any core table.
select ('RLS FAIL (alice): ' || tbl || ' exposes ' || count(*) || ' row(s) owned by someone else')::uuid
from core_rows where uid is distinct from auth.uid()
group by tbl;

-- 1b. And every table still returns her own row; a table returning nothing at all
-- would pass the check above vacuously.
select ('RLS FAIL (alice): ' || e.tbl || ' returned ' || count(c.tbl) || ' own row(s), expected 1')::uuid
from expected_tables e left join core_rows c on c.tbl = e.tbl and c.uid = auth.uid()
group by e.tbl having count(c.tbl) <> 1;

-- broker_credentials: RLS on, no policy — nobody but the service role sees it.
-- Before 0018 the read is allowed and RLS filters it to zero rows; from 0018 on
-- authenticated holds no privilege on the table and the read is refused outright
-- (tests/sql/advisor_hardening.sql asserts which). Either is a pass here; a
-- visible row is the failure.
do $$
declare
  n bigint;
begin
  select count(*) into n from public.broker_credentials;
  if n <> 0 then
    raise exception 'RLS FAIL (alice): broker_credentials is readable; returned % row(s)', n;
  end if;
exception when insufficient_privilege then
  null;
end $$;

-- 2 and 3. Write boundaries. Each statement must either be refused outright by a
-- `with check` (an exception, caught here) or touch zero rows (update/delete aimed
-- at an invisible row). Anything else is a failure.
do $$
declare
  bob uuid := current_setting('fortaflow.bob')::uuid;
  n integer;
  refused boolean;
begin
  -- Insert a strategy claiming Bob as owner.
  begin
    insert into public.strategies (user_id, name, timeframe) values (bob, 'planted', 'H1');
    refused := false;
  exception when insufficient_privilege then refused := true;
  end;
  if not refused then raise exception 'RLS FAIL (alice): inserted a strategy owned by bob'; end if;

  -- Insert a journal entry claiming Bob as owner.
  begin
    insert into public.journal_entries
      (user_id, direction, entry_price, exit_price, instrument, outcome, session, traded_at)
    values (bob, 'long', 1, 1, 'EURUSD', 'win', 'London', now());
    refused := false;
  exception when insufficient_privilege then refused := true;
  end;
  if not refused then raise exception 'RLS FAIL (alice): inserted a journal entry owned by bob'; end if;

  -- Re-own her own strategy to Bob (with check must refuse the new row).
  begin
    update public.strategies set user_id = bob
    where id = 'a0000000-0000-4000-8000-000000000001';
    refused := false;
  exception when insufficient_privilege then refused := true;
  end;
  if not refused then raise exception 'RLS FAIL (alice): moved her strategy into bob''s tenancy'; end if;

  -- Update and delete aimed at Bob's rows: invisible, so zero rows affected.
  update public.strategies set name = 'hijacked' where id = 'b0000000-0000-4000-8000-000000000001';
  get diagnostics n = row_count;
  if n <> 0 then raise exception 'RLS FAIL (alice): updated % of bob''s strategies', n; end if;

  update public.profiles set email = 'hijacked@x.test' where id = bob;
  get diagnostics n = row_count;
  if n <> 0 then raise exception 'RLS FAIL (alice): updated bob''s profile'; end if;

  delete from public.backtests where id = 'b0000000-0000-4000-8000-000000000003';
  get diagnostics n = row_count;
  if n <> 0 then raise exception 'RLS FAIL (alice): deleted % of bob''s backtests', n; end if;

  delete from public.journal_entries where id = 'b0000000-0000-4000-8000-000000000006';
  get diagnostics n = row_count;
  if n <> 0 then raise exception 'RLS FAIL (alice): deleted % of bob''s journal entries', n; end if;

  -- 4. Storage policies (catalogue only; no object is written). Every journal-images
  -- policy is for `authenticated` and compares the first folder of the object name with
  -- auth.uid(); none is granted to anon or public.
  select count(*) into n from pg_policies
   where schemaname = 'storage' and tablename = 'objects'
     and coalesce(qual, '') || coalesce(with_check, '') like '%journal-images%'
     and coalesce(qual, '') || coalesce(with_check, '') like '%foldername%'
     and coalesce(qual, '') || coalesce(with_check, '') like '%auth.uid()%'
     and roles = array['authenticated']::name[];
  if n <> 4 then raise exception 'RLS FAIL: % of 4 journal-images policies are owner-folder scoped', n; end if;
  if exists (select 1 from pg_policies
              where schemaname = 'storage' and tablename = 'objects'
                and coalesce(qual, '') || coalesce(with_check, '') like '%journal-images%'
                and ('anon' = any (roles) or 'public' = any (roles))) then
    raise exception 'RLS FAIL: a journal-images policy is granted to anon or public';
  end if;
  -- Bucket privacy is checked as the owner role in tests/sql/staging_two_tenant_probe.sql:
  -- read here, under `authenticated`, RLS on storage.buckets could hide the row and make
  -- the check pass without testing anything.

  -- 5. save_strategy_version on Bob's strategy must not succeed.
  begin
    perform public.save_strategy_version(
      'b0000000-0000-4000-8000-000000000001'::uuid, '{"name":"hijacked"}'::jsonb, 'planted');
    refused := false;
  exception when others then refused := true;
  end;
  if not refused then raise exception 'RLS FAIL (alice): save_strategy_version bumped bob''s strategy'; end if;
end $$;

-- ---------------------------------------------------------------------------
-- AS BOB — the same confidentiality checks, in the other direction. Bob's rows must
-- all still be intact, which also proves Alice's update/delete attempts above did
-- nothing.
-- ---------------------------------------------------------------------------

reset role;
select set_config('request.jwt.claim.sub', :'bob', true);
select set_config('request.jwt.claims',
  json_build_object('sub', :'bob', 'role', 'authenticated')::text, true);
set local role authenticated;

select ('RLS FAIL: the harness is not authenticated as bob; auth.uid() is ' ||
  coalesce(auth.uid()::text, 'null'))::uuid
where auth.uid() is distinct from :'bob'::uuid;

select ('RLS FAIL (bob): ' || tbl || ' exposes ' || count(*) || ' row(s) owned by someone else')::uuid
from core_rows where uid is distinct from auth.uid()
group by tbl;

select ('RLS FAIL (bob): ' || e.tbl || ' returned ' || count(c.tbl) || ' own row(s), expected 1')::uuid
from expected_tables e left join core_rows c on c.tbl = e.tbl and c.uid = auth.uid()
group by e.tbl having count(c.tbl) <> 1;

select ('RLS FAIL (bob): his strategy was renamed to ' || name)::uuid
from public.strategies where id = 'b0000000-0000-4000-8000-000000000001' and name <> 'Bob strategy';

select ('RLS FAIL (bob): his profile email was changed to ' || email)::uuid
from public.profiles where id = auth.uid() and email <> 'bob@rls-core.test';

-- ---------------------------------------------------------------------------
-- AS ANON — the publishable key with no session sees nothing in any core table.
-- ---------------------------------------------------------------------------

reset role;
select set_config('request.jwt.claim.sub', '', true);
select set_config('request.jwt.claims', json_build_object('role', 'anon')::text, true);
set local role anon;

select ('RLS FAIL (anon): ' || tbl || ' exposes ' || count(*) || ' row(s)')::uuid
from core_rows group by tbl;

reset role;

\echo 'Core RLS boundary tests passed. Every core table, both tenants, write and update/delete'
\echo 'boundaries, journal-image storage, save_strategy_version and the anonymous path.'
\echo 'Nothing was left behind; the transaction rolls back.'

rollback;
