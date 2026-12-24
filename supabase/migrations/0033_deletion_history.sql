-- ===========================================================================
-- 0033 - deletion history that notices what is missing
--
-- WHY (each was reproduced on a local stack with 0032)
--   * A database put back to an earlier state gave the number of a lost deletion to the next one,
--     and nothing noticed. Now each deletion is linked to the one before it, and the outside
--     stores are asked before a new one starts (supabase/functions/account-data/history.ts).
--   * A session stolen days ago could set a new password, sign in with it, and so pass for a recent
--     sign-in. Now the time of such a change is known, and the function waits after one.
--   * An upload link made before a deletion worked for two hours after one that had stopped halfway.
--   * A restored database could be opened without any proof that the records were all there.
--
-- The links use no secret. They show a change to anybody who knows the last one; they do not stop
-- somebody who can rewrite every store AND the note of the last one.
--
-- INDEPENDENCE: needs 0032. Deletes nothing. ROLLBACK: supabase/rollback/0033_rollback.sql.
-- ===========================================================================

-- 1. Every deletion is linked to the one before ---------------------------------------------
alter table public.account_deletion_receipts
  add column previous_chain text check (previous_chain ~ '^[0-9a-f]{64}$'),
  add column chain text check (chain ~ '^[0-9a-f]{64}$'),
  add column record_places text[] default '{}',
  drop constraint account_deletion_receipts_reason_code_check,
  add constraint account_deletion_receipts_reason_code_check check (reason_code in
    ('remote_cleanup_failed', 'storage_failed', 'auth_delete_failed', 'residual_found', 'coverage_unknown',
     'copies_remain', 'audit_failed', 'record_failed', 'sessions_failed', 'records_conflict'));
comment on column public.account_deletion_receipts.chain is
  'Fingerprint of this deletion (number, receipt, who as a digest, when) and of the one before it. It does not cover how it ended.';
comment on column public.account_deletion_receipts.record_places is
  'Which outside places confirmed this record. One that no longer has it has lost it.';

-- Milliseconds, because the outside record has no more. The same text as chainOf() in records.ts.
create function public.deletion_chain(p_previous text, p_no bigint, p_id uuid, p_digest text, p_at timestamptz)
returns text language sql stable set search_path = '' as $$
  select pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(pg_catalog.concat_ws('|', coalesce(p_previous, ''), p_no, p_id, p_digest,
    pg_catalog.to_char(p_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')), 'UTF8')), 'hex')
$$;

-- Receipts from before: number the ones without a number, then link them all.
alter table public.account_deletion_receipts disable trigger account_deletion_receipts_final;
update public.account_deletion_receipts r set deletion_no = n.no from (
  select id, (select coalesce(max(deletion_no), 0) from public.account_deletion_receipts) + row_number() over (order by requested_at, id) as no
  from public.account_deletion_receipts where deleting_at is not null and deletion_no is null) n where n.id = r.id;
do $$
declare
  r record;
  v_last text;
begin
  for r in select * from public.account_deletion_receipts where deletion_no is not null order by deletion_no loop
    update public.account_deletion_receipts set previous_chain = v_last,
      chain = public.deletion_chain(v_last, r.deletion_no, r.id, r.subject_digest, r.deleting_at)
    where id = r.id returning chain into v_last;
  end loop;
end $$;
alter table public.account_deletion_receipts enable trigger account_deletion_receipts_final;

-- As in 0032, and it links. Final once finished; besides the exceptions of 0032, where a record is
-- kept may be added, and a link that was missing may be put in from an outside record.
create or replace function public.account_deletion_receipts_final()
returns trigger language plpgsql set search_path = '' as $$
declare
  v_free text[] := '{loaded_at,record_places}';
begin
  if old.chain is null and old.finished_at is not null then v_free := v_free || '{chain,previous_chain,deletion_no}'::text[]; end if;
  if new.id <> old.id or new.subject_digest <> old.subject_digest
     or (old.chain is not null and (new.chain, new.previous_chain, new.deletion_no, new.deleting_at)
                                   is distinct from (old.chain, old.previous_chain, old.deletion_no, old.deleting_at))
     or (old.finished_at is not null and to_jsonb(new) - v_free <> to_jsonb(old) - v_free and not (
       new.record_copies >= 2 and old.status = 'incomplete' and old.reason_code = 'record_failed' and new.status = 'completed'
       and to_jsonb(new) - (v_free || '{status,reason_code,record_copies}') = to_jsonb(old) - (v_free || '{status,reason_code,record_copies}'))) then
    raise exception 'a finished deletion receipt cannot be changed' using errcode = '55000';
  end if;
  if new.deleting_at is not null and old.deleting_at is null and new.deletion_no is null then
    -- Not a sequence: a rolled-back transaction would leave a gap that means nothing.
    perform pg_advisory_xact_lock(320032);
    select r.deletion_no, r.chain into new.deletion_no, new.previous_chain
      from public.account_deletion_receipts r where r.deletion_no is not null order by r.deletion_no desc limit 1;
    new.deletion_no := coalesce(new.deletion_no, 0) + 1;
    new.chain := public.deletion_chain(new.previous_chain, new.deletion_no, new.id, new.subject_digest, new.deleting_at);
  end if;
  return new;
end;
$$;

-- load_deletion_records (0032), and the links. Refuses a link that differs from the one here.
create function public.load_deletion_history(p_records jsonb)
returns integer language plpgsql security definer set search_path = '' as $$
declare
  n integer := public.load_deletion_records(p_records);
  v_bad uuid;
begin
  select r.id into v_bad from public.account_deletion_receipts r
    join jsonb_populate_recordset(null::public.account_deletion_receipts, p_records) p using (id)
    where r.chain is not null and (p.chain, p.previous_chain, p.deletion_no) is distinct from (r.chain, r.previous_chain, r.deletion_no) limit 1;
  if v_bad is not null then raise exception 'record % contradicts the one already here', v_bad using errcode = '23505'; end if;
  update public.account_deletion_receipts r set chain = p.chain, previous_chain = p.previous_chain
    from (select distinct on (id) * from jsonb_populate_recordset(null::public.account_deletion_receipts, p_records) order by id) p
    where p.id = r.id and r.chain is null and p.chain is not null;
  return n;
end;
$$;

-- What is wrong with the history here. `record_missing` is in deletion_replay_check().
create function public.deletion_history_check()
returns jsonb language sql stable security definer set search_path = '' as $$
  with h as (
    select r.*, count(*) over (partition by r.deletion_no) as same,
           (select b.chain from public.account_deletion_receipts b where b.deletion_no = r.deletion_no - 1 limit 1) as before
    from public.account_deletion_receipts r where r.deleting_at is not null
  )
  select coalesce(jsonb_agg(distinct jsonb_build_object('place', 'deletion history ' || coalesce(h.deletion_no::text, h.id::text), 'problem', p)), '[]')
  from h, lateral (values
    (case when h.deletion_no is null or h.chain is null then 'record_not_linked' end),
    (case when h.deletion_no is not null and h.same > 1 then 'number_used_twice' end),
    (case when h.chain <> public.deletion_chain(h.previous_chain, h.deletion_no, h.id, h.subject_digest, h.deleting_at) then 'record_changed' end),
    (case when h.same = 1 and h.chain is not null and ((h.deletion_no = 1) <> (h.previous_chain is null) or h.previous_chain <> h.before) then 'chain_broken' end)
  ) v (p) where p is not null
$$;

-- 2. That a replay was done, and what proved the records complete ----------------------------
create table public.deletion_replays (
  id           uuid primary key default gen_random_uuid(),
  finished_at  timestamptz not null default clock_timestamp(),
  -- What a person kept elsewhere and the records were compared with; none: nothing was.
  proof        text not null check (proof in ('checkpoint', 'known_last', 'none')),
  proof_digest text check (proof_digest ~ '^[0-9a-f]{32,64}$'),
  receipts     bigint not null,
  last_no      bigint,
  last_chain   text,
  constraint deletion_replays_proof check ((proof = 'none') = (proof_digest is null))
);
comment on table public.deletion_replays is
  'Each time the outside deletion records were read back and nobody on them was left. scripts/ops/restore-open.sql needs one since the database was closed. Names nobody.';
alter table public.deletion_replays enable row level security;
revoke all on public.deletion_replays from public, anon, authenticated, service_role;
grant select on public.deletion_replays to service_role;

-- The numbers are read here, not taken from the caller.
create function public.record_deletion_replay(p_proof text, p_digest text)
returns void language sql security definer set search_path = '' as $$
  insert into public.deletion_replays (proof, proof_digest, receipts, last_no, last_chain)
  select p_proof, p_digest, (select count(*) from public.account_deletion_receipts where deleting_at is not null), l.deletion_no, l.chain
  from (select 1) one left join lateral (select deletion_no, chain from public.account_deletion_receipts
                                         where deletion_no is not null order by deletion_no desc limit 1) l on true
$$;

-- 3. When the way somebody signs in last changed ---------------------------------------------
create table public.account_credential_changes (
  user_id    uuid primary key references auth.users (id) on delete cascade,
  changed_at timestamptz not null default now()
);
comment on table public.account_credential_changes is
  'When a password, email or phone last changed. Not what changed. A deletion waits after one: a stolen session can set a password.';
alter table public.account_credential_changes enable row level security;
revoke all on public.account_credential_changes from public, anon, authenticated, service_role;
grant select on public.account_credential_changes to service_role;

create function public.note_credential_change()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  insert into public.account_credential_changes (user_id, changed_at) values (new.id, clock_timestamp())
  on conflict (user_id) do update set changed_at = excluded.changed_at;
  return null;
end;
$$;
create trigger note_credential_change after update of encrypted_password, email, phone on auth.users
  for each row when (old.encrypted_password is distinct from new.encrypted_password
                     or old.email is distinct from new.email or old.phone is distinct from new.phone)
  execute function public.note_credential_change();

-- Null when nothing changed since the account was made. A way to sign in added later counts too.
create function public.account_credentials_changed_at(p_user uuid)
returns timestamptz language sql stable security definer set search_path = '' as $$
  select greatest(
    (select c.changed_at from public.account_credential_changes c where c.user_id = p_user),
    (select max(i.created_at) from auth.identities i join auth.users u on u.id = i.user_id
     where i.user_id = p_user and i.created_at > u.created_at + interval '1 minute'))
$$;

-- 4. Upload links made before a deletion began -----------------------------------------------
-- A link lasts two hours, skips row security and cannot be withdrawn. So for that long after a
-- deletion began, whatever became of it, nothing can be added to the person's folder. Not after one that
-- was refused before anything was removed for want of a record: that person was never affected.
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

-- 5. Registry and permissions ----------------------------------------------------------------
insert into public.personal_data_registry (kind, name, class, owner_columns) values
  ('table', 'public.account_credential_changes', 'account', '{user_id}'),
  ('table', 'public.deletion_replays', 'none', '{}');
revoke execute on function public.deletion_chain(text, bigint, uuid, text, timestamptz), public.load_deletion_history(jsonb),
  public.deletion_history_check(), public.record_deletion_replay(text, text), public.note_credential_change(),
  public.account_credentials_changed_at(uuid)
  from public, anon, authenticated, service_role;
-- deletion_chain: the trigger runs as whoever changes a receipt.
grant execute on function public.deletion_chain(text, bigint, uuid, text, timestamptz), public.load_deletion_history(jsonb),
  public.deletion_history_check(), public.record_deletion_replay(text, text), public.account_credentials_changed_at(uuid)
  to service_role;
