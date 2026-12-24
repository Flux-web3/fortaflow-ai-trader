-- Rollback for 0032 (deletion coverage). LOCAL OR STAGING ONLY; never production without a
-- separate owner decision. 0032 has not been applied to production.
--
-- Account deletion must be OFF first, and stay off: this puts back the 0029 check that cannot see
-- a copy outside `public`.
--
-- REFUSES while receipts exist: it drops what they say about blockers and outside copies. Save
-- them with scripts/ops/account-deletion.ts, then opt in for this transaction:
--   set local fortaflow.rollback_discard_deletion_receipts = 'on';
do $$
begin
  if to_regclass('public.deletion_replays') is not null then
    raise exception '0032 rollback refused: roll back 0033 first; it uses these objects.' using errcode = '55000';
  end if;
  if coalesce(current_setting('fortaflow.rollback_discard_deletion_receipts', true), '') <> 'on'
     and exists (select 1 from public.account_deletion_receipts) then
    raise exception '0032 rollback refused: account deletion receipts exist. Save them, then set fortaflow.rollback_discard_deletion_receipts = ''on''.'
      using errcode = '55000';
  end if;
end;
$$;

drop trigger if exists refuse_file_without_account on storage.objects;
drop function if exists public.refuse_file_without_account();

-- The two 0029 functions, exactly as 0029 defines them.

create or replace function public.account_footprint(p_user uuid)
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
create or replace function public.accounts_due_for_redeletion()
returns table (user_id uuid) language sql stable security definer set search_path = '' as $$
  select u.id from auth.users u
  where exists (select 1 from public.account_deletion_receipts r
                where r.subject_digest = public.account_subject_digest(u.id)
                  and r.status in ('completed', 'incomplete'))
$$;

drop function if exists public.deletion_replay_check();
drop function if exists public.load_deletion_records(jsonb);
drop trigger if exists account_deletion_receipts_final on public.account_deletion_receipts;
drop function if exists public.account_deletion_receipts_final();
drop function if exists public.my_data_coverage();
drop function if exists public.account_erase_login_traces(uuid, text[]);
drop function if exists public.account_end_sessions(uuid);
drop function if exists public.account_use_session(uuid, uuid);
drop function if exists public.account_data_audit(uuid, text[]);
drop function if exists public.account_identifiers(uuid);
drop function if exists public.personal_data_unsearchable(oid);
drop function if exists public.personal_data_places();
drop table if exists public.personal_data_registry;

update public.account_deletion_receipts set reason_code = null
where reason_code in ('coverage_unknown', 'copies_remain', 'audit_failed', 'record_failed', 'sessions_failed');
alter table public.account_deletion_receipts
  drop constraint account_deletion_receipts_completed_is_clean,
  add constraint account_deletion_receipts_completed_is_clean check (status <> 'completed' or residual = '{}'::jsonb),
  drop constraint account_deletion_receipts_reason_code_check,
  add constraint account_deletion_receipts_reason_code_check
    check (reason_code in ('remote_cleanup_failed', 'storage_failed', 'auth_delete_failed', 'residual_found')),
  drop column deleting_at, drop column blockers, drop column mentioned, drop column record_copies,
  drop column deletion_no, drop column loaded_at;
