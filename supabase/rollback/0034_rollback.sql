-- Rollback for 0034 (restore gate, checkpoints seen, upload holds). LOCAL OR STAGING ONLY; never
-- production without a separate owner decision. 0034 has not been applied to production.
--
-- Account deletion must be OFF first, and stay off. Run this before 0033's.
--
-- REFUSES while the gate is closed: this would open a restored database. It also switches the gate off,
-- which has to come first: the API would refuse everything if its function were missing.
do $$
begin
  if public.database_gate_state() = 'closed' then
    raise exception '0034 rollback refused: this database is closed after a restore. Open it with scripts/ops/restore-open.sql first.'
      using errcode = '55000';
  end if;
  -- As long as a deletion may still have upload links out, the protection stays.
  if exists (select 1 from public.account_upload_holds where began_at > now() - interval '2 hours 10 minutes') then
    raise exception '0034 rollback refused: a deletion began less than 2 h 10 min ago.' using errcode = '55000';
  end if;
  if exists (select 1 from pg_db_role_setting s where s.setrole = 'authenticator'::regrole and 'pgrst.db_pre_request=public.request_gate' = any (s.setconfig)) then
    alter role authenticator reset pgrst.db_pre_request;
  end if;
end;
$$;
notify pgrst, 'reload config';

drop trigger if exists refuse_while_closed on auth.users;
drop trigger if exists refuse_while_closed on auth.sessions;
drop trigger if exists refuse_while_closed on auth.refresh_tokens;
-- With its triggers, which are all that uses it. `postgres` may make one on Auth's passkey table and not
-- drop it there.
drop function if exists public.note_sign_in_method_change() cascade;

-- The function of 0032 and the one of 0033, exactly as they define them.
create or replace function public.account_end_sessions(p_user uuid)
returns void language plpgsql security definer set search_path = '' set row_security = off as $$
begin
  if p_user is null then raise exception 'which user?' using errcode = '22004'; end if;
  delete from auth.refresh_tokens where user_id = p_user::text;
  delete from auth.sessions where user_id = p_user;
end;
$$;
create or replace function public.refuse_file_without_account()
returns trigger language plpgsql security definer set search_path = '' as $$
declare
  v_owner text := lower(split_part(new.name, '/', 1));
begin
  if v_owner ~ '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$' then
    -- The lock makes a deletion wait for this upload, and its second clean-up then finds the file.
    perform 1 from public.profiles p where p.id = v_owner::uuid for key share;
    if not found then raise exception 'this account no longer exists' using errcode = '42501'; end if;
    if exists (select 1 from public.account_deletion_receipts r
               where r.subject_digest = public.account_subject_digest(v_owner::uuid)
                 and r.deleting_at > now() - interval '2 hours 10 minutes'
                 and not (r.status = 'blocked' and r.reason_code in ('record_failed', 'records_conflict'))) then
      raise exception 'this account is being deleted; files cannot be added for two hours' using errcode = '42501';
    end if;
  end if;
  return new;
end;
$$;

drop function if exists public.refuse_while_closed();
drop function if exists public.request_gate();
drop function if exists public.database_gate_state();
drop function if exists public.database_identity();
drop function if exists public.note_deletion_seal(text, integer, text, timestamptz);
drop table if exists public.database_gate;
drop table if exists public.deletion_seals;
drop table if exists public.account_upload_holds;
delete from public.personal_data_registry where name in ('public.database_gate', 'public.deletion_seals', 'public.account_upload_holds');

alter table public.account_deletion_receipts disable trigger account_deletion_receipts_final;
update public.account_deletion_receipts set reason_code = 'record_failed' where reason_code = 'history_unproven';
alter table public.account_deletion_receipts enable trigger account_deletion_receipts_final;
alter table public.account_deletion_receipts
  drop constraint account_deletion_receipts_reason_code_check,
  add constraint account_deletion_receipts_reason_code_check check (reason_code in
    ('remote_cleanup_failed', 'storage_failed', 'auth_delete_failed', 'residual_found', 'coverage_unknown',
     'copies_remain', 'audit_failed', 'record_failed', 'sessions_failed', 'records_conflict'));
