-- ===========================================================================
-- Strategy-version confirmation tests for migration 0022 (FFB-005, FFR-002).
--
--   A. Confirming: the reviewed definition must equal the stored one; the server
--      computes the hash and the user; a retry is idempotent and keeps the original
--      dispositions; another user's or a missing version is refused alike; malformed
--      dispositions are refused.
--   B. The table is not writable by API roles: no direct INSERT/UPDATE/DELETE/TRUNCATE;
--      a user sees only their own confirmations; anon sees nothing and cannot confirm.
--   C. The backtest gate: an unconfirmed version cannot be backtested by an API role; a
--      confirmed one can; a NEW version (any edit) does not inherit the previous
--      version's confirmation, and the old version stays confirmed.
--   D. Operators: no role can UPDATE, individually DELETE or TRUNCATE a confirmation;
--      operators keep 0021's seeding exemption for backtest INSERT.
--   E. Cascades: deleting the strategy or the user removes its confirmations.
--   F. Catalog: RLS, grants, triggers, function EXECUTE.
--
--   psql "$DATABASE_URL" -X -v ON_ERROR_STOP=1 -f tests/sql/version_confirmation.sql
-- Needs a database at 0022. One transaction, ending in ROLLBACK. Never production.
-- ===========================================================================

begin;

\set alice '11111111-1111-4111-8111-111111111111'
\set bob   '22222222-2222-4222-8222-222222222222'

create temporary table results (seq serial primary key, label text not null, ok boolean not null, detail text not null);
grant select, insert on results to anon, authenticated, service_role;
grant usage on sequence results_seq_seq to anon, authenticated, service_role;

create function pg_temp.expect_error(label text, want text, stmt text)
returns void language plpgsql as $$
declare got text; msg text;
begin
  begin
    execute stmt;
    raise exception using errcode = 'PT001', message = 'succeeded (not refused)';
  exception when others then got := sqlstate; msg := sqlerrm;
  end;
  insert into pg_temp.results (label, ok, detail)
  values (label, got = want, case when got = 'PT001' then msg else format('sqlstate %s (wanted %s): %s', got, want, msg) end);
end; $$;

create function pg_temp.expect_ok(label text, stmt text, rows int default 1)
returns void language plpgsql as $$
declare n int;
begin
  execute stmt;
  get diagnostics n = row_count;
  insert into pg_temp.results (label, ok, detail) values (label, n = rows, format('%s row(s), wanted %s', n, rows));
exception when others then
  insert into pg_temp.results (label, ok, detail) values (label, false, format('refused: sqlstate %s: %s', sqlstate, sqlerrm));
end; $$;

create function pg_temp.expect_true(label text, ok boolean, detail text default '')
returns void language sql as $$
  insert into pg_temp.results (label, ok, detail) values (label, coalesce(ok, false), detail);
$$;

grant execute on function pg_temp.expect_error(text, text, text) to anon, authenticated, service_role;
grant execute on function pg_temp.expect_ok(text, text, int) to anon, authenticated, service_role;
grant execute on function pg_temp.expect_true(text, boolean, text) to anon, authenticated, service_role;

-- Saves a new version with whichever save_strategy_version this database has: the 0023
-- form (edited-from version + request id) or the 0009 form. So the suite runs at
-- 0021, 0022 and 0023.
create function pg_temp.save_version(p_strategy uuid, p_patch jsonb, p_summary text)
returns void language plpgsql as $f$
begin
  if to_regprocedure('public.create_strategy(jsonb,text,jsonb,uuid)') is not null then
    perform public.save_strategy_version(p_strategy, p_patch, p_summary,
      (select v.id from public.strategy_versions v join public.strategies s on s.id = v.strategy_id
       where s.id = p_strategy
         and public.strategy_version_label(v.version) = public.strategy_version_label(s.version)),
      gen_random_uuid(), null::jsonb);
  else
    perform public.save_strategy_version(p_strategy, p_patch, p_summary);
  end if;
end; $f$;
grant execute on function pg_temp.save_version(uuid, jsonb, text) to anon, authenticated, service_role;

-- A version's definition, for the statements below. Read as the owner so the value is
-- the exact stored jsonb.
create temporary table defs (id uuid primary key, def jsonb);
grant select on defs to anon, authenticated, service_role;

-- ---------------------------------------------------------------------------
-- SEED (owner)
-- ---------------------------------------------------------------------------
insert into auth.users (id, email) values (:'alice', 'alice@confirm.test'), (:'bob', 'bob@confirm.test')
on conflict (id) do nothing;

insert into public.strategies (id, user_id, name, timeframe, version) values
  ('c2200000-0000-4000-8000-000000000001', :'alice', 'S1', 'H1', '1.0'),
  ('c2200000-0000-4000-8000-000000000002', :'alice', 'S2', 'H1', '1.0'),
  ('c2200000-0000-4000-8000-0000000000b1', :'bob',   'SB', 'H1', '1.0');

insert into public.strategy_versions (id, strategy_id, user_id, version, definition) values
  ('c2200000-0000-4000-8000-000000000011', 'c2200000-0000-4000-8000-000000000001', :'alice', '1.0',
   '{"name": "S1", "entryConditions": [{"id": "e1", "subject": "RSI(14)", "operator": "above", "value": "70"}]}'),
  ('c2200000-0000-4000-8000-000000000013', 'c2200000-0000-4000-8000-000000000002', :'alice', '1.0', '{"name": "S2"}'),
  ('c2200000-0000-4000-8000-0000000000b2', 'c2200000-0000-4000-8000-0000000000b1', :'bob',   '1.0', '{"name": "SB"}');

insert into defs select id, definition from public.strategy_versions
where id in ('c2200000-0000-4000-8000-000000000011', 'c2200000-0000-4000-8000-000000000013',
             'c2200000-0000-4000-8000-0000000000b2');

-- Bob's version is confirmed by the owner, so Alice has another tenant's row to fail to see.
insert into public.strategy_version_confirmations (strategy_version_id, user_id, definition_md5)
select id, user_id, md5(definition::text) from public.strategy_versions
where id = 'c2200000-0000-4000-8000-0000000000b2';

-- ---------------------------------------------------------------------------
-- AS ALICE
-- ---------------------------------------------------------------------------
select set_config('request.jwt.claim.sub', :'alice', true);
select set_config('request.jwt.claims', json_build_object('sub', :'alice', 'role', 'authenticated')::text, true);
set local role authenticated;

-- A. Confirming
select pg_temp.expect_error('A reviewed definition differs from the stored one (stale screen)', '55000', $s$
  select public.confirm_strategy_version('c2200000-0000-4000-8000-000000000011'::uuid,
    '{"name": "S1", "entryConditions": []}'::jsonb, '[]'::jsonb)
$s$);
select pg_temp.expect_error('A another tenant''s version (no existence oracle)', 'P0002', $s$
  select public.confirm_strategy_version('c2200000-0000-4000-8000-0000000000b2'::uuid,
    (select def from defs where id = 'c2200000-0000-4000-8000-0000000000b2'), '[]'::jsonb)
$s$);
select pg_temp.expect_error('A a version that does not exist', 'P0002', $s$
  select public.confirm_strategy_version(gen_random_uuid(), '{}'::jsonb, '[]'::jsonb)
$s$);
select pg_temp.expect_error('A an unknown disposition value', '22023', $s$
  select public.confirm_strategy_version('c2200000-0000-4000-8000-000000000011'::uuid,
    (select def from defs where id = 'c2200000-0000-4000-8000-000000000011'),
    '[{"kind": "vague-term", "subject": "strong momentum", "disposition": "ignore"}]'::jsonb)
$s$);
select pg_temp.expect_error('A dispositions that are not an array', '22023', $s$
  select public.confirm_strategy_version('c2200000-0000-4000-8000-000000000011'::uuid,
    (select def from defs where id = 'c2200000-0000-4000-8000-000000000011'), '{}'::jsonb)
$s$);
select pg_temp.expect_true('A nothing was recorded by the refused attempts',
  (select count(*) = 0 from public.strategy_version_confirmations
   where strategy_version_id = 'c2200000-0000-4000-8000-000000000011'));
select pg_temp.expect_ok('A confirm the exact definition with dispositions', $s$
  select public.confirm_strategy_version('c2200000-0000-4000-8000-000000000011'::uuid,
    (select def from defs where id = 'c2200000-0000-4000-8000-000000000011'),
    '[{"kind": "vague-term", "subject": "strong momentum", "disposition": "acknowledged-limitation"},
      {"kind": "assumed-timeframe", "subject": "H1", "disposition": "accepted-assumption"}]'::jsonb)
$s$);
select pg_temp.expect_true('A the server recorded the user, the definition hash and the dispositions',
  (select c.user_id = '11111111-1111-4111-8111-111111111111'::uuid
          and c.definition_md5 = md5((select def from defs where id = 'c2200000-0000-4000-8000-000000000011')::text)
          and jsonb_array_length(c.dispositions) = 2
          and c.confirmed_at is not null
   from public.strategy_version_confirmations c
   where c.strategy_version_id = 'c2200000-0000-4000-8000-000000000011'));
select pg_temp.expect_true('A a retry is idempotent: same row, original dispositions kept',
  (select r.id = c.id and jsonb_array_length(r.dispositions) = 2
   from public.confirm_strategy_version('c2200000-0000-4000-8000-000000000011'::uuid,
          (select def from defs where id = 'c2200000-0000-4000-8000-000000000011'), '[]'::jsonb) r,
        public.strategy_version_confirmations c
   where c.strategy_version_id = 'c2200000-0000-4000-8000-000000000011'));

-- B. Table not writable; visibility
select pg_temp.expect_error('B direct INSERT of a confirmation', '42501', $s$
  insert into public.strategy_version_confirmations (strategy_version_id, user_id, definition_md5)
  values ('c2200000-0000-4000-8000-000000000013', '11111111-1111-4111-8111-111111111111', md5('x'))
$s$);
select pg_temp.expect_error('B UPDATE a confirmation', '42501', $s$
  update public.strategy_version_confirmations set dispositions = '[]'
  where strategy_version_id = 'c2200000-0000-4000-8000-000000000011'
$s$);
select pg_temp.expect_error('B DELETE a confirmation', '42501', $s$
  delete from public.strategy_version_confirmations where strategy_version_id = 'c2200000-0000-4000-8000-000000000011'
$s$);
select pg_temp.expect_error('B TRUNCATE confirmations', '42501', $s$
  truncate public.strategy_version_confirmations
$s$);
select pg_temp.expect_true('B she sees her confirmation and not bob''s',
  (select count(*) = 1 from public.strategy_version_confirmations));

-- C. The backtest gate
select pg_temp.expect_error('C backtest an unconfirmed version', '55000', $s$
  insert into public.backtests (user_id, strategy_id, strategy_version_id, strategy_version, status,
    instrument, timeframe, period_start, period_end)
  values ('11111111-1111-4111-8111-111111111111', 'c2200000-0000-4000-8000-000000000002',
    'c2200000-0000-4000-8000-000000000013', '1.0', 'running', 'EURUSD', 'H1', '2025-01-01', '2025-06-30')
$s$);
select pg_temp.expect_ok('C backtest the confirmed version', $s$
  insert into public.backtests (user_id, strategy_id, strategy_version_id, strategy_version, status,
    instrument, timeframe, period_start, period_end)
  values ('11111111-1111-4111-8111-111111111111', 'c2200000-0000-4000-8000-000000000001',
    'c2200000-0000-4000-8000-000000000011', '1.0', 'running', 'EURUSD', 'H1', '2025-01-01', '2025-06-30')
$s$);
select pg_temp.expect_ok('C an edit mints a new version (save_strategy_version)', $s$
  select pg_temp.save_version('c2200000-0000-4000-8000-000000000001'::uuid,
    '{"name": "S1 edited"}'::jsonb, 'renamed')
$s$);
select pg_temp.expect_error('C the new version does not inherit the previous confirmation', '55000', $s$
  insert into public.backtests (user_id, strategy_id, strategy_version_id, strategy_version, status,
    instrument, timeframe, period_start, period_end)
  select '11111111-1111-4111-8111-111111111111', 'c2200000-0000-4000-8000-000000000001', v.id, v.version,
         'running', 'EURUSD', 'H1', '2025-01-01', '2025-06-30'
  from public.strategy_versions v
  where v.strategy_id = 'c2200000-0000-4000-8000-000000000001' and v.version <> '1.0'
$s$);
select pg_temp.expect_true('C the old version is still confirmed; the new one is not',
  exists (select 1 from public.strategy_version_confirmations where strategy_version_id = 'c2200000-0000-4000-8000-000000000011')
  and not exists (select 1 from public.strategy_version_confirmations c
                  join public.strategy_versions v on v.id = c.strategy_version_id
                  where v.strategy_id = 'c2200000-0000-4000-8000-000000000001' and v.version <> '1.0'));
select pg_temp.expect_ok('C confirm the new version', $s$
  select public.confirm_strategy_version(v.id, v.definition, '[]'::jsonb)
  from public.strategy_versions v
  where v.strategy_id = 'c2200000-0000-4000-8000-000000000001' and v.version <> '1.0'
$s$);
select pg_temp.expect_ok('C backtest the newly confirmed version', $s$
  insert into public.backtests (user_id, strategy_id, strategy_version_id, strategy_version, status,
    instrument, timeframe, period_start, period_end)
  select '11111111-1111-4111-8111-111111111111', 'c2200000-0000-4000-8000-000000000001', v.id, v.version,
         'running', 'EURUSD', 'H1', '2025-01-01', '2025-06-30'
  from public.strategy_versions v
  where v.strategy_id = 'c2200000-0000-4000-8000-000000000001' and v.version <> '1.0'
$s$);
reset role;

-- B (anon)
select set_config('request.jwt.claim.sub', '', true);
select set_config('request.jwt.claims', json_build_object('role', 'anon')::text, true);
set local role anon;
select pg_temp.expect_error('B anon cannot confirm', '42501', $s$
  select public.confirm_strategy_version('c2200000-0000-4000-8000-000000000013'::uuid, '{}'::jsonb, '[]'::jsonb)
$s$);
select pg_temp.expect_error('B anon cannot read confirmations', '42501', $s$
  select count(*) from public.strategy_version_confirmations
$s$);
reset role;

-- D. Operators
set local role service_role;
select pg_temp.expect_error('D service_role: UPDATE a confirmation', '55000', $s$
  update public.strategy_version_confirmations set dispositions = '[]'
  where strategy_version_id = 'c2200000-0000-4000-8000-000000000011'
$s$);
select pg_temp.expect_error('D service_role: DELETE one confirmation', '55000', $s$
  delete from public.strategy_version_confirmations where strategy_version_id = 'c2200000-0000-4000-8000-000000000011'
$s$);
select pg_temp.expect_error('D service_role: TRUNCATE confirmations', '55000', $s$
  truncate public.strategy_version_confirmations
$s$);
select pg_temp.expect_ok('D service_role keeps the operator seeding exemption (unconfirmed version)', $s$
  insert into public.backtests (user_id, strategy_id, strategy_version_id, strategy_version, status,
    instrument, timeframe, period_start, period_end)
  values ('11111111-1111-4111-8111-111111111111', 'c2200000-0000-4000-8000-000000000002',
    'c2200000-0000-4000-8000-000000000013', '1.0', 'running', 'EURUSD', 'H1', '2025-01-01', '2025-06-30')
$s$);
reset role;
select pg_temp.expect_error('D owner: UPDATE a confirmation', '55000', $s$
  update public.strategy_version_confirmations set definition_md5 = md5('forged')
  where strategy_version_id = 'c2200000-0000-4000-8000-000000000011'
$s$);
select pg_temp.expect_error('D owner: DELETE one confirmation', '55000', $s$
  delete from public.strategy_version_confirmations where strategy_version_id = 'c2200000-0000-4000-8000-000000000011'
$s$);
select pg_temp.expect_true('D the confirmation is intact after every attempt',
  (select definition_md5 = md5((select def from defs where id = 'c2200000-0000-4000-8000-000000000011')::text)
   from public.strategy_version_confirmations where strategy_version_id = 'c2200000-0000-4000-8000-000000000011'));

-- E. Cascades
select set_config('request.jwt.claim.sub', :'alice', true);
select set_config('request.jwt.claims', json_build_object('sub', :'alice', 'role', 'authenticated')::text, true);
set local role authenticated;
select pg_temp.expect_ok('E alice deletes S1 (versions, confirmations and runs cascade)', $s$
  delete from public.strategies where id = 'c2200000-0000-4000-8000-000000000001'
$s$);
reset role;
select pg_temp.expect_true('E S1''s confirmations are gone',
  not exists (select 1 from public.strategy_version_confirmations where strategy_version_id = 'c2200000-0000-4000-8000-000000000011'));
select pg_temp.expect_ok('E delete bob''s user', $s$
  delete from auth.users where id = '22222222-2222-4222-8222-222222222222'
$s$);
select pg_temp.expect_true('E bob''s confirmation is gone',
  not exists (select 1 from public.strategy_version_confirmations where user_id = '22222222-2222-4222-8222-222222222222'));

-- F. Catalog
select pg_temp.expect_true('F RLS on; authenticated SELECT only; anon nothing',
  (select relrowsecurity from pg_class where oid = 'public.strategy_version_confirmations'::regclass)
  and has_table_privilege('authenticated', 'public.strategy_version_confirmations', 'SELECT')
  and not has_table_privilege('authenticated', 'public.strategy_version_confirmations', 'INSERT')
  and not has_table_privilege('authenticated', 'public.strategy_version_confirmations', 'UPDATE')
  and not has_table_privilege('authenticated', 'public.strategy_version_confirmations', 'DELETE')
  and not has_table_privilege('anon', 'public.strategy_version_confirmations', 'SELECT'));
select pg_temp.expect_true('F confirm_strategy_version: authenticated only',
  has_function_privilege('authenticated', 'public.confirm_strategy_version(uuid,jsonb,jsonb)', 'EXECUTE')
  and not has_function_privilege('anon', 'public.confirm_strategy_version(uuid,jsonb,jsonb)', 'EXECUTE'));
select pg_temp.expect_true('F the 4 triggers are present and enabled',
  (select count(*) = 4 from pg_trigger where not tgisinternal and tgenabled = 'O'
   and tgname in ('confirmation_immutable', 'confirmation_cascade_only', 'confirmation_no_truncate',
                  'backtests_require_confirmation')));

\pset footer off
\echo 'Failed checks (empty means none):'
select label, detail from results where not ok order by seq;

select ('CONFIRMATION FAIL: ' || count(*) filter (where not ok) || ' of ' || count(*) || ' checks failed')::uuid
from results having count(*) filter (where not ok) > 0;
select ('CONFIRMATION FAIL: only ' || count(*) || ' checks recorded, expected 37')::uuid
from results having count(*) <> 37;

\echo 'Version confirmation tests passed.'
rollback;
