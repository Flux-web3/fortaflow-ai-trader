-- Rollback for 0033 (deletion history). LOCAL OR STAGING ONLY; never production without a separate
-- owner decision. 0033 has not been applied to production.
--
-- Account deletion must be OFF first, and stay off. Run this before 0032's.
--
-- REFUSES while receipts exist: it drops their links and where they are kept. Save them with
-- scripts/ops/account-deletion.ts, then opt in for this transaction:
--   set local fortaflow.rollback_discard_deletion_receipts = 'on';
do $$
begin
  if to_regclass('public.database_gate') is not null then
    raise exception '0033 rollback refused: roll back 0034 first; it uses these objects.' using errcode = '55000';
  end if;
  if coalesce(current_setting('fortaflow.rollback_discard_deletion_receipts', true), '') <> 'on'
     and exists (select 1 from public.account_deletion_receipts) then
    raise exception '0033 rollback refused: account deletion receipts exist. Save them, then set fortaflow.rollback_discard_deletion_receipts = ''on''.'
      using errcode = '55000';
  end if;
end;
$$;

drop trigger if exists note_credential_change on auth.users;
drop function if exists public.note_credential_change();
drop function if exists public.account_credentials_changed_at(uuid);
drop table if exists public.account_credential_changes;
drop function if exists public.record_deletion_replay(text, text);
drop table if exists public.deletion_replays;
drop function if exists public.deletion_history_check();
drop function if exists public.load_deletion_history(jsonb);
delete from public.personal_data_registry where name in ('public.account_credential_changes', 'public.deletion_replays');

-- The two 0032 functions, exactly as 0032 defines them.
create or replace function public.account_deletion_receipts_final()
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
create or replace function public.refuse_file_without_account()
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
drop function if exists public.deletion_chain(text, bigint, uuid, text, timestamptz);

alter table public.account_deletion_receipts disable trigger account_deletion_receipts_final;
update public.account_deletion_receipts set reason_code = 'record_failed' where reason_code = 'records_conflict';
alter table public.account_deletion_receipts enable trigger account_deletion_receipts_final;
alter table public.account_deletion_receipts
  drop constraint account_deletion_receipts_reason_code_check,
  add constraint account_deletion_receipts_reason_code_check check (reason_code in
    ('remote_cleanup_failed', 'storage_failed', 'auth_delete_failed', 'residual_found',
     'coverage_unknown', 'copies_remain', 'audit_failed', 'record_failed', 'sessions_failed')),
  drop column previous_chain, drop column chain, drop column record_places;
