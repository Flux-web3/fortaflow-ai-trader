-- ===========================================================================
-- Strategy Builder V1 tests for migration 0024.
--
--   A. Legacy definitions are byte-for-byte unchanged: no spec/workflow keys appear
--      when the columns are null, so definition_md5 is the 0023 value.
--   B. A strategy created with a spec and a staged workflow snapshots both into its
--      immutable version definition.
--   C. Changing only the spec or only the workflow creates a new version; the old
--      snapshot is untouched.
--   D. The write guard: API roles cannot change spec or workflow outside a save.
--   E. Shape checks: wrong schema, wrong type, oversize, and a workflow without its
--      required stages are refused.
--   F. strategy_drafts: owner-only for every verb; a draft cannot point at another
--      user's strategy or version; anon sees nothing.
--   G. strategy_imports: owner read/insert/delete; no update by anyone through the API;
--      the fingerprint must be SHA-256 hex; there is no column for source text.
--   H. Catalog: RLS (and FORCE) on both tables, grants, the touch trigger.
--
--   psql "$DATABASE_URL" -X -v ON_ERROR_STOP=1 -f tests/sql/strategy_spec.sql
-- Needs a database at 0024. One transaction, ending in ROLLBACK. Never production.
-- ===========================================================================

begin;

\set alice '33333333-3333-4333-8333-333333333333'
\set bob   '44444444-4444-4444-8444-444444444444'

create temporary table results (seq serial primary key, label text not null, ok boolean not null, detail text not null);
grant select, insert on results to anon, authenticated, service_role;
grant usage on sequence results_seq_seq to anon, authenticated, service_role;
create temporary table ids (k text primary key, v uuid);
grant select, insert, update on ids to anon, authenticated, service_role;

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
grant execute on function pg_temp.expect_error(text, text, text) to anon, authenticated, service_role;

create function pg_temp.check(label text, ok boolean, detail text default '')
returns void language sql as $$
  insert into pg_temp.results (label, ok, detail) values (label, coalesce(ok, false), coalesce(detail, 'null'));
$$;
grant execute on function pg_temp.check(text, boolean, text) to anon, authenticated, service_role;

insert into auth.users (id, email) values
  (:'alice', 'spec-alice@fortaflow.invalid'),
  (:'bob', 'spec-bob@fortaflow.invalid')
on conflict (id) do nothing;

create function pg_temp.as_user(uid uuid) returns void language plpgsql as $$
begin
  perform set_config('request.jwt.claim.sub', uid::text, true);
  perform set_config('request.jwt.claims', json_build_object('sub', uid, 'role', 'authenticated')::text, true);
  execute 'set local role authenticated';
end; $$;

\set spec '{"schema": "fortaflow.strategy/1", "name": "Top-down", "creation": {"method": "visual"}}'
\set workflow '{"setup": {"timeframe": "H1", "direction": "long", "conditions": [], "confirmation": {"mode": "on-close"}}, "confluence": {"mode": "all", "minCount": null, "ordered": false, "items": []}, "entry": {"timeframe": "M5", "conditions": []}, "invalidation": {"price": {"basis": "close"}, "conditions": null}, "expiry": {"kind": "bars", "timeframe": "H1", "bars": 6}}'

-- A + B as Alice ------------------------------------------------------------
select pg_temp.as_user(:'alice');

with r as (
  select public.create_strategy(
    '{"name": "Legacy", "timeframe": "H1", "entry_conditions": [], "risk": {}}'::jsonb,
    'legacy create', null, gen_random_uuid()) as j
)
insert into pg_temp.ids select 'legacy', (j -> 'strategy' ->> 'id')::uuid from r;

select pg_temp.check('A legacy definition has no spec key',
  not (v.definition ? 'spec') and not (v.definition ? 'workflow'),
  v.definition::text)
from public.strategy_versions v where v.strategy_id = (select v from pg_temp.ids where k = 'legacy');

select pg_temp.check('A legacy definition is exactly the 0023 shape',
  v.definition = jsonb_build_object(
    'name', s.name, 'description', s.description, 'market', s.market,
    'instruments', to_jsonb(s.instruments), 'timeframe', s.timeframe,
    'sessions', to_jsonb(s.sessions), 'entryConditions', s.entry_conditions,
    'exitConditions', s.exit_conditions, 'actions', s.actions, 'risk', s.risk)
  and v.definition_md5 = md5(v.definition::text))
from public.strategy_versions v join public.strategies s on s.id = v.strategy_id
where v.strategy_id = (select v from pg_temp.ids where k = 'legacy');

with r as (
  select public.create_strategy(
    jsonb_build_object('name', 'Staged', 'timeframe', 'M5', 'spec', :'spec'::jsonb, 'workflow', :'workflow'::jsonb),
    'staged create', null, gen_random_uuid()) as j
)
insert into pg_temp.ids select 'staged', (j -> 'strategy' ->> 'id')::uuid from r
union all select 'staged_v1', (j ->> 'version_id')::uuid from r;

select pg_temp.check('B spec and workflow are in the version snapshot',
  v.definition -> 'spec' = :'spec'::jsonb and v.definition -> 'workflow' = :'workflow'::jsonb)
from public.strategy_versions v where v.id = (select v from pg_temp.ids where k = 'staged_v1');

-- C ----------------------------------------------------------------------------
with r as (
  select public.save_strategy_version(
    (select v from pg_temp.ids where k = 'staged'),
    jsonb_build_object('spec', :'spec'::jsonb || '{"name": "Top-down v2"}'::jsonb),
    'spec only', (select v from pg_temp.ids where k = 'staged_v1'), gen_random_uuid()) as j
)
insert into pg_temp.ids select 'staged_v2', (j ->> 'version_id')::uuid from r;

select pg_temp.check('C a spec-only change creates a child version',
  v.lineage = 'child' and v.parent_version_id = (select v from pg_temp.ids where k = 'staged_v1')
  and v.definition -> 'spec' ->> 'name' = 'Top-down v2')
from public.strategy_versions v where v.id = (select v from pg_temp.ids where k = 'staged_v2');

select pg_temp.check('C the earlier snapshot is unchanged',
  v.definition -> 'spec' = :'spec'::jsonb)
from public.strategy_versions v where v.id = (select v from pg_temp.ids where k = 'staged_v1');

select pg_temp.expect_error('C a workflow change from a stale version is a conflict', 'PT409',
  format('select public.save_strategy_version(%L, %L::jsonb, %L, %L, gen_random_uuid())',
    (select v from pg_temp.ids where k = 'staged'),
    jsonb_build_object('workflow', :'workflow'::jsonb || '{"expiry": {"kind": "none"}}'::jsonb),
    'stale', (select v from pg_temp.ids where k = 'staged_v1')));

with r as (
  select public.save_strategy_version(
    (select v from pg_temp.ids where k = 'staged'),
    jsonb_build_object('workflow', :'workflow'::jsonb || '{"expiry": {"kind": "none"}}'::jsonb),
    'workflow only', (select v from pg_temp.ids where k = 'staged_v2'), gen_random_uuid()) as j
)
insert into pg_temp.ids select 'staged_v3', (j ->> 'version_id')::uuid from r;
select pg_temp.check('C a workflow-only change creates a version',
  v.definition -> 'workflow' -> 'expiry' = '{"kind": "none"}'::jsonb)
from public.strategy_versions v where v.id = (select v from pg_temp.ids where k = 'staged_v3');

-- D ----------------------------------------------------------------------------
select pg_temp.expect_error('D direct update of spec is refused', '42501',
  format('update public.strategies set spec = %L::jsonb where id = %L',
    :'spec'::jsonb || '{"name": "sneaky"}'::jsonb, (select v from pg_temp.ids where k = 'staged')));
select pg_temp.expect_error('D direct update of workflow is refused', '42501',
  format('update public.strategies set workflow = null where id = %L', (select v from pg_temp.ids where k = 'staged')));
select pg_temp.expect_error('D create_strategy refuses an unknown key', '22023',
  $s$select public.create_strategy('{"name": "x", "timeframe": "H1", "user_id": "44444444-4444-4444-8444-444444444444"}'::jsonb, '', null, gen_random_uuid())$s$);

-- E ----------------------------------------------------------------------------
select pg_temp.expect_error('E a spec with another schema is refused', '23514',
  $s$select public.create_strategy('{"name": "x", "timeframe": "H1", "spec": {"schema": "other/1"}}'::jsonb, '', null, gen_random_uuid())$s$);
select pg_temp.expect_error('E a non-object spec is refused', '23514',
  $s$select public.create_strategy('{"name": "x", "timeframe": "H1", "spec": [1]}'::jsonb, '', null, gen_random_uuid())$s$);
select pg_temp.expect_error('E an oversized spec is refused', '23514',
  format('select public.create_strategy(%L::jsonb, %L, null, gen_random_uuid())',
    jsonb_build_object('name', 'x', 'timeframe', 'H1', 'spec',
      jsonb_build_object('schema', 'fortaflow.strategy/1', 'pad', repeat('x', 270000))), ''));
select pg_temp.expect_error('E a workflow without an expiry key is refused', '23514',
  $s$select public.create_strategy('{"name": "x", "timeframe": "H1", "workflow": {"setup": {}, "entry": {}}}'::jsonb, '', null, gen_random_uuid())$s$);

-- F drafts ----------------------------------------------------------------------
insert into public.strategy_drafts (method, title, spec, strategy_id, base_version_id)
values ('visual', 'Alice draft', :'spec'::jsonb,
        (select v from pg_temp.ids where k = 'staged'), (select v from pg_temp.ids where k = 'staged_v3'))
returning id as draft \gset
insert into pg_temp.ids values ('draft', :'draft');

insert into public.strategy_imports (draft_id, source_fingerprint, source_bytes, pine_version, script_type, status, report, rights_confirmed_at)
values (:'draft', repeat('ab', 32), 1200, 5, 'strategy', 'mapped-with-warnings', '{"findings": []}', now())
returning id as import \gset
insert into pg_temp.ids values ('import', :'import');

select pg_temp.check('F Alice reads her draft', (select count(*) from public.strategy_drafts) = 1);
select pg_temp.expect_error('G an import cannot be updated', '42501',
  format('update public.strategy_imports set status = %L where id = %L', 'fully-mapped', :'import'));
select pg_temp.expect_error('G a fingerprint must be SHA-256 hex', '23514',
  $s$insert into public.strategy_imports (source_fingerprint, source_bytes, script_type, status, report, rights_confirmed_at) values ('not-a-hash', 1, 'strategy', 'unsupported', '{}', now())$s$);
select pg_temp.expect_error('G an import without a rights confirmation is refused', '23502',
  format($s$insert into public.strategy_imports (source_fingerprint, source_bytes, script_type, status, report) values (%L, 1, 'strategy', 'unsupported', '{}')$s$, repeat('cd', 32)));
select pg_temp.expect_error('F a draft with another schema is refused', '23514',
  $s$insert into public.strategy_drafts (method, spec) values ('visual', '{"schema": "x"}')$s$);
select pg_temp.expect_error('F an unknown method is refused', '23514',
  format($s$insert into public.strategy_drafts (method, spec) values ('ai-magic', %L)$s$, :'spec'));

reset role;

-- F/G as Bob --------------------------------------------------------------------
select pg_temp.as_user(:'bob');
select pg_temp.check('F Bob cannot see Alice''s draft', (select count(*) from public.strategy_drafts) = 0);
select pg_temp.check('G Bob cannot see Alice''s import', (select count(*) from public.strategy_imports) = 0);
with u as (update public.strategy_drafts set title = 'pwned' where id = (select v from pg_temp.ids where k = 'draft') returning 1)
select pg_temp.check('F Bob cannot update Alice''s draft', (select count(*) from u) = 0);
with d as (delete from public.strategy_drafts where id = (select v from pg_temp.ids where k = 'draft') returning 1)
select pg_temp.check('F Bob cannot delete Alice''s draft', (select count(*) from d) = 0);
with d as (delete from public.strategy_imports where id = (select v from pg_temp.ids where k = 'import') returning 1)
select pg_temp.check('G Bob cannot delete Alice''s import', (select count(*) from d) = 0);
select pg_temp.expect_error('F Bob cannot write a draft as Alice', '42501',
  format('insert into public.strategy_drafts (user_id, method, spec) values (%L, %L, %L)', :'alice', 'visual', :'spec'));
select pg_temp.expect_error('F Bob cannot attach a draft to Alice''s strategy', '23503',
  format('insert into public.strategy_drafts (method, spec, strategy_id) values (%L, %L, %L)', 'visual', :'spec', (select v from pg_temp.ids where k = 'staged')));
select pg_temp.expect_error('G Bob cannot attach an import to Alice''s draft', '23503',
  format($s$insert into public.strategy_imports (draft_id, source_fingerprint, source_bytes, script_type, status, report, rights_confirmed_at) values (%L, %L, 1, 'strategy', 'unsupported', '{}', now())$s$,
    (select v from pg_temp.ids where k = 'draft'), repeat('ef', 32)));
select pg_temp.expect_error('F Bob cannot save Alice''s strategy spec', 'P0002',
  format('select public.save_strategy_version(%L, %L::jsonb, %L, %L, gen_random_uuid())',
    (select v from pg_temp.ids where k = 'staged'), jsonb_build_object('spec', :'spec'::jsonb), 'x',
    (select v from pg_temp.ids where k = 'staged_v3')));
reset role;

-- anon --------------------------------------------------------------------------
select set_config('request.jwt.claim.sub', '', true);
select set_config('request.jwt.claims', json_build_object('role', 'anon')::text, true);
set local role anon;
select pg_temp.expect_error('F anon cannot read drafts', '42501', 'select * from public.strategy_drafts');
select pg_temp.expect_error('G anon cannot read imports', '42501', 'select * from public.strategy_imports');
reset role;

-- Alice deletes ----------------------------------------------------------------
select pg_temp.as_user(:'alice');
delete from public.strategy_imports where id = (select v from pg_temp.ids where k = 'import');
delete from public.strategy_drafts where id = (select v from pg_temp.ids where k = 'draft');
select pg_temp.check('F/G the owner can delete her draft and import',
  (select count(*) from public.strategy_drafts) = 0 and (select count(*) from public.strategy_imports) = 0);
reset role;

-- G no source column; H catalog --------------------------------------------------
select pg_temp.check('G strategy_imports has no column that could hold source text',
  not exists (select 1 from information_schema.columns
              where table_schema = 'public' and table_name = 'strategy_imports'
                and column_name ~ '(source|script|code|content)' and column_name not in ('source_kind', 'source_fingerprint', 'source_bytes', 'script_type')));
select pg_temp.check('H RLS and FORCE are on for both tables',
  (select bool_and(relrowsecurity and relforcerowsecurity) from pg_class
   where oid in ('public.strategy_drafts'::regclass, 'public.strategy_imports'::regclass)));
select pg_temp.check('H authenticated has no UPDATE on imports',
  not has_table_privilege('authenticated', 'public.strategy_imports', 'UPDATE'));
select pg_temp.check('H authenticated holds no TRUNCATE, TRIGGER or REFERENCES on either table',
  not exists (select 1 from unnest(array['public.strategy_drafts', 'public.strategy_imports']) t,
                            unnest(array['TRUNCATE', 'TRIGGER', 'REFERENCES']) p
              where has_table_privilege('authenticated', t, p)));
select pg_temp.check('H anon has no privilege on drafts or imports',
  not has_table_privilege('anon', 'public.strategy_drafts', 'SELECT')
  and not has_table_privilege('anon', 'public.strategy_imports', 'SELECT'));
select pg_temp.check('H drafts carry the touch trigger',
  exists (select 1 from pg_trigger where tgrelid = 'public.strategy_drafts'::regclass
          and tgfoid = 'public.touch_updated_at()'::regprocedure and tgenabled <> 'D'));

\pset footer off
select seq, label, case when ok then 'PASS' else 'FAIL' end as result, detail from pg_temp.results order by seq;

select ('STRATEGY SPEC FAIL: ' || count(*) || ' checks failed: ' || string_agg(label, '; '))::uuid
from pg_temp.results where not ok having count(*) > 0;
select ('STRATEGY SPEC FAIL: only ' || count(*) || ' checks ran')::uuid
from pg_temp.results having count(*) < 38;

\echo 'strategy_spec: all checks passed'
rollback;
