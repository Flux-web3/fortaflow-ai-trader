-- Does the restored copy still protect people? Counts only. Everything is rolled back.
\set ON_ERROR_STOP 1
\pset tuples_only on
\pset format unaligned
begin;
do $$ declare n bigint; begin
  select count(*) into n from public.strategy_versions v left join public.strategies s on s.id = v.strategy_id where s.id is null or s.user_id <> v.user_id;
  if n > 0 then raise exception '% strategy versions lost their strategy', n; end if;
  select count(*) into n from auth.users u left join public.profiles p on p.id = u.id where p.id is null;
  if n > 0 then raise exception '% people have no profile', n; end if;
  select count(*) into n from auth.users u where not exists (select 1 from auth.identities i where i.user_id = u.id);
  if n > 0 then raise exception '% people have no way to sign in', n; end if;
end $$;
select 'PASS  every strategy version, profile and sign-in identity still belongs to its owner';
-- As each person in turn, in every table that says whose a row is.
create temp table seen (who uuid, tbl text, own bigint, others bigint);
do $$ declare u uuid; t text; own bigint; others bigint; begin
  for u in select id from auth.users loop
    for t in select format('%I.%I', c.table_schema, c.table_name) from information_schema.columns c join pg_catalog.pg_class k on k.oid = format('%I.%I', c.table_schema, c.table_name)::regclass
             where c.table_schema = 'public' and c.column_name = 'user_id' and k.relkind in ('r', 'p') loop
      perform set_config('request.jwt.claims', json_build_object('sub', u, 'role', 'authenticated')::text, true);
      set local role authenticated;
      begin
        execute format('select count(*) filter (where user_id = %L), count(*) filter (where user_id is distinct from %L) from %s', u, u, t) into own, others;
      exception when insufficient_privilege then own := null; others := 0; end;
      reset role;
      insert into seen values (u, t, own, others);
    end loop;
    set local role authenticated;
    select count(*) into others from public.profiles where id <> u;
    reset role;
    insert into seen values (u, 'public.profiles', null, others);
  end loop;
  if exists (select 1 from seen where seen.others > 0) then raise exception 'somebody can read the rows of another person'; end if;
  if (select coalesce(sum(s.own), 0) from seen s where s.tbl = 'public.strategies') <> (select count(*) from public.strategies)
     or (select coalesce(sum(s.own), 0) from seen s where s.tbl = 'public.strategy_versions') <> (select count(*) from public.strategy_versions)
  then raise exception 'somebody cannot see their own work'; end if;
end $$;
select 'PASS  as each of ' || count(distinct who) || ' people, in ' || count(distinct tbl) || ' tables: all their own strategies and versions, and no row of anybody else' from seen;
do $$ declare t text; n bigint; begin
  perform set_config('request.jwt.claims', '{"role":"anon"}', true);
  for t in select c.oid::regclass::text from pg_catalog.pg_class c where c.relnamespace = 'public'::regnamespace and c.relkind in ('r', 'p') loop
    n := 0;
    set local role anon;
    begin execute format('select count(*) from %s', t) into n; exception when insufficient_privilege then n := 0; end;
    reset role;
    if n > 0 then raise exception 'a signed-out visitor can read data'; end if;
  end loop;
end $$;
select 'PASS  a signed-out visitor sees no row in any public table';
do $$ declare ok boolean := false; begin
  if not exists (select 1 from public.strategy_versions) then return; end if;
  begin update public.strategy_versions set definition = definition || '{"gate": 1}'::jsonb where id = (select id from public.strategy_versions limit 1);
  exception when others then ok := sqlerrm ~* 'immutable|cannot be (changed|edited|rewritten|updated)|append-only'; if not ok then raise; end if; end;
  if not ok then raise exception 'a saved strategy version could be rewritten'; end if;
end $$;
select 'PASS  a saved strategy version still cannot be rewritten';
set local role postgres;
create table public.gate_probe (id int);
reset role;
do $$ begin if not (select relrowsecurity from pg_class where oid = 'public.gate_probe'::regclass) then raise exception 'a new table is not protected'; end if; end $$;
select 'PASS  a new table gets row-level security by itself (ensure_rls works)';
do $$ begin
  if exists (select 1 from pg_catalog.pg_namespace n, (values ('anon'), ('authenticated')) r(name)
             where n.nspname !~ '^(pg_|information_schema$|public$|auth$|storage$|extensions$|graphql|realtime$|_realtime$|supabase_functions$)' and has_schema_privilege(r.name, n.oid, 'usage'))
  then raise exception 'a schema that is not part of the app is open to the API'; end if;
end $$;
select 'PASS  no other schema is open to the API';
rollback;
