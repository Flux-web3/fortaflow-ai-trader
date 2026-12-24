-- Is this database the one we expect, and may this login do what the release needs? READ-ONLY, one select, the same
-- in psql and in the Supabase SQL editor. Counts and names of ours only: no row, no person.
--
--   STOP    a backup would be incomplete or of the wrong thing. Nothing may go on.
--   NOTYET  a backup may be taken, but no migration may be applied.
--   NOTE    a person has to know this.
with
ours as (select n.oid, n.nspname from pg_namespace n where n.nspname !~ '^(pg_|information_schema$)'),
tables as (select c.oid, o.nspname, c.relname, c.relrowsecurity from pg_class c join ours o on o.oid = c.relnamespace where c.relkind in ('r', 'p')),
unreadable as (select count(*) n from tables t where t.nspname !~ '^(_realtime|realtime|supabase_functions)$'
  and not (has_schema_privilege(current_user, t.nspname, 'usage') and has_table_privilege(current_user, t.oid, 'select'))),
checks (no, bad, ok, what, why) as (values
  (1, 'STOP', current_user = 'postgres', 'signed in as postgres', 'signed in as ' || current_user),
  (2, 'STOP', current_setting('server_version_num')::int / 10000 = 17, 'Postgres 17', 'Postgres is ' || current_setting('server_version')),
  (3, 'STOP', not pg_is_in_recovery(), 'the main database, not a read-only copy', 'this is a read-only copy'),
  (4, 'STOP', (select rolbypassrls or rolsuper from pg_roles where rolname = current_user), 'may read past row-level security', 'row-level security would hide rows from the backup'),
  (5, 'STOP', (select n = 0 from unreadable), 'may read every table that a backup holds', (select n from unreadable) || ' tables cannot be read, so a backup would not be complete'),
  (6, 'STOP', not exists (select 1 from unnest(array['anon', 'authenticated', 'service_role', 'authenticator', 'supabase_auth_admin', 'supabase_storage_admin', 'supabase_admin']) r where to_regrole(r) is null), 'the 7 Supabase roles', 'a Supabase role is missing'),
  (7, 'STOP', not exists (select 1 from unnest(array['auth.users', 'auth.identities', 'auth.sessions', 'auth.refresh_tokens', 'auth.mfa_factors', 'storage.buckets', 'storage.objects', 'vault.secrets', 'supabase_migrations.schema_migrations']) t where to_regclass(t) is null), 'the Auth, Storage, Vault and migration tables', 'an Auth, Storage, Vault or migration table is missing'),
  (8, 'STOP', (select count(*) = 4 from pg_extension where extname in ('pgcrypto', 'uuid-ossp', 'supabase_vault', 'pg_stat_statements')), 'the 4 extensions', 'an extension is missing'),
  (9, 'STOP', exists (select 1 from tables where nspname = 'public') and not exists (select 1 from tables where nspname = 'public' and not relrowsecurity), 'row-level security on all ' || (select count(*) from tables where nspname = 'public') || ' public tables', 'a public table has no row-level security'),
  (10, 'STOP', exists (select 1 from pg_event_trigger where evtname = 'ensure_rls' and evtenabled = 'O'), 'ensure_rls is on', 'ensure_rls is missing or off'),
  (11, 'STOP', exists (select 1 from pg_trigger where tgname = 'on_auth_user_created' and tgrelid = to_regclass('auth.users') and tgenabled = 'O'), 'on_auth_user_created is on', 'on_auth_user_created is missing or off'),
  (12, 'STOP', (select count(*) = 4 from pg_policies where schemaname = 'storage' and tablename = 'objects' and policyname like 'journal images are % by their owner'), 'the 4 Storage policies', 'a Storage policy is missing'),
  (13, 'STOP', exists (select 1 from storage.buckets where id = 'journal-images' and not public), 'journal-images is private', 'the bucket journal-images is missing or public'),
  (14, 'STOP', not exists (select 1 from pg_policies where policyname like 'closed after a restore %'), 'not closed after a restore', 'this database is closed after a restore'),
  (20, 'NOTYET', has_schema_privilege(current_user, 'public', 'create'), 'may create in public', 'may not create in public'),
  (21, 'NOTYET', not exists (select 1 from pg_class c where c.relnamespace = 'public'::regnamespace and c.relkind in ('r', 'p') and not pg_has_role(current_user, c.relowner, 'usage')), 'owns the public tables', 'somebody else owns a public table'),
  (22, 'NOTYET', not exists (select 1 from unnest(array['auth.users', 'auth.identities', 'auth.sessions', 'auth.refresh_tokens', 'auth.mfa_factors', 'auth.webauthn_credentials', 'storage.objects']) t where to_regclass(t) is not null and not has_table_privilege(current_user, to_regclass(t), 'trigger')), 'may add triggers in Auth and Storage, for 0032 to 0034', 'may not add a trigger that 0032 to 0034 need'),
  (23, 'NOTYET', (select rolsuper or rolcreaterole and pg_has_role(current_user, 'authenticator', 'member with admin option') from pg_roles where rolname = current_user), 'may change the API''s settings, for gate-arm.sql', 'may not change the API''s settings, for gate-arm.sql'),
  (24, 'NOTYET', not exists (select 1 from pg_stat_activity where datname = current_database() and pid <> pg_backend_pid() and backend_type = 'client backend' and xact_start < now() - interval '5 minutes'), 'no transaction open for over 5 minutes', 'a transaction has been open for over 5 minutes; a migration would wait for it'),
  (25, 'NOTYET', not exists (select 1 from pg_db_role_setting s, unnest(s.setconfig) c where c like 'pgrst.db_pre_request=%' and c <> 'pgrst.db_pre_request=public.request_gate'), 'no other function in the way of the gate', 'the API already asks another function before each request')
),
notes (no, text) as (values
  (30, (select 'uploaded files, which a database backup does NOT hold: ' || count(*) from storage.objects)),
  (31, (select 'entries in Vault, which another project cannot read: ' || count(*) from vault.secrets)),
  (32, 'schemas that no migration of ours made: ' || coalesce((select string_agg(nspname, ', ' order by nspname) from ours where nspname !~ '^(public|auth|storage|vault|extensions|graphql|graphql_public|pgbouncer|realtime|_realtime|supabase_functions|supabase_migrations|supabase_etl.*|_analytics|_supavisor|net|cron)$'), 'none')),
  (33, 'size of the database: ' || pg_size_pretty(pg_database_size(current_database()))),
  (34, 'restore gate: ' || case when to_regclass('public.database_gate') is null then 'not installed' when exists (select 1 from pg_db_role_setting s, unnest(s.setconfig) c where c = 'pgrst.db_pre_request=public.request_gate') then 'armed' else 'not armed' end)
)
select line from (
  select no, case when coalesce(ok, false) then 'PASS    ' || what else rpad(bad, 8) || coalesce(why, what) end line from checks
  union all select no, 'NOTE    ' || text from notes) x order by no;
