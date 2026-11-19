-- ===========================================================================
-- 0020 hosted acceptance (staging). One transaction ending in ROLLBACK: it creates a
-- canary table and a throw-away role and removes both by rolling back.
--   psql "$STAGING_DATABASE_URL" -X -v ON_ERROR_STOP=1 -f supabase/checks/0020_hosted_acceptance.sql
-- Prints:  QA_0020_ACCEPTANCE pass=<n> fail=<n> skip=<n> | <failures>
-- PASS means fail=0 and skip=0. Never against production.
--
--   1. read-back: ledger row, function body hash, owner, SECURITY DEFINER,
--      search_path, ACL (no EXECUTE for PUBLIC/anon/authenticated), one enabled
--      ensure_rls trigger on ddl_command_end for the three tags;
--   2. canary: a table created in public by the migration role comes out RLS-on;
--   3. fail closed: a table created in public by a role whose tables the trigger's
--      definer cannot ALTER is NOT created (the CREATE aborts with 42501). Proven only
--      where the definer is not a superuser (hosted Supabase); on a local superuser
--      database it is reported as skipped, never as passed.
-- ===========================================================================

begin;

create temporary table acc (seq serial, label text, outcome text, detail text);

create function pg_temp.rec(label text, ok boolean, detail text default '')
returns void language sql as $$
  insert into pg_temp.acc (label, outcome, detail)
  values (label, case when ok then 'pass' else 'fail' end, coalesce(detail, ''));
$$;

-- 1. Read-back
select pg_temp.rec('ledger records 0020',
  exists (select 1 from supabase_migrations.schema_migrations where version = '0020'));
select pg_temp.rec('function body hash is the reviewed one (d6b07cc1…)',
  md5(p.prosrc) = 'd6b07cc13b5928474108e2104dd39788', md5(p.prosrc))
from pg_proc p where p.oid = to_regprocedure('public.rls_auto_enable()');
select pg_temp.rec('function owner is the migration role, SECURITY DEFINER, search_path=pg_catalog',
  pg_get_userbyid(p.proowner) = current_user and p.prosecdef
  and p.proconfig = array['search_path=pg_catalog'],
  format('owner %s secdef %s config %s', pg_get_userbyid(p.proowner), p.prosecdef, p.proconfig))
from pg_proc p where p.oid = to_regprocedure('public.rls_auto_enable()');
select pg_temp.rec('no EXECUTE for PUBLIC, anon or authenticated',
  not has_function_privilege('anon', p.oid, 'EXECUTE')
  and not has_function_privilege('authenticated', p.oid, 'EXECUTE')
  and not exists (select 1 from aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) x
                  where x.grantee = 0 and x.privilege_type = 'EXECUTE'),
  coalesce(p.proacl::text, '<default>'))
from pg_proc p where p.oid = to_regprocedure('public.rls_auto_enable()');
select pg_temp.rec('exactly one enabled ensure_rls on ddl_command_end for the three tags',
  (select count(*) from pg_event_trigger e
   where e.evtname = 'ensure_rls' and e.evtfoid = to_regprocedure('public.rls_auto_enable()')
     and e.evtevent = 'ddl_command_end' and e.evtenabled in ('O', 'A')
     and e.evttags @> array['CREATE TABLE', 'CREATE TABLE AS', 'SELECT INTO']
     and e.evttags <@ array['CREATE TABLE', 'CREATE TABLE AS', 'SELECT INTO']) = 1
  and (select count(*) from pg_event_trigger where evtfoid = to_regprocedure('public.rls_auto_enable()')) = 1);

-- 2. Canary
create table public.qa_0020_canary (id int);
select pg_temp.rec('canary table created by the migration role has RLS on',
  (select relrowsecurity from pg_class where oid = 'public.qa_0020_canary'::regclass));
create table public.qa_0020_canary_as as select 1 as id;
select pg_temp.rec('CREATE TABLE AS canary has RLS on',
  (select relrowsecurity from pg_class where oid = 'public.qa_0020_canary_as'::regclass));

-- 3. Fail closed
do $$
declare
  v_super boolean := (select rolsuper from pg_roles where rolname = current_user);
  v_definer_super boolean := (select r.rolsuper from pg_proc p join pg_roles r on r.oid = p.proowner
                              where p.oid = to_regprocedure('public.rls_auto_enable()'));
  v_state text;
  v_msg text;
begin
  if v_super or v_definer_super then
    insert into pg_temp.acc (label, outcome, detail)
    values ('fail-closed: CREATE by a role the definer cannot ALTER aborts', 'skip',
            'definer or runner is a superuser here; prove on hosted Supabase');
    return;
  end if;

  create role qa_0020_failclosed nologin;
  execute format('grant create on schema public to %I', 'qa_0020_failclosed');
  -- SET without INHERIT: the runner can act as the role, but does not hold its
  -- ownership rights, so the trigger's definer cannot ALTER the role's table.
  execute format('grant %I to %I with inherit false, set true', 'qa_0020_failclosed', current_user);

  -- A GRANT the runner may not make only warns. Without CREATE the probe would fail for
  -- the wrong reason (no schema privilege) and look like a pass, so check first.
  if not has_schema_privilege('qa_0020_failclosed', 'public', 'CREATE') then
    insert into pg_temp.acc (label, outcome, detail)
    values ('fail-closed: CREATE by a role the definer cannot ALTER aborts', 'fail',
            'setup: the probe role could not be given CREATE on public, so nothing was proven');
    return;
  end if;

  begin
    set local role qa_0020_failclosed;
    execute 'create table public.qa_0020_failclosed_probe (id int)';
    v_state := 'created';
  exception when others then
    v_state := sqlstate;
    v_msg := sqlerrm;
  end;
  reset role;

  insert into pg_temp.acc (label, outcome, detail)
  values ('fail-closed: CREATE by a role the definer cannot ALTER aborts (42501 must be owner)',
          -- 42501 alone is not enough: it must be the trigger's ALTER being refused.
          case when v_state = '42501' and v_msg like 'must be owner of table%'
                    and to_regclass('public.qa_0020_failclosed_probe') is null
               then 'pass' else 'fail' end,
          format('sqlstate %s: %s', v_state, coalesce(v_msg, 'table was created')));
end;
$$;

\pset footer off
select label, outcome, detail from acc order by seq;

select format('QA_0020_ACCEPTANCE pass=%s fail=%s skip=%s | %s',
  count(*) filter (where outcome = 'pass'), count(*) filter (where outcome = 'fail'),
  count(*) filter (where outcome = 'skip'),
  coalesce(string_agg(label, '; ') filter (where outcome <> 'pass'), 'none')) as result
from acc;

rollback;
