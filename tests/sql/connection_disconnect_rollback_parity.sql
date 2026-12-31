-- ===========================================================================
-- Rollback parity for 0031 (atomic, final disconnect).
--
-- supabase/rollback/0031_rollback.sql returns the public schema to exactly its pre-0031 state
-- (relations, columns, constraints, functions, policies, triggers, privileges), 0031 really
-- changed it in between, and the rows a disconnect retired stay retired after the rollback.
-- It also proves 0031's section 7: a connection that was already disconnected, with a device,
-- an unused code, a credential and jobs left behind, is cleaned up when 0031 is applied.
--
-- One transaction ending in ROLLBACK. Run from the repository root against a database at 0027
-- AND at 0024 (0031 depends on neither). stack.sh parity runs it at both.
-- ===========================================================================
begin;
select ('DISCONNECT PARITY: run this before 0031 is applied; found ' || proname)::uuid
from pg_proc where proname = 'provider_connection_fence';

create temporary table snap (phase text, item text, val text);

create function pg_temp.snapshot(p_phase text) returns void language sql as $$
  insert into pg_temp.snap (phase, item, val)
  select p_phase, format('relation %s', c.relname),
         c.relkind::text || ' rls=' || c.relrowsecurity || ' force=' || c.relforcerowsecurity || ' acl=' ||
         coalesce((select string_agg(x::text, ' ' order by x::text) from unnest(c.relacl) x), '<null>')
  from pg_class c join pg_namespace n on n.oid = c.relnamespace
  where n.nspname = 'public' and c.relkind in ('r', 'p', 'v', 'm', 'S', 'i')
  union all
  select p_phase, format('columns %s', c.relname),
         (select string_agg(a.attname || ':' || format_type(a.atttypid, a.atttypmod) || ':' || a.attnotnull,
                            ',' order by a.attnum)
            from pg_attribute a where a.attrelid = c.oid and a.attnum > 0 and not a.attisdropped)
  from pg_class c join pg_namespace n on n.oid = c.relnamespace
  where n.nspname = 'public' and c.relkind in ('r', 'p')
  union all
  select p_phase, format('constraint %s.%s', co.conrelid::regclass, co.conname), pg_get_constraintdef(co.oid)
  from pg_constraint co join pg_namespace n on n.oid = co.connamespace
  where n.nspname = 'public'
  union all
  select p_phase, format('function %s', p.oid::regprocedure),
         md5(pg_get_functiondef(p.oid)) || ' acl=' ||
         coalesce((select string_agg(x::text, ' ' order by x::text) from unnest(p.proacl) x), '<null>')
  from pg_proc p join pg_namespace n on n.oid = p.pronamespace
  where n.nspname = 'public' and p.prokind = 'f'
  union all
  select p_phase, format('policy %s.%s', pol.schemaname || '.' || pol.tablename, pol.policyname),
         pol.cmd || ' ' || array_to_string(pol.roles, ',') || ' ' || coalesce(pol.qual, '') || ' ' ||
         coalesce(pol.with_check, '')
  from pg_policies pol where pol.schemaname = 'public'
  union all
  select p_phase, format('trigger %s.%s', t.tgrelid::regclass, t.tgname), t.tgfoid::regproc::text || ' ' || t.tgenabled::text
  from pg_trigger t join pg_class c on c.oid = t.tgrelid join pg_namespace n on n.oid = c.relnamespace
  where n.nspname = 'public' and not t.tgisinternal
  union all
  select p_phase, format('privilege %s %s %s', r, c.relname, pr),
         has_table_privilege(r, c.oid, pr)::text
  from pg_class c join pg_namespace n on n.oid = c.relnamespace
  cross join unnest(array['public', 'anon', 'authenticated', 'service_role']) r
  cross join unnest(array['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE']) pr
  where n.nspname = 'public' and c.relkind = 'r';
$$;


insert into auth.users (id, email) values ('a0310000-0000-4000-8000-0000000000aa', 'parity@disc.test');
insert into public.provider_connections (id, user_id, provider_id, status) values
  ('a0310000-0000-4000-8000-000000000001', 'a0310000-0000-4000-8000-0000000000aa', 'metatrader5', 'disconnected'),
  ('a0310000-0000-4000-8000-000000000002', 'a0310000-0000-4000-8000-0000000000aa', 'metatrader5', 'connected');
insert into public.connector_devices (user_id, connection_id, token_hash)
select user_id, id, 'parity-' || id from public.provider_connections where user_id = 'a0310000-0000-4000-8000-0000000000aa';
insert into public.connector_pairings (user_id, connection_id, code_hash, expires_at)
select user_id, id, 'parity-' || id, now() + interval '1 hour' from public.provider_connections where user_id = 'a0310000-0000-4000-8000-0000000000aa';
insert into public.provider_credentials (connection_id, user_id, ciphertext, iv, key_version)
select id, user_id, 'x', 'y', '0123456789ab' from public.provider_connections where user_id = 'a0310000-0000-4000-8000-0000000000aa';
insert into public.provider_sync_jobs (user_id, connection_id, status)
select user_id, id, s::provider_job_status from public.provider_connections, unnest(array['running', 'failed']) s
where user_id = 'a0310000-0000-4000-8000-0000000000aa';

select pg_temp.snapshot('before');
\i supabase/migrations/0031_connection_disconnect.sql
select pg_temp.snapshot('after_0031');

create function pg_temp.live(p uuid) returns text language sql as $$
  select concat_ws(',', (select count(*) from public.connector_devices where connection_id = p and revoked_at is null),
    (select count(*) from public.connector_pairings where connection_id = p and expires_at > clock_timestamp()),
    (select count(*) from public.provider_credentials where connection_id = p),
    (select count(*) from public.provider_sync_jobs where connection_id = p and status <> 'cancelled')) $$;
select ('DISCONNECT PARITY FAIL: left behind on an old disconnected connection: ' || pg_temp.live('a0310000-0000-4000-8000-000000000001'))::uuid
where pg_temp.live('a0310000-0000-4000-8000-000000000001') <> '0,0,0,0'
   or (select disconnected_at from public.provider_connections where id = 'a0310000-0000-4000-8000-000000000001') is null;
select ('DISCONNECT PARITY FAIL: 0031 touched a connected connection: ' || pg_temp.live('a0310000-0000-4000-8000-000000000002'))::uuid
where pg_temp.live('a0310000-0000-4000-8000-000000000002') <> '1,1,1,2';

\i supabase/rollback/0031_rollback.sql
select pg_temp.snapshot('after_rollback');
select ('DISCONNECT PARITY FAIL: the rollback revived something: ' || pg_temp.live('a0310000-0000-4000-8000-000000000001'))::uuid
where pg_temp.live('a0310000-0000-4000-8000-000000000001') <> '0,0,0,0';

\echo 'Items that differ between before and after the rollback (empty means none):'
select coalesce(b.item, r.item) item, b.val as before, r.val as after_rollback
from (select * from snap where phase = 'before') b
full join (select * from snap where phase = 'after_rollback') r on r.item = b.item
where b.val is distinct from r.val order by 1;
select ('DISCONNECT PARITY FAIL: ' || count(*) || ' items differ after the rollback')::uuid
from (select * from snap where phase = 'before') b
full join (select * from snap where phase = 'after_rollback') r on r.item = b.item
where b.val is distinct from r.val having count(*) > 0;
select ('DISCONNECT PARITY FAIL: 0031 changed only ' || count(*) || ' items; the comparison is vacuous')::uuid
from (select * from snap where phase = 'before') b
full join (select * from snap where phase = 'after_0031') m on m.item = b.item
where b.val is distinct from m.val having count(*) < 25;
rollback;
