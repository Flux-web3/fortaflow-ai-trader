-- ===========================================================================
-- 0032 - account deletion that refuses to finish while it cannot account for a table
--
-- WHY
-- 0029 looked for a person in `public`, in a table column named user_id or with a key to the
-- login. A copy anywhere else was invisible: production's `backup_20261213` (13 December 2026)
-- holds profiles and strategies with no keys at all, and a deletion reported "completed" with
-- the person's name and email still in it.
--
-- WHAT
--   * personal_data_registry: every schema, table, bucket and database that has been looked at,
--     and what it holds. Anything NOT listed stops a deletion. A migration that adds a table adds
--     its row here in the same file; tests/sql/deletion_coverage.sql fails otherwise.
--   * account_data_audit(): searches the whole content of every table in every schema for the
--     person's id and contact details, whatever the columns are called.
--   * my_data_coverage(): what the signed-in person's export has to account for.
--   * receipts gain what a record outside this database needs; load_deletion_records() and
--     deletion_replay_check() apply those records to a restored backup.
--   * no file can be added to the folder of an account that is gone, by a session or an upload
--     link that outlived it.
--
-- It deletes nothing and does not touch backup_20261213. INDEPENDENCE: needs 0029 only; the
-- registry lists tables of other migrations, and an entry for an absent table does nothing.
-- ===========================================================================

-- 1. The registry -------------------------------------------------------------------------
create table public.personal_data_registry (
  kind          text not null check (kind in ('schema', 'table', 'bucket', 'database')),
  name          text not null,
  -- account: rows go with the login, by key.   trace: login history account_erase_login_traces()
  -- removes.   file: the Storage index; files are removed through the Storage API.
  -- copy: a disconnected copy. Nothing removes it automatically, so a person in it blocks.
  -- none: holds nobody. Still searched.
  class         text check (class in ('account', 'trace', 'file', 'copy', 'none')),
  -- Columns that hold the person's id.
  owner_columns text[] not null default '{}',
  -- Columns that look like a link to a person, or are one, and were judged not to own the row.
  reviewed      text[] not null default '{}',
  note          text,
  primary key (kind, name),
  constraint personal_data_registry_class check ((kind = 'table') = (class is not null)),
  constraint personal_data_registry_copy_has_owner check (class <> 'copy' or cardinality(owner_columns) > 0)
);
comment on table public.personal_data_registry is
  'Every place that may hold personal data, and what it holds. Deletion refuses to finish while anything is missing from it. Changed by migrations only.';
alter table public.personal_data_registry enable row level security;
revoke all on public.personal_data_registry from public, anon, authenticated, service_role;
grant select on public.personal_data_registry to service_role;

insert into public.personal_data_registry (kind, name)
select 'schema', unnest(array['public', 'auth', 'storage', 'realtime', '_realtime', 'extensions', 'graphql',
  'graphql_public', 'pgbouncer', 'vault', 'supabase_migrations', 'supabase_functions'])
union all select 'bucket', 'journal-images'
-- `_supabase` and `storage_vectors` are the local stack's own.
union all select 'database', unnest(array['postgres', '_supabase', 'storage_vectors']);
insert into public.personal_data_registry (kind, name, note) values
  ('schema', 'backup_20261213', 'Obsolete copy made before the 13 December 2026 release. Remove only after a verified backup and restore, with the owner''s approval.');

insert into public.personal_data_registry (kind, name, class, owner_columns)
select 'table', 'public.' || t, 'account', array['user_id'] from unnest(array[
  'adherence_violations', 'alerts', 'backtest_attempts', 'backtest_trades', 'backtests', 'broker_connections',
  'broker_credentials', 'broker_trades', 'connector_devices', 'connector_pairings', 'journal_entries',
  'journal_entry_images', 'journal_import_batches', 'journal_import_rows', 'product_events',
  'product_measurement_consents', 'product_measurement_exclusions', 'provider_accounts', 'provider_balances',
  'provider_connections', 'provider_credentials', 'provider_executions', 'provider_instruments', 'provider_orders',
  'provider_positions', 'provider_sync_cursors', 'provider_sync_jobs', 'provider_transactions', 'strategies',
  'strategy_drafts', 'strategy_imports', 'strategy_version_confirmations', 'strategy_versions', 'stress_tests',
  'trade_adherence', 'vie_alert_deliveries', 'vie_alert_evaluations', 'vie_alert_events', 'vie_alert_rules',
  'vie_watchlist_items', 'vie_watchlists']) t
union all
select 'table', 'auth.' || t, 'account', array['user_id'] from unnest(array[
  'mfa_factors', 'mfa_recovery_code_sets', 'oauth_authorizations', 'oauth_consents',
  'one_time_tokens', 'sessions', 'webauthn_challenges', 'webauthn_credentials']) t
union all
-- Rows of these belong to a row above and go with it.
select 'table', 'auth.' || t, 'account', '{}'::text[] from unnest(array[
  'mfa_amr_claims', 'mfa_challenges', 'mfa_recovery_codes', 'saml_relay_states']) t
union all
select 'table', t, 'none', '{}'::text[] from unnest(array[
  'public.account_deletion_receipts', 'public.approved_evaluation_sources',
  'public.product_event_types', 'public.product_measurement_settings', 'public.vie_alert_run_lease',
  'public.vie_alert_runs', 'public.vie_observations',
  'auth.instances', 'auth.oauth_client_states', 'auth.oauth_clients',
  'auth.saml_providers', 'auth.schema_migrations', 'auth.scim_tokens', 'auth.sso_domains', 'auth.sso_providers',
  '_realtime.extensions', '_realtime.feature_flags', '_realtime.schema_migrations',
  'realtime.messages', 'realtime.schema_migrations', 'realtime.subscription',
  'storage.bucket_lifecycle_states', 'storage.buckets_analytics', 'storage.buckets_vectors',
  'storage.iceberg_namespaces', 'storage.iceberg_tables', 'storage.lifecycle_abandoned_artifacts',
  'storage.migrations', 'storage.vector_indexes', 'supabase_functions.hooks', 'supabase_functions.migrations',
  'vault.secrets']) t;

insert into public.personal_data_registry (kind, name, class, owner_columns, reviewed, note) values
  ('table', 'public.profiles', 'account', '{id}', '{email}', null),
  ('table', 'public.journal_entry_events', 'account', '{user_id}', '{actor}', 'actor is a kind of actor, not a person'),
  ('table', 'public.ops_thresholds', 'none', '{}', '{owner}', 'owner names a role'),
  ('table', 'auth.users', 'account', '{id}', '{email}', null),
  ('table', 'auth.identities', 'account', '{user_id}', '{email}', null),
  ('table', 'auth.refresh_tokens', 'trace', '{user_id}', '{}', 'follows its session; an old one may have none'),
  ('table', 'auth.flow_state', 'trace', '{user_id}', '{}', 'sign-in attempts; no key to the login'),
  ('table', 'auth.audit_log_entries', 'trace', '{}', '{}', 'sign-in history as JSON; holds ids and email addresses'),
  ('table', 'public.personal_data_registry', 'none', '{}', '{owner_columns}', 'column names'),
  ('table', '_realtime.tenants', 'none', '{}', '{max_concurrent_users}', 'a limit'),
  ('table', 'auth.custom_oauth_providers', 'none', '{}', '{email_optional,userinfo_url}', 'settings'),
  ('table', 'auth.scim_users', 'none', '{}', '{user_id,user_name}', 'company sign-in, unused; keeps the name when the login goes, so a match blocks'),
  ('table', 'storage.objects', 'file', '{}', '{owner,owner_id}', null),
  -- Hosted projects have this column and a local stack does not. Empty in production; a match blocks.
  ('table', 'supabase_migrations.schema_migrations', 'none', '{}', '{created_by}', 'who ran a migration'),
  ('table', 'backup_20261213.schema_migrations', 'none', '{}', '{created_by}', 'who ran a migration'),
  ('table', 'storage.buckets', 'none', '{}', '{owner,owner_id}', null),
  ('table', 'storage.s3_multipart_uploads', 'none', '{}', '{owner_id,user_metadata}', 'unfinished uploads; a match blocks'),
  ('table', 'storage.s3_multipart_uploads_parts', 'none', '{}', '{owner_id}', 'unfinished uploads; a match blocks'),
  ('table', 'backup_20261213.profiles', 'copy', '{id}', '{email}', null),
  ('table', 'backup_20261213.strategies', 'copy', '{user_id}', '{}', null),
  ('table', 'backup_20261213.strategy_versions', 'copy', '{user_id}', '{}', null),
  ('table', 'backup_20261213.backtests', 'copy', '{user_id}', '{}', null),
  ('table', 'backup_20261213.backtest_trades', 'copy', '{user_id}', '{}', null);

-- 2. Every place there is, and what is wrong with it --------------------------------------
-- `row_security = off` here and below: a policy that would hide rows raises an error instead, so
-- a hidden row can never look like an absent one.
-- `problem` null means the place was looked at and still is what the registry says.
create function public.personal_data_places()
returns table (place text, relid oid, class text, owner_columns text[], problem text)
language sql stable security definer set search_path = '' set row_security = off as $$
  with rel as (
    select c.oid, c.relkind, n.nspname || '.' || c.relname as place,
           r.class, coalesce(r.owner_columns, '{}') as owners, coalesce(r.reviewed, '{}') as reviewed
    from pg_catalog.pg_class c
    join pg_catalog.pg_namespace n on n.oid = c.relnamespace
    -- A dot inside a name could imitate another table's entry, so such a name never matches.
    left join public.personal_data_registry r on r.kind = 'table' and r.name = n.nspname || '.' || c.relname
      and pg_catalog.strpos(n.nspname || c.relname, '.') = 0
    where c.relkind in ('r', 'p', 'm', 'f')
      -- Partitions are read through their parent, except a foreign one.
      and (not c.relispartition or c.relkind = 'f')
      and n.nspname !~ '^pg_(toast|temp)'
      -- Postgres's own tables have low ids; anything else in its schemas was put there.
      and (n.nspname not in ('pg_catalog', 'information_schema') or c.oid >= 16384)
  )
  select rel.place, rel.oid, rel.class, rel.owners, case
    when rel.relkind = 'f' then 'foreign_table'
    when rel.class is null then 'unknown_table'
    when exists (select 1 from pg_catalog.unnest(rel.owners) o where not exists (
           select 1 from pg_catalog.pg_attribute a where a.attrelid = rel.oid and a.attname = o and not a.attisdropped))
      then 'owner_column_missing'
    when exists (
           select 1 from pg_catalog.pg_attribute a
           where a.attrelid = rel.oid and a.attnum > 0 and not a.attisdropped
             and a.attname <> all (rel.owners || rel.reviewed)
             and (a.attname in ('user_id', 'owner', 'owner_id', 'account_owner', 'created_by', 'updated_by', 'actor',
                                'actor_id', 'profile_id', 'customer_id', 'email', 'user_email')
                  or exists (select 1 from pg_catalog.pg_constraint k
                             where k.conrelid = rel.oid and k.contype = 'f' and a.attnum = any (k.conkey)
                               and k.confrelid = 'auth.users'::regclass)
                  -- Rows of these outlive the account, so anything that sounds like a person counts.
                  or (rel.class in ('none', 'copy') and a.attname ~ '(user|owner|mail|phone|author(_|$)|person|customer|member|contact|actor|profile|(full|first|last|display)_?name|created_by|updated_by|address)')
                  or (rel.class = 'none' and exists (
                        select 1 from pg_catalog.pg_constraint k join rel parent on parent.oid = k.confrelid
                        where k.conrelid = rel.oid and k.contype = 'f' and a.attnum = any (k.conkey)
                          and parent.class in ('account', 'trace')))))
      then 'undeclared_link'
    when rel.class = 'account' and rel.oid <> 'auth.users'::regclass and not exists (
           select 1 from pg_catalog.pg_constraint k join rel parent on parent.oid = k.confrelid
           where k.conrelid = rel.oid and k.contype = 'f' and k.confdeltype = 'c' and parent.class in ('account', 'trace'))
      then 'not_removed_with_login'
  end from rel
  union all
  select n.nspname, null, null, '{}', 'unknown_schema' from pg_catalog.pg_namespace n
  where n.nspname !~ '^pg_' and n.nspname <> 'information_schema'
    and not exists (select 1 from public.personal_data_registry r where r.kind = 'schema' and r.name = n.nspname)
  union all
  select 'bucket ' || b.id, null, null, '{}', 'unknown_bucket' from storage.buckets b
  where not exists (select 1 from public.personal_data_registry r where r.kind = 'bucket' and r.name = b.id)
  union all
  -- Deleting a file there leaves the old one behind. Read as JSON: older projects lack the column.
  select 'bucket ' || b.id, null, null, '{}', 'bucket_keeps_old_versions' from storage.buckets b
  where coalesce(to_jsonb(b) ->> 'versioning_status', 'DISABLED') <> 'DISABLED'
  union all
  -- A restored copy beside the live database holds everyone.
  select 'database ' || d.datname, null, null, '{}', 'unknown_database' from pg_catalog.pg_database d
  where d.datname not in ('template0', 'template1', pg_catalog.current_database())
    and not exists (select 1 from public.personal_data_registry r where r.kind = 'database' and r.name = d.datname)
  union all
  select 'large objects', null, null, '{}', 'unknown_table'
  where exists (select 1 from pg_catalog.pg_largeobject_metadata)
$$;

-- Binary and encrypted content (vault.secrets among it) cannot be searched, so in a table whose
-- rows outlive the account it is "unknown", not "nothing". Errors go to the caller.
create function public.personal_data_unsearchable(p_rel oid)
returns boolean language plpgsql stable security definer set search_path = '' set row_security = off as $$
declare
  v_any text;
  v_found boolean;
begin
  select string_agg(format('zz_row.%I is not null', a.attname), ' or ') into v_any from pg_catalog.pg_attribute a
    where a.attrelid = p_rel and a.attnum > 0 and not a.attisdropped and a.atttypid in ('bytea'::regtype, 'bytea[]'::regtype);
  if v_any is null then return false; end if;
  execute format('select exists (select 1 from %s as zz_row where %s)', p_rel::regclass, v_any) into v_found;
  return v_found;
end;
$$;

-- 3. Everything held for one person -------------------------------------------------------
-- The contact details to search for. Read BEFORE the login goes; the caller keeps them only in
-- memory, because nothing about the person may be stored to look for them later.
create function public.account_identifiers(p_user uuid)
returns text[] language sql stable security definer set search_path = '' set row_security = off as $$
  select coalesce(array_agg(distinct v), '{}') from (
    select pg_catalog.lower(x) v from auth.users u,
      unnest(array[u.email, u.email_change, u.phone, u.phone_change]::text[]) x where u.id = p_user
    union select pg_catalog.lower(p.email) from public.profiles p where p.id = p_user
    union select pg_catalog.lower(i.email) from auth.identities i where i.user_id = p_user
    -- The person's id at Google and the like. For an email login it is the user id.
    union select pg_catalog.lower(i.provider_id) from auth.identities i where i.user_id = p_user
  ) s where pg_catalog.length(v) >= 6
$$;

-- held:      place -> rows with the person's id or contact details.
-- manual:    the part of `held` that deleting the account will not remove.
-- mentioned: rows that belong to ANOTHER account and contain this person's details, such as
--            somebody's own note. Reported, not removed: they are the other person's data.
-- blockers:  places nobody has classified, or that could not be read. Never empty-handed success.
-- The API applies the longer time limit; without it a large database could never be checked.
create function public.account_data_audit(p_user uuid, p_identifiers text[] default null)
returns jsonb language plpgsql stable security definer
set search_path = '' set row_security = off set lock_timeout = '3s' set statement_timeout = '55s' as $$
declare
  p record;
  v_id text := replace(p_user::text, '-', '');
  v_patterns text[];
  v_match text;
  v_other text;
  v_mine bigint; v_theirs bigint; v_loose bigint;
  v_held jsonb := '{}'; v_manual jsonb := '{}'; v_mentioned jsonb := '{}'; v_blockers jsonb := '[]';
begin
  if p_user is null then raise exception 'which user?' using errcode = '22004'; end if;
  -- Whole addresses only: "ann@x.io" must not be found inside "joann@x.io".
  -- A phone number may be written with a "+", or with spaces, dots, dashes or brackets.
  select coalesce(array_agg(case when i ~ '^[0-9]+$' then '(^|[^0-9])' || regexp_replace(i, '([0-9])(?=[0-9])', '\1[ .()-]*', 'g') || '($|[^0-9])'
                            else '(^|[^a-z0-9._%+-])' || regexp_replace(lower(i), '([^a-z0-9@])', '\\\1', 'g')
                            || '($|[^a-z0-9.-]|[.-]($|[^a-z0-9]))' end), '{}')
    into v_patterns
    from unnest(coalesce(p_identifiers, public.account_identifiers(p_user))) i where length(i) >= 6;
  -- The whole row as text, so a renamed column or a value inside JSON is found too.
  v_match := '(strpos(replace(x.t, ''-'', ''''), $1) > 0 or exists (select 1 from unnest($2) q where x.t ~ q))';

  for p in select * from public.personal_data_places() order by place loop
    if p.problem is not null then
      v_blockers := v_blockers || jsonb_build_object('place', p.place, 'problem', p.problem);
    end if;
    -- A foreign table may be on another server. It blocks; it is not queried.
    if p.relid is null or p.problem is not distinct from 'foreign_table' then continue; end if;
    v_other := 'false';
    if p.class = 'account' and p.problem is null and cardinality(p.owner_columns) > 0 then
      select string_agg(format('zz_row.%I is not null and replace(zz_row.%1$I::text, ''-'', '''') <> $1', o), ' and ')
        into v_other from unnest(p.owner_columns) o;
    end if;
    begin
      execute format('select count(*) filter (where not o), count(*) filter (where o) from (
                        select (%s) as o from %s %s as zz_row, lateral (select lower(zz_row::text) as t) x where %s) s',
                     v_other, case when (select relkind from pg_catalog.pg_class where oid = p.relid) = 'r' then 'only' else '' end,
                     p.relid::regclass, v_match)
        into v_mine, v_theirs using v_id, v_patterns;
      if p.class in ('none', 'copy') and public.personal_data_unsearchable(p.relid) then
        v_blockers := v_blockers || jsonb_build_object('place', p.place, 'problem', 'unsearchable');
      end if;
    exception when others then
      v_blockers := v_blockers || jsonb_build_object('place', p.place, 'problem', 'unreadable', 'code', sqlstate);
      continue;
    end;
    if v_mine > 0 then v_held := v_held || jsonb_build_object(p.place, v_mine); end if;
    if v_theirs > 0 then v_mentioned := v_mentioned || jsonb_build_object(p.place, v_theirs); end if;
    if p.class = 'file' then
      -- Files are removed from the person's own folder. One that names them elsewhere is not.
      select count(*) into v_loose from storage.objects o
        where o.name like p_user::text || '/%' and exists (
          select 1 from public.personal_data_registry r where r.kind = 'bucket' and r.name = o.bucket_id);
      v_mine := greatest(v_mine - v_loose, 0);
    end if;
    if v_mine > 0 and coalesce(p.class, '') not in ('account', 'trace') then
      v_manual := v_manual || jsonb_build_object(p.place, v_mine);
    end if;
  end loop;
  return jsonb_build_object('held', v_held, 'manual', v_manual, 'mentioned', v_mentioned, 'blockers', v_blockers);
end;
$$;

-- The 0029 name keeps working, over the same search. A narrower answer must not exist.
create or replace function public.account_footprint(p_user uuid)
returns jsonb language sql stable security definer set search_path = '' as $$
  select public.account_data_audit(p_user) -> 'held'
$$;

-- Login history has no key to the login, so it survives the deletion. Only once the login is gone.
create function public.account_use_session(p_user uuid, p_session uuid)
returns boolean language plpgsql security definer set search_path = '' set row_security = off as $$
begin
  delete from auth.sessions where id = p_session and user_id = p_user;
  return found;
end;
$$;
comment on function public.account_use_session(uuid, uuid) is
  'Uses up the sign-in a deletion was asked with. True for exactly one caller, so a captured request is worth nothing.';

create function public.account_end_sessions(p_user uuid)
returns void language plpgsql security definer set search_path = '' set row_security = off as $$
begin
  if p_user is null then raise exception 'which user?' using errcode = '22004'; end if;
  delete from auth.refresh_tokens where user_id = p_user::text;
  delete from auth.sessions where user_id = p_user;
end;
$$;
comment on function public.account_end_sessions(uuid) is
  'Signs the person out everywhere, just before their data is deleted. No session can be renewed afterwards.';

create function public.account_erase_login_traces(p_user uuid, p_identifiers text[])
returns void language plpgsql security definer set search_path = '' set row_security = off as $$
begin
  if p_user is null then raise exception 'which user?' using errcode = '22004'; end if;
  if exists (select 1 from auth.users where id = p_user) then
    raise exception 'the login still exists' using errcode = '55000';
  end if;
  delete from auth.refresh_tokens where user_id = p_user::text;
  delete from auth.flow_state where user_id = p_user;
  delete from auth.audit_log_entries a
  where strpos(lower(a.payload::text), p_user::text) > 0
     or exists (select 1 from unnest(p_identifiers) i
                where length(i) >= 6 and strpos(lower(a.payload::text), to_json(lower(i))::text) > 0);
end;
$$;

-- 4. What an export has to account for ----------------------------------------------------
-- The same search as a deletion makes, so an export cannot know less than a deletion does. Rows of
-- a registered copy are returned because the app cannot reach that schema. Unknown places are only
-- counted by kind: their names, and what they hold, are nobody's business outside the team.
create function public.my_data_coverage()
returns jsonb language plpgsql stable security definer set search_path = '' set row_security = off as $$
declare
  p record;
  v_rows jsonb;
  v_user uuid := auth.uid();
  v_audit jsonb;
  v_copies jsonb := '{}';
begin
  if v_user is null then raise exception 'sign in first' using errcode = '28000'; end if;
  v_audit := public.account_data_audit(v_user);
  for p in select q.*, (select string_agg(format('zz_row.%I::text = $1', o), ' or ') from unnest(q.owner_columns) o) as mine
           from public.personal_data_places() q where q.problem is null and q.class = 'copy' order by place loop
    begin
      execute format('select coalesce(jsonb_agg(to_jsonb(zz_row)), ''[]'') from %s as zz_row where %s', p.relid::regclass, p.mine)
        into v_rows using v_user::text;
    exception when insufficient_privilege or lock_not_available then
      continue;  -- already among the blockers
    end;
    if v_rows <> '[]' then v_copies := v_copies || jsonb_build_object(p.place, v_rows); end if;
  end loop;
  return jsonb_build_object('copies', v_copies,
    'held', (select coalesce(jsonb_object_agg(h.key, h.value), '{}') from jsonb_each(v_audit -> 'held') h
             where exists (select 1 from public.personal_data_registry r where r.kind = 'table' and r.name = h.key)),
    'unchecked', (select coalesce(jsonb_object_agg(problem, c), '{}') from (
                    select b ->> 'problem' as problem, count(*) c from jsonb_array_elements(v_audit -> 'blockers') b group by 1) s));
end;
$$;

-- 5. Receipts that can leave the database and come back -------------------------------------
alter table public.account_deletion_receipts
  add column deleting_at timestamptz,
  add column blockers jsonb not null default '[]'::jsonb,
  add column mentioned jsonb not null default '{}'::jsonb,
  add column record_copies integer not null default 0 check (record_copies >= 0),
  add column deletion_no bigint,
  add column loaded_at timestamptz,
  drop constraint account_deletion_receipts_reason_code_check,
  add constraint account_deletion_receipts_reason_code_check check (reason_code in
    ('remote_cleanup_failed', 'storage_failed', 'auth_delete_failed', 'residual_found',
     'coverage_unknown', 'copies_remain', 'audit_failed', 'record_failed', 'sessions_failed')),
  drop constraint account_deletion_receipts_completed_is_clean;
-- A deletion the 0029 check called complete was never proved: say so.
update public.account_deletion_receipts set deleting_at = requested_at where status in ('completed', 'incomplete');
update public.account_deletion_receipts set status = 'incomplete', reason_code = 'coverage_unknown' where status = 'completed';
alter table public.account_deletion_receipts
  add constraint account_deletion_receipts_completed_is_clean check
    (status <> 'completed' or (residual = '{}'::jsonb and blockers = '[]'::jsonb and (record_copies >= 2 or loaded_at is not null)));
comment on column public.account_deletion_receipts.deleting_at is
  'Set just before anything is removed. A receipt still "started" with this set may be a finished deletion.';
comment on column public.account_deletion_receipts.record_copies is
  'How many places outside this database confirmed this record. Completed needs two.';
comment on column public.account_deletion_receipts.deletion_no is
  'Counts deletions that reached the point of no return, so a record missing from every outside place leaves a gap.';
comment on column public.account_deletion_receipts.loaded_at is
  'When this record was last read from outside, after a restore. scripts/ops/restore-open.sql needs one read since it was closed.';


-- Final once finished, with two exceptions: the time it was read from outside; and when only the
-- outside record was missing, it becomes complete once two places have it.
create function public.account_deletion_receipts_final()
returns trigger language plpgsql set search_path = '' as $$
begin
  if new.id <> old.id or new.subject_digest <> old.subject_digest or (old.finished_at is not null
       and to_jsonb(new) - 'loaded_at' <> to_jsonb(old) - 'loaded_at' and not (
       new.record_copies >= 2 and old.status = 'incomplete' and old.reason_code = 'record_failed' and new.status = 'completed'
       and to_jsonb(new) - '{status,reason_code,record_copies}'::text[] = to_jsonb(old) - '{status,reason_code,record_copies}'::text[])) then
    raise exception 'a finished deletion receipt cannot be changed' using errcode = '55000';
  end if;
  if new.deleting_at is not null and old.deleting_at is null and new.deletion_no is null then
    -- Not a sequence: a rolled-back transaction would leave a gap that means nothing.
    perform pg_advisory_xact_lock(320032);
    select coalesce(max(deletion_no), 0) + 1 into new.deletion_no from public.account_deletion_receipts;
  end if;
  return new;
end;
$$;
create trigger account_deletion_receipts_final before update on public.account_deletion_receipts
  for each row execute function public.account_deletion_receipts_final();

-- Records kept outside, put back into a restored database. Safe to repeat and to merge from
-- several places: a finished state wins over an unfinished one, and a contradiction stops it.
create function public.load_deletion_records(p_records jsonb)
returns integer language plpgsql security definer set search_path = '' as $$
declare
  v public.account_deletion_receipts;
  o public.account_deletion_receipts;
  n integer := 0;
begin
  perform pg_advisory_xact_lock(320032);  -- two operators at once; later deletions count on from here
  if jsonb_typeof(p_records) is distinct from 'array' then raise exception 'expected a list of records' using errcode = '22023'; end if;
  for v in select r.id, r.subject_digest, r.status, r.requested_at, r.finished_at, '{}'::jsonb as rows_before,
                  r.residual, r.files_deleted, r.remote_unresolved, r.reason_code, r.deleting_at, r.blockers,
                  r.mentioned, 0 as record_copies, r.deletion_no, now() as loaded_at
           from jsonb_populate_recordset(null::public.account_deletion_receipts, p_records) r
           order by r.finished_at nulls first loop
    select * into o from public.account_deletion_receipts where id = v.id;
    if not found then
      insert into public.account_deletion_receipts values (v.*);
      n := n + 1;
    elsif o.subject_digest <> v.subject_digest or (o.finished_at is not null and v.finished_at is not null and o.status <> v.status
          -- The same deletion, before and after its record was saved in enough places.
          and not ((o.status = 'completed' and v.status = 'incomplete' and v.reason_code is not distinct from 'record_failed')
                or (v.status = 'completed' and o.status = 'incomplete' and o.reason_code is not distinct from 'record_failed'))) then
      raise exception 'record % contradicts the one already here', v.id using errcode = '23505';
    elsif o.finished_at is null and (v.finished_at is not null or (o.deleting_at is null and v.deleting_at is not null)) then
      update public.account_deletion_receipts set status = v.status, finished_at = v.finished_at, residual = v.residual,
        files_deleted = v.files_deleted, remote_unresolved = v.remote_unresolved, reason_code = v.reason_code,
        deleting_at = v.deleting_at, blockers = v.blockers, mentioned = v.mentioned, deletion_no = v.deletion_no, loaded_at = v.loaded_at
      where id = v.id;
      n := n + 1;
    else
      update public.account_deletion_receipts set loaded_at = v.loaded_at where id = v.id;
    end if;
  end loop;
  return n;
end;
$$;

-- 6. After a restore ------------------------------------------------------------------------
-- due:       people whose deletion finished and who are somewhere in this database again, in any
--            table of any schema, with or without a login. Another person's note that names
--            them does not count (`mentioned` in the audit).
-- undecided: receipts whose deletion may or may not have finished. A person decides.
-- problems:  places that could not be judged, and numbers with no record. A record lost before the
--            first or after the last one known here cannot be noticed.
-- A restored database must not serve anyone until all three are empty.
create function public.deletion_replay_check()
returns jsonb language plpgsql stable security definer
set search_path = '' set row_security = off set lock_timeout = '3s' set statement_timeout = '55s' as $$
declare
  p record;
  v_ids uuid[];
  v_all uuid[] := '{}';
  v_digests text[];
  v_problems jsonb := '[]';
  v_finished text[];
  v_back text[];
begin
  -- Not the ones refused before anything started: those people are still customers.
  select coalesce(array_agg(distinct subject_digest), '{}') into v_digests from public.account_deletion_receipts
    where status in ('completed', 'incomplete') or deleting_at is not null;
  -- An "incomplete" receipt still has its login only when deleting the login is what failed.
  select coalesce(array_agg(distinct subject_digest), '{}') into v_finished from public.account_deletion_receipts
    where status = 'completed' or (status = 'incomplete' and reason_code is distinct from 'auth_delete_failed');
  for p in select * from public.personal_data_places() order by place loop
    if p.problem is not null then
      v_problems := v_problems || jsonb_build_object('place', p.place, 'problem', p.problem);
    end if;
    if p.relid is null or p.problem is not distinct from 'foreign_table' then continue; end if;
    begin
      execute format($q$select array_agg(u) from (
          select distinct (regexp_matches(lower(zz_row::text), '[0-9a-f]{8}-?(?:[0-9a-f]{4}-?){3}[0-9a-f]{12}', 'g'))[1]::uuid u
          from %s as zz_row) s where public.account_subject_digest(u) = any ($1)$q$, p.relid::regclass)
        into v_ids using v_digests;
      v_all := v_all || coalesce(v_ids, '{}');
      if p.class in ('none', 'copy') and public.personal_data_unsearchable(p.relid) then
        v_problems := v_problems || jsonb_build_object('place', p.place, 'problem', 'unsearchable');
      end if;
    exception when others then
      v_problems := v_problems || jsonb_build_object('place', p.place, 'problem', 'unreadable', 'code', sqlstate);
    end;
  end loop;
  select v_problems || coalesce(jsonb_agg(jsonb_build_object('place', 'deletion record ' || g, 'problem', 'record_missing') order by g), '[]')
    into v_problems
    from (select min(deletion_no) lo, max(deletion_no) hi from public.account_deletion_receipts) x, generate_series(x.lo, x.hi) g
    where not exists (select 1 from public.account_deletion_receipts r where r.deletion_no = g);
  select coalesce(array_agg(distinct u), '{}') into v_all from unnest(v_all) u
    where public.account_data_audit(u) -> 'held' <> '{}'::jsonb;
  select coalesce(array_agg(public.account_subject_digest(u)), '{}') into v_back from unnest(v_all) u;
  return jsonb_build_object(
    'due', (select coalesce(jsonb_agg(distinct u), '[]') from unnest(v_all) u where public.account_subject_digest(u) = any (v_finished)),
    'undecided', (select coalesce(jsonb_agg(r.id order by r.requested_at), '[]') from public.account_deletion_receipts r
      where not r.subject_digest = any (v_finished)
        and ((r.status = 'started' and r.deleting_at is not null) or (r.status = 'incomplete' and r.reason_code = 'auth_delete_failed')
          -- Refused after it had started. Most likely still a customer, but two people should say so.
          or (r.status = 'blocked' and r.deleting_at is not null))
        and r.subject_digest = any (v_back)),
    'problems', v_problems);
end;
$$;
create or replace function public.accounts_due_for_redeletion()
returns table (user_id uuid) language sql stable security definer set search_path = '' as $$
  select u::uuid from jsonb_array_elements_text(public.deletion_replay_check() -> 'due') u
$$;

-- 7. A session outlives its account by up to an hour, and an upload link made before the deletion
--    by two; a link skips row security. Tables refuse both by key. Storage has none, so a file
--    could be added after the final check, or put back from a backup of the files.
create function public.refuse_file_without_account()
returns trigger language plpgsql security definer set search_path = '' as $$
declare
  v_owner text := lower(split_part(new.name, '/', 1));
begin
  if v_owner ~ '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$' then
    -- The lock makes a deletion wait for this upload, and its second clean-up then finds the file.
    perform 1 from public.profiles p where p.id = v_owner::uuid for key share;
    if not found then raise exception 'this account no longer exists' using errcode = '42501'; end if;
  end if;
  return new;
end;
$$;
create trigger refuse_file_without_account before insert or update of name, bucket_id on storage.objects
  for each row execute function public.refuse_file_without_account();

-- 8. Who may call what ----------------------------------------------------------------------
revoke execute on function public.personal_data_places(), public.account_identifiers(uuid),
  public.account_data_audit(uuid, text[]), public.account_erase_login_traces(uuid, text[]), public.account_end_sessions(uuid), public.account_use_session(uuid, uuid), public.my_data_coverage(),
  public.account_deletion_receipts_final(), public.personal_data_unsearchable(oid), public.refuse_file_without_account(),
  public.load_deletion_records(jsonb), public.deletion_replay_check()
  from public, anon, authenticated, service_role;
grant execute on function public.account_identifiers(uuid), public.account_data_audit(uuid, text[]),
  public.account_erase_login_traces(uuid, text[]), public.account_end_sessions(uuid), public.account_use_session(uuid, uuid), public.load_deletion_records(jsonb), public.deletion_replay_check()
  to service_role;
grant execute on function public.my_data_coverage() to authenticated;
