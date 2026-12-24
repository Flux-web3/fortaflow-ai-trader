-- ===========================================================================
-- 0029 - SPR-09: account deletion evidence (FFB-048, FFB-022)
--
-- WHY
-- Deleting an auth user cascades through every table that references it, but files do not
-- follow: storage.objects has no key to auth.users, so journal screenshots would survive.
-- A row-only check is not enough. This migration adds the two things the `account-data`
-- edge function needs to delete an account and prove it:
--   * account_footprint(user): everything still held for a user, found from the catalog so a
--     table added later is covered without editing this function;
--   * account_deletion_receipts: a record that a deletion ran and what it left, holding NO
--     identity - only a SHA-256 of the (random) user id, so that after a restore from backup
--     the same deletions can be found and applied again (accounts_due_for_redeletion).
--
-- It deletes nothing itself and changes no existing object. Only service_role can use it.
-- INDEPENDENCE: depends on 0001 and 0015 only.
-- RETENTION: how long receipts are kept is an open owner/legal decision; nothing purges them.
-- ===========================================================================

create table public.account_deletion_receipts (
  id              uuid primary key default gen_random_uuid(),
  subject_digest  text not null check (subject_digest ~ '^[0-9a-f]{64}$'),
  status          text not null default 'started' check (status in ('started', 'completed', 'incomplete', 'blocked')),
  requested_at    timestamptz not null default now(),
  finished_at     timestamptz,
  rows_before     jsonb not null default '{}'::jsonb,
  residual        jsonb not null default '{}'::jsonb,
  files_deleted   integer not null default 0 check (files_deleted >= 0),
  remote_unresolved integer not null default 0 check (remote_unresolved >= 0),
  reason_code     text check (reason_code in ('remote_cleanup_failed', 'storage_failed', 'auth_delete_failed', 'residual_found')),
  constraint account_deletion_receipts_finished check ((status = 'started') = (finished_at is null)),
  constraint account_deletion_receipts_completed_is_clean check (status <> 'completed' or residual = '{}'::jsonb)
);
comment on table public.account_deletion_receipts is
  'SPR-09: evidence that an account deletion ran. No identity: subject_digest is sha256(user id), used only to re-apply deletions after a restore.';
create index account_deletion_receipts_digest_idx on public.account_deletion_receipts (subject_digest);
alter table public.account_deletion_receipts enable row level security;
revoke all on public.account_deletion_receipts from public, anon, authenticated;
grant select, insert, update on public.account_deletion_receipts to service_role;
revoke delete, truncate on public.account_deletion_receipts from service_role;

create function public.account_subject_digest(p_user uuid)
returns text language sql immutable strict set search_path = '' as $$
  select pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(p_user::text, 'UTF8')), 'hex')
$$;

-- { "public.journal_entries": 12, "storage.objects": 3, "auth.users": 1 }: only non-zero.
-- A public column counts when it is named user_id or has a foreign key to auth.users.
create function public.account_footprint(p_user uuid)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare
  c record;
  n bigint;
  v_out jsonb := '{}'::jsonb;
begin
  if p_user is null then raise exception 'which user?' using errcode = '22004'; end if;
  for c in
    select format('%I.%I', ns.nspname, cl.relname) as tbl,
           string_agg(format('%I = $1', a.attname), ' or ' order by a.attnum) as pred
    from pg_catalog.pg_class cl
    join pg_catalog.pg_namespace ns on ns.oid = cl.relnamespace
    join pg_catalog.pg_attribute a on a.attrelid = cl.oid and a.attnum > 0 and not a.attisdropped
                                  and a.atttypid = 'pg_catalog.uuid'::regtype
    where ns.nspname = 'public' and cl.relkind in ('r', 'p')
      and (a.attname = 'user_id' or exists (
            select 1 from pg_catalog.pg_constraint k
            where k.conrelid = cl.oid and k.contype = 'f' and k.confrelid = 'auth.users'::regclass
              and k.conkey = array[a.attnum]))
    group by 1 order by 1
  loop
    execute format('select count(*) from %s where %s', c.tbl, c.pred) into n using p_user;
    if n > 0 then v_out := v_out || jsonb_build_object(c.tbl, n); end if;
  end loop;
  select count(*) into n from storage.objects o where o.name like p_user::text || '/%';
  if n > 0 then v_out := v_out || jsonb_build_object('storage.objects', n); end if;
  select count(*) into n from auth.users u where u.id = p_user;
  if n > 0 then v_out := v_out || jsonb_build_object('auth.users', n); end if;
  select count(*) into n from auth.sessions s where s.user_id = p_user;
  if n > 0 then v_out := v_out || jsonb_build_object('auth.sessions', n); end if;
  select count(*) into n from auth.identities i where i.user_id = p_user;
  if n > 0 then v_out := v_out || jsonb_build_object('auth.identities', n); end if;
  return v_out;
end;
$$;

-- After a restore, a backup taken before a deletion brings the account back. Load the saved
-- receipts first (docs/operations/backup-restore-runbook.md), then delete these again.
create function public.accounts_due_for_redeletion()
returns table (user_id uuid) language sql stable security definer set search_path = '' as $$
  select u.id from auth.users u
  where exists (select 1 from public.account_deletion_receipts r
                where r.subject_digest = public.account_subject_digest(u.id)
                  and r.status in ('completed', 'incomplete'))
$$;

revoke execute on function public.account_subject_digest(uuid) from public, anon, authenticated;
revoke execute on function public.account_footprint(uuid) from public, anon, authenticated;
revoke execute on function public.accounts_due_for_redeletion() from public, anon, authenticated;
grant execute on function public.account_subject_digest(uuid) to service_role;
grant execute on function public.account_footprint(uuid) to service_role;
grant execute on function public.accounts_due_for_redeletion() to service_role;
