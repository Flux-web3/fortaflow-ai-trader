-- ===========================================================================
-- RLS boundary tests for the integrations tables. Requirement §11, verbatim:
--
--   "A user must never be able to access another user's connections, accounts,
--    trades, balances, positions, credentials, synchronization data. Test these
--    boundaries explicitly."
--
-- WHY THIS IS SQL AND NOT A bun TEST
-- RLS is enforced by Postgres, not by TypeScript. `tests/support/repo.ts` can
-- prove the *engine* always scopes its queries, and `tests/security/tenancy.test.ts`
-- does exactly that — but it cannot prove a policy exists, because the policy is
-- not in the TypeScript. The two halves catch different bugs and neither
-- substitutes for the other:
--
--   this file            a missing or wrong `create policy`, which lets the
--                        browser read another trader's rows with the publishable
--                        key and no Edge Function involved at all
--   tenancy.test.ts      a missing `.eq("user_id", ...)` on a service-role query,
--                        which RLS cannot catch because the service role bypasses
--                        it by design
--
-- HOW TO RUN IT
-- Docker is not installed on the development machine, so this is not part of
-- `bun test`. It is run by hand against a staging project:
--
--   psql "$STAGING_DATABASE_URL" -v ON_ERROR_STOP=1 -f tests/sql/rls.sql
--
-- `ON_ERROR_STOP=1` matters: without it psql prints the failure and carries on to
-- the rollback, and the exit code is still 0. With it, a broken policy fails the
-- command, which is what makes this usable from CI once a database is available.
--
-- IT LEAVES NOTHING BEHIND
-- Everything runs inside one transaction that ends in `rollback`. The two test
-- users, their connections and every seeded row disappear. Nothing here is safe
-- to run against production even so — it writes before it rolls back, and a
-- connection dropped mid-run would leave the transaction to be cleaned up by the
-- server rather than by us.
--
-- WHAT A PASS MEANS
-- Every assertion is a `raise exception`, so silence is success and the run ends
-- with one NOTICE per section. A pass means: as Alice, every table shows Alice's
-- rows and only Alice's; as Bob, likewise; `provider_credentials` shows nothing
-- to either of them; and Alice cannot write a row that claims to be Bob's.
-- ===========================================================================

begin;

-- The same four uuids `seedTwoTenants()` uses in tests/support/repo.ts, on
-- purpose. When a boundary test fails in one layer, the ids in the other layer's
-- output are the same ids, and the two failures can be read together.
\set alice '11111111-1111-4111-8111-111111111111'
\set bob   '22222222-2222-4222-8222-222222222222'
\set alice_conn 'aaaaaaaa-0000-4000-8000-000000000001'
\set bob_conn   'bbbbbbbb-0000-4000-8000-000000000002'

-- Two throwaway users. `auth.users` needs only these two columns on Supabase;
-- if a future release adds a NOT NULL without a default this insert is where the
-- run fails, and the fix is to add the column here rather than to skip the test.
insert into auth.users (id, email)
values (:'alice', 'rls-alice@fortaflow.invalid'),
       (:'bob',   'rls-bob@fortaflow.invalid')
on conflict (id) do nothing;

-- ---------------------------------------------------------------------------
-- Seed. Runs as the migration role, so RLS is bypassed here and both tenants get
-- exactly one row in every table. One row each is the whole design of this file:
-- every assertion below is `= 1`, so a policy that leaks shows up as 2 and a
-- policy that over-blocks shows up as 0, and the two failures are distinguishable
-- from each other. A count of 3 versus 4 would not be.
-- ---------------------------------------------------------------------------

insert into public.provider_connections (id, user_id, provider_id, label, status)
values (:'alice_conn', :'alice', 'binance', 'Alice Binance', 'connected'),
       (:'bob_conn',   :'bob',   'binance', 'Bob Binance',   'connected');

-- A real-shaped sealed credential: 12 lower-case hex for key_version, because the
-- check constraint in 0008 enforces fingerprint()'s exact output format.
insert into public.provider_credentials (connection_id, user_id, ciphertext, iv, key_version)
values (:'alice_conn', :'alice', 'YWxpY2UtY2lwaGVydGV4dA==', 'MTIzNDU2Nzg5MDEy', 'a1b2c3d4e5f6'),
       (:'bob_conn',   :'bob',   'Ym9iLWNpcGhlcnRleHQ=',     'MjEwOTg3NjU0MzIx', 'a1b2c3d4e5f6');

insert into public.provider_accounts (id, user_id, connection_id, external_id, label)
values ('aaaaaaaa-0000-4000-8000-0000000000a1', :'alice', :'alice_conn', 'alice-spot', 'Spot'),
       ('bbbbbbbb-0000-4000-8000-0000000000b1', :'bob',   :'bob_conn',   'bob-spot',   'Spot');

-- The five data tables the requirement names, plus instruments and orders, which
-- carry the same user_id and would be the same bug if their policy were missing.
insert into public.provider_instruments (user_id, account_id, provider_symbol)
values (:'alice', 'aaaaaaaa-0000-4000-8000-0000000000a1', 'BTCUSDT'),
       (:'bob',   'bbbbbbbb-0000-4000-8000-0000000000b1', 'BTCUSDT');

insert into public.provider_orders (user_id, account_id, external_id, provider_symbol, side)
values (:'alice', 'aaaaaaaa-0000-4000-8000-0000000000a1', 'alice-order-1', 'BTCUSDT', 'buy'),
       (:'bob',   'bbbbbbbb-0000-4000-8000-0000000000b1', 'bob-order-1',   'BTCUSDT', 'buy');

insert into public.provider_executions (user_id, account_id, external_id, provider_symbol, side)
values (:'alice', 'aaaaaaaa-0000-4000-8000-0000000000a1', 'alice-fill-1', 'BTCUSDT', 'buy'),
       (:'bob',   'bbbbbbbb-0000-4000-8000-0000000000b1', 'bob-fill-1',   'BTCUSDT', 'buy');

insert into public.provider_positions (user_id, account_id, provider_symbol, side)
values (:'alice', 'aaaaaaaa-0000-4000-8000-0000000000a1', 'BTCUSDT', 'long'),
       (:'bob',   'bbbbbbbb-0000-4000-8000-0000000000b1', 'BTCUSDT', 'long');

insert into public.provider_balances (user_id, account_id, asset)
values (:'alice', 'aaaaaaaa-0000-4000-8000-0000000000a1', 'USDT'),
       (:'bob',   'bbbbbbbb-0000-4000-8000-0000000000b1', 'USDT');

insert into public.provider_transactions (user_id, account_id, kind, external_id)
values (:'alice', 'aaaaaaaa-0000-4000-8000-0000000000a1', 'deposit', 'alice-tx-1'),
       (:'bob',   'bbbbbbbb-0000-4000-8000-0000000000b1', 'deposit', 'bob-tx-1');

-- Synchronization data, which §11 names explicitly and which is the pair most
-- likely to be forgotten: a cursor leaks how far back a trader's history goes and
-- a job row leaks that they are connected to a venue at all.
insert into public.provider_sync_cursors (user_id, account_id, capability, "cursor")
values (:'alice', 'aaaaaaaa-0000-4000-8000-0000000000a1', 'executions', '1700000000000'),
       (:'bob',   'bbbbbbbb-0000-4000-8000-0000000000b1', 'executions', '1700000000000');

-- `scope`, not `capability`: a job covers a set of capabilities in one pass, which is
-- why the column is `text[]`. Getting this wrong is why the seed is written out in
-- full rather than generated — a column that does not exist fails here, loudly, at
-- the top of the run, rather than making an assertion below quietly count zero rows.
insert into public.provider_sync_jobs (user_id, connection_id, account_id, scope)
values (:'alice', :'alice_conn', 'aaaaaaaa-0000-4000-8000-0000000000a1', '{executions}'),
       (:'bob',   :'bob_conn',   'bbbbbbbb-0000-4000-8000-0000000000b1', '{executions}');

-- Bob's id, stashed where a `do` block can read it. psql expands `:'bob'` everywhere
-- except inside a quoted literal, and a dollar-quoted plpgsql body counts as one — so the
-- write-boundary section below reads the id back out of a transaction-local GUC instead of
-- hard-coding a second copy of it that could drift from the `\set` above.
select set_config('fortaflow.bob', :'bob', true);

-- ---------------------------------------------------------------------------
-- HOW AN ASSERTION FAILS HERE
--
-- plpgsql's `raise` is not available in a plain statement, and wrapping every check in a
-- `do` block would cost the psql variables (see the note above). So a check is written as
-- a select whose *projection* is a deliberately invalid cast, guarded so that it is only
-- ever reached when the check has already failed:
--
--   select ('RLS FAIL: ...' || count(*))::uuid from t having count(*) <> 1;
--
-- Postgres evaluates the target list after `having`/`where`, so on a pass the row is
-- filtered out and the cast never runs. On a failure the row survives and the cast raises
--
--   ERROR:  invalid input syntax for type uuid: "RLS FAIL: ..."
--
-- which carries the whole message, is a real error for `ON_ERROR_STOP=1` to stop on, and
-- needs no privileges beyond select. The "invalid input syntax" wrapper is noise; the text
-- inside the quotes is the assertion talking.
-- ---------------------------------------------------------------------------

-- ---------------------------------------------------------------------------
-- AS ALICE
--
-- `set local role` drops us to the role a browser request runs as, which is what makes
-- the policies apply at all: the seeding role above owns these tables and bypasses RLS,
-- so every assertion in this file is worthless unless the role change took effect. The
-- harness check immediately below is what proves it did.
-- ---------------------------------------------------------------------------

-- Both spellings, because `auth.uid()` has read the claim from two different places
-- across Supabase releases: the flat `request.jwt.claim.sub` GUC and the `sub` key of the
-- `request.jwt.claims` JSON. Setting both is harmless and means this file does not depend
-- on which release the staging project is on.
select set_config('request.jwt.claim.sub', :'alice', true);
select set_config(
  'request.jwt.claims',
  json_build_object('sub', :'alice', 'role', 'authenticated')::text,
  true
);
set local role authenticated;

-- If this fires, nothing below it means anything: an unauthenticated `auth.uid()` is null,
-- every policy comparison is null, and every table would read as empty — which would look
-- like a pass in a suite that only checked for absent rows.
select ('RLS FAIL: the harness is not authenticated as alice; auth.uid() is ' ||
  coalesce(auth.uid()::text, 'null'))::uuid
where auth.uid() is distinct from :'alice'::uuid;

-- Every table §11 names, in one assertion, checked against a fixed list of table names
-- rather than against whatever the query happens to return. That is the point of the
-- `expected` values list: a table the policy over-blocks returns no rows at all, so a
-- `group by` over the visible rows would drop it silently and the check would pass by
-- looking at nothing. Left-joining the counts onto the expected list keeps a zero visible.
--
-- Three distinguishable outcomes, which is why one row per tenant was seeded:
--   visible = 1, foreign = 0   correct
--   visible = 2, foreign = 1   the policy leaks the other tenant's row
--   visible = 0                the policy blocks the owner's own row
--   visible = 1, foreign = 1   the comparison is inverted: only the other tenant is shown
with expected(t) as (values
  ('provider_connections'), ('provider_accounts'), ('provider_instruments'),
  ('provider_orders'), ('provider_executions'), ('provider_positions'),
  ('provider_balances'), ('provider_transactions'), ('provider_sync_cursors'),
  ('provider_sync_jobs')
),
seen(t, uid) as (
  select 'provider_connections', user_id from public.provider_connections
  union all select 'provider_accounts',     user_id from public.provider_accounts
  union all select 'provider_instruments',  user_id from public.provider_instruments
  union all select 'provider_orders',       user_id from public.provider_orders
  union all select 'provider_executions',   user_id from public.provider_executions
  union all select 'provider_positions',    user_id from public.provider_positions
  union all select 'provider_balances',     user_id from public.provider_balances
  union all select 'provider_transactions', user_id from public.provider_transactions
  union all select 'provider_sync_cursors', user_id from public.provider_sync_cursors
  union all select 'provider_sync_jobs',    user_id from public.provider_sync_jobs
),
tally as (
  select e.t,
         count(s.uid) as visible,
         count(s.uid) filter (where s.uid is distinct from auth.uid()) as foreign_rows
  from expected e left join seen s on s.t = e.t
  group by e.t
)
select ('RLS FAIL as alice — ' || string_agg(
  t || ': ' || visible || ' visible, ' || foreign_rows || ' not hers', '; ' order by t))::uuid
from tally
where visible <> 1 or foreign_rows <> 0
having count(*) > 0;

-- `provider_credentials` is the one table with RLS enabled and no policy at all, which is
-- deny-all for any request that is not the service role. It is asserted separately and in
-- the opposite direction: not "one row" but "no rows, ever". A sealed blob is useless
-- without the key, but the row also carries `key_version`, and knowing which key sealed
-- another trader's credential is a step towards knowing when it changed.
select ('RLS FAIL as alice — provider_credentials returned ' || count(*) ||
  ' row(s); this table must be invisible to every non-service-role request')::uuid
from public.provider_credentials
having count(*) <> 0;

\echo '  ok  as alice: every table shows exactly her own row, credentials show nothing'

-- ---------------------------------------------------------------------------
-- WRITE BOUNDARIES, STILL AS ALICE
--
-- Reading is half of §11. Every data table here is `for select` only, because every row in
-- them is written by the sync engine under the service role — so the assertions below are
-- that the client cannot write them at all, to itself or to anybody else.
--
-- The reason this is worth a section rather than a line: the moment somebody widens one of
-- these to `for all` to make a feature work, `using (auth.uid() = user_id)` with no `with
-- check` lets a trader insert a row carrying somebody else's `user_id`. The row lands, the
-- victim's dashboard shows a position they never held, and the sync engine tries to
-- reconcile it. `using` alone also leaves `update ... set user_id = <them>` open, which is
-- the same breach in the other direction: giving a row away.
--
-- This is the one section that needs plpgsql, because a rejected insert raises 42501 and a
-- plain statement cannot catch it. The handler catches *only* 42501, so the `raise` that
-- reports a successful smuggle is not swallowed by its own exception block.
-- ---------------------------------------------------------------------------
do $$
declare
  bob uuid := current_setting('fortaflow.bob')::uuid;
  mine uuid := (select id from public.provider_accounts limit 1);
  affected bigint;
begin
  if mine is null then
    raise exception 'RLS FAIL: alice cannot see her own provider_accounts row, so the '
      'write-boundary checks below cannot run';
  end if;

  begin
    insert into public.provider_orders (user_id, account_id, external_id, provider_symbol, side)
    values (bob, mine, 'smuggled-1', 'BTCUSDT', 'buy');
    raise exception 'RLS FAIL: alice inserted a provider_orders row owned by bob — rows can '
      'be planted on another trader, who will see a position they never held';
  exception
    when insufficient_privilege then null;  -- 42501: no policy permits this insert
  end;

  -- The same insert, owned by herself, and it must be refused too. That is not an accident
  -- and not over-blocking: every row in this table is written by the sync engine under the
  -- service role from what the provider actually reported, so a client insert could only
  -- ever be fiction. `for select` is the entire grant the client needs.
  begin
    insert into public.provider_orders (user_id, account_id, external_id, provider_symbol, side)
    values (auth.uid(), mine, 'self-1', 'BTCUSDT', 'buy');
    raise exception 'RLS FAIL: the client inserted a provider_orders row for itself; synced '
      'data must only ever be written by the sync engine under the service role';
  exception
    when insufficient_privilege then null;
  end;

  -- UPDATE and DELETE are refused a different way, and a test that expected an exception
  -- here would pass for the wrong reason. With no policy of that command type, no row
  -- passes the `using` clause, so Postgres affects zero rows and raises nothing. Silence is
  -- the refusal, which is why these are asserted on the row count.
  update public.provider_orders set provider_symbol = 'SMUGGLED' where user_id = bob;
  get diagnostics affected = row_count;
  if affected <> 0 then
    raise exception 'RLS FAIL: alice updated % provider_orders row(s) owned by bob', affected;
  end if;

  update public.provider_orders set provider_symbol = 'SMUGGLED' where user_id = auth.uid();
  get diagnostics affected = row_count;
  if affected <> 0 then
    raise exception 'RLS FAIL: the client updated % of its own provider_orders row(s); synced '
      'data is not client-editable, or a later sync would silently overwrite the edit',
      affected;
  end if;

  delete from public.provider_orders where user_id = bob;
  get diagnostics affected = row_count;
  if affected <> 0 then
    raise exception 'RLS FAIL: alice deleted % provider_orders row(s) owned by bob', affected;
  end if;

  delete from public.provider_orders where user_id = auth.uid();
  get diagnostics affected = row_count;
  if affected <> 0 then
    raise exception 'RLS FAIL: the client deleted % of its own provider_orders row(s); '
      'deleting synced history is a disconnect, which is function-mediated', affected;
  end if;
end $$;

\echo '  ok  as alice: cannot plant, steal or delete rows belonging to another trader'

-- ---------------------------------------------------------------------------
-- provider_connections IS READ-ONLY TO THE CLIENT
--
-- The policy on this table was `for all`, which let the browser insert, update and delete
-- its own connection rows with the publishable key. Not a cross-tenant breach — the rows
-- were still the trader's own — but a client could fabricate a row with
-- `status = 'connected'` that never went through `connect`, so no credential was ever
-- sealed and no `provider_credentials` row exists. The sync worker then claims jobs for a
-- connection it cannot open, and the trader sees a venue they never linked.
--
-- Narrowed to `for select`, so both writes below must be refused, and they are refused in
-- two different ways that a test has to expect separately:
--   INSERT  raises 42501, because an insert with no permitting policy is an error
--   UPDATE  affects zero rows, silently, because no row passes a `using` clause that does
--           not exist for that command — Postgres does not raise here, which is exactly why
--           this is asserted on the row count rather than on an exception
--
-- Note that the insert being refused is Alice inserting a row for *herself*. Ownership is
-- not the question: creating a connection is `connect`'s job, under the service role, after
-- the credential has been verified and sealed.
-- ---------------------------------------------------------------------------
do $$
declare
  affected bigint;
begin
  begin
    insert into public.provider_connections (user_id, provider_id, label, status)
    values (auth.uid(), 'binance', 'Fabricated by the client', 'connected');
    raise exception 'RLS FAIL: the client inserted a provider_connections row directly; '
      'the policy still permits INSERT and a connection can be fabricated without a '
      'sealed credential';
  exception
    when insufficient_privilege then null;
  end;

  update public.provider_connections set label = 'Renamed by the client' where user_id = auth.uid();
  get diagnostics affected = row_count;
  if affected <> 0 then
    raise exception 'RLS FAIL: the client updated % provider_connections row(s); the policy '
      'still permits UPDATE', affected;
  end if;

  -- The read half must still work, or the narrowing went too far and the dashboard cannot
  -- list the trader's own connections.
  select count(*) into affected from public.provider_connections;
  if affected <> 1 then
    raise exception 'RLS FAIL: the client can no longer read its own connection; % row(s) '
      'visible, expected 1', affected;
  end if;
end $$;

\echo '  ok  as alice: provider_connections is readable but not writable by the client'

-- ---------------------------------------------------------------------------
-- AS BOB
--
-- Not symmetry for its own sake. A policy that accidentally pins one identity — the real
-- shape being `using (user_id = (select user_id from provider_connections limit 1))`, which
-- is what a copy-pasted subquery degrades into — passes every assertion above and fails
-- every assertion here. Testing one tenant proves only that one tenant can read.
--
-- The `expected`/`seen`/`tally` query is repeated verbatim rather than factored into a
-- view. A view would be owned by the seeding role and, without `security_invoker = true`,
-- would run under that role's RLS — that is, none — and every assertion below would pass by
-- reading through the very thing it is testing. Repetition is the cheaper mistake.
-- ---------------------------------------------------------------------------
reset role;
select set_config('request.jwt.claim.sub', :'bob', true);
select set_config(
  'request.jwt.claims',
  json_build_object('sub', :'bob', 'role', 'authenticated')::text,
  true
);
set local role authenticated;

select ('RLS FAIL: the harness is not authenticated as bob; auth.uid() is ' ||
  coalesce(auth.uid()::text, 'null'))::uuid
where auth.uid() is distinct from :'bob'::uuid;

with expected(t) as (values
  ('provider_connections'), ('provider_accounts'), ('provider_instruments'),
  ('provider_orders'), ('provider_executions'), ('provider_positions'),
  ('provider_balances'), ('provider_transactions'), ('provider_sync_cursors'),
  ('provider_sync_jobs')
),
seen(t, uid) as (
  select 'provider_connections', user_id from public.provider_connections
  union all select 'provider_accounts',     user_id from public.provider_accounts
  union all select 'provider_instruments',  user_id from public.provider_instruments
  union all select 'provider_orders',       user_id from public.provider_orders
  union all select 'provider_executions',   user_id from public.provider_executions
  union all select 'provider_positions',    user_id from public.provider_positions
  union all select 'provider_balances',     user_id from public.provider_balances
  union all select 'provider_transactions', user_id from public.provider_transactions
  union all select 'provider_sync_cursors', user_id from public.provider_sync_cursors
  union all select 'provider_sync_jobs',    user_id from public.provider_sync_jobs
),
tally as (
  select e.t,
         count(s.uid) as visible,
         count(s.uid) filter (where s.uid is distinct from auth.uid()) as foreign_rows
  from expected e left join seen s on s.t = e.t
  group by e.t
)
select ('RLS FAIL as bob — ' || string_agg(
  t || ': ' || visible || ' visible, ' || foreign_rows || ' not his', '; ' order by t))::uuid
from tally
where visible <> 1 or foreign_rows <> 0
having count(*) > 0;

select ('RLS FAIL as bob — provider_credentials returned ' || count(*) ||
  ' row(s); this table must be invisible to every non-service-role request')::uuid
from public.provider_credentials
having count(*) <> 0;

-- Neither of the rows Alice tried to plant is visible to Bob. This is belt and braces
-- against the refusals above being reported wrongly rather than actually happening: an
-- exception handler that swallowed the wrong SQLSTATE would let a smuggled row survive and
-- report success, and this is the assertion that would still catch it from Bob's side.
select ('RLS FAIL as bob — he can see a row alice planted: ' ||
  string_agg(external_id, ', '))::uuid
from public.provider_orders
where external_id in ('smuggled-1', 'self-1')
having count(*) <> 0;

\echo '  ok  as bob: every table shows exactly his own row, and none belonging to alice'

-- ---------------------------------------------------------------------------
-- AS ANON, WITH NO SESSION
--
-- The publishable key ships inside the browser bundle, so it is not a secret and never
-- was: anyone who loads the app can read it out and call the REST API directly with no
-- session at all. That request arrives as `anon` with a null `auth.uid()`, and every table
-- here must answer it with nothing. This is the check that catches the two policies that
-- look harmless in review — `using (true)` left behind from a debugging session, and a
-- table with RLS never enabled in the first place, which no policy audit finds because
-- there is no policy to audit.
--
-- `provider_credentials` is in this list too, unlike the per-tenant assertions above,
-- because for anon the expected answer is the same for every table: zero.
-- ---------------------------------------------------------------------------
reset role;
select set_config('request.jwt.claim.sub', '', true);
select set_config('request.jwt.claims', '{"role":"anon"}', true);
set local role anon;

-- Checked against `current_user` rather than `auth.uid()`, which some Supabase releases
-- implement as a bare cast that would raise on an empty claim rather than returning null.
select ('RLS FAIL: the harness is not running as anon; current_user is ' || current_user)::uuid
where current_user <> 'anon';

with seen(t) as (
  select 'provider_connections' from public.provider_connections
  union all select 'provider_credentials'  from public.provider_credentials
  union all select 'provider_accounts'     from public.provider_accounts
  union all select 'provider_instruments'  from public.provider_instruments
  union all select 'provider_orders'       from public.provider_orders
  union all select 'provider_executions'   from public.provider_executions
  union all select 'provider_positions'    from public.provider_positions
  union all select 'provider_balances'     from public.provider_balances
  union all select 'provider_transactions' from public.provider_transactions
  union all select 'provider_sync_cursors' from public.provider_sync_cursors
  union all select 'provider_sync_jobs'    from public.provider_sync_jobs
)
select ('RLS FAIL as anon — these tables answered an unauthenticated request: ' ||
  string_agg(t || ' (' || n || ' row(s))', '; ' order by t))::uuid
from (select t, count(*) as n from seen group by t) leaked
having count(*) > 0;

\echo '  ok  as anon: every table answers an unauthenticated request with nothing'

-- ---------------------------------------------------------------------------
-- NOTHING LANDED, SEEN FROM OUTSIDE RLS
--
-- Back as the owning role, where RLS does not apply, so this is the one vantage point that
-- can see a smuggled row wherever it went. Every refusal above was observed either as a
-- caught 42501 or as a zero row count, both of which are claims made by the same session
-- that made the write. This checks the store itself: the seed put two rows in each table
-- and two is what must still be there.
-- ---------------------------------------------------------------------------
reset role;

select ('RLS FAIL: provider_orders holds ' || count(*) ||
  ' row(s) after the write-boundary attempts, expected the 2 that were seeded')::uuid
from public.provider_orders
having count(*) <> 2;

select ('RLS FAIL: provider_connections holds ' || count(*) ||
  ' row(s) after the write-boundary attempts, expected the 2 that were seeded')::uuid
from public.provider_connections
having count(*) <> 2;

\echo '  ok  no write attempt left a row behind'

-- ---------------------------------------------------------------------------
-- Nothing is kept. Already back as the role that opened the transaction, which is tidier
-- to read in a server log than a rollback issued by `anon` and avoids depending on `anon`
-- being allowed to end a transaction it did not begin.
-- ---------------------------------------------------------------------------
rollback;

\echo ''
\echo 'RLS boundary tests passed. Both tenants, the credential table, the write boundaries'
\echo 'and the unauthenticated path. Nothing was left behind — the transaction rolled back.'
\echo 'The other half of §11 is tests/security/tenancy.test.ts, which covers the service'
\echo 'role, where RLS is bypassed by design and an explicit user_id filter is the only guard.'
