-- ===========================================================================
-- 0034 - a database that knows it was restored, and deletions that wait for a signed checkpoint
--
-- WHY (each was reproduced on a local stack with 0033)
--   * A restored database answered everybody until the API had read the setting that closes it: for a
--     second or two, or for as long as nobody ran the script. Now the API asks the gate before every
--     request, and the gate knows whether this is still the database that was opened.
--   * The upload protection read the receipts. Changing one, or losing it, lifted the protection.
--   * Removing a second factor, or a Google account, did not count as changing how somebody signs in.
--   * Nothing told the function that the whole history, stores included, had been put back. Now each
--     deletion needs a recent checkpoint signed by a person (witness.ts), and the newest one seen is
--     remembered here.
--
-- The gate changes nothing until scripts/ops/gate-arm.sql is run, and without that nothing is deleted.
--
-- INDEPENDENCE: needs 0033. Deletes nothing. ROLLBACK: supabase/rollback/0034_rollback.sql.
-- ===========================================================================

-- 1. The gate --------------------------------------------------------------------------------
create table public.database_gate (
  singleton boolean primary key default true check (singleton),
  identity  text not null,
  opened_at timestamptz not null default clock_timestamp()
);
comment on table public.database_gate is
  'Which database was opened to the public. A restored copy has another identity, so it is closed until scripts/ops/restore-open.sql. Written only by scripts/ops.';
alter table public.database_gate enable row level security;
revoke all on public.database_gate from public, anon, authenticated, service_role;
grant select on public.database_gate to service_role;

-- A dump put in another place has another cluster or number. A restore to a point in time starts a new
-- timeline. A copy of the disk started as it was has neither: that one has to be closed by hand.
create function public.database_identity()
returns text language sql volatile security definer set search_path = '' as $$
  select pg_catalog.concat_ws('/', (pg_catalog.pg_control_system()).system_identifier,
    (select oid from pg_catalog.pg_database where datname = pg_catalog.current_database()),
    pg_catalog.left(pg_catalog.pg_walfile_name(pg_catalog.pg_current_wal_lsn()), 8))
$$;

-- unarmed: scripts/ops/gate-arm.sql was never run. Anything unclear is closed.
create function public.database_gate_state()
returns text language plpgsql volatile security definer set search_path = '' as $$
declare
  v_identity text;
  v_asked boolean;
begin
  select g.identity into v_identity from public.database_gate g;
  select exists (select 1 from pg_catalog.pg_db_role_setting s
    where s.setrole = 'authenticator'::regrole
      and s.setdatabase in (0, (select d.oid from pg_catalog.pg_database d where d.datname = pg_catalog.current_database()))
      and 'pgrst.db_pre_request=public.request_gate' = any (s.setconfig)) into v_asked;
  if v_identity is null then return case when v_asked then 'closed' else 'unarmed' end; end if;
  if v_identity <> public.database_identity() then return 'closed'; end if;
  -- Auth is not asked through the API, so its tables have to ask too: insert (4) and update (16).
  if (select count(*) from pg_catalog.pg_trigger t
      where t.tgfoid = 'public.refuse_while_closed()'::regprocedure and t.tgenabled in ('O', 'A') and t.tgtype & 20 = 20
        and t.tgrelid in ('auth.users'::regclass, 'auth.sessions'::regclass, 'auth.refresh_tokens'::regclass)) <> 3 then
    return 'unarmed';
  end if;
  return case when v_asked then 'open' else 'unarmed' end;
end;
$$;

-- The API calls this before every request, whoever asks and with whatever key.
create function public.request_gate()
returns void language plpgsql volatile security definer set search_path = '' as $$
begin
  if public.database_gate_state() = 'closed' then
    raise exception 'closed after a restore' using errcode = 'PT503';
  end if;
end;
$$;

-- For what does not come through the API: signing in, and uploads.
create function public.refuse_while_closed()
returns trigger language plpgsql volatile security definer set search_path = '' as $$
begin
  if public.database_gate_state() = 'closed' then
    raise exception 'closed after a restore' using errcode = '55000';
  end if;
  return null;
end;
$$;

-- 2. The newest checkpoint seen ---------------------------------------------------------------
alter table public.account_deletion_receipts
  drop constraint account_deletion_receipts_reason_code_check,
  add constraint account_deletion_receipts_reason_code_check check (reason_code in
    ('remote_cleanup_failed', 'storage_failed', 'auth_delete_failed', 'residual_found', 'coverage_unknown',
     'copies_remain', 'audit_failed', 'record_failed', 'sessions_failed', 'records_conflict', 'history_unproven'));

create table public.deletion_seals (
  key_id      text not null check (key_id ~ '^[0-9a-f]{16}$'),
  no          integer not null check (no > 0),
  fingerprint text not null check (fingerprint ~ '^[0-9a-f]{64}$'),
  made_at     timestamptz not null,
  seen_at     timestamptz not null default clock_timestamp(),
  primary key (key_id, no)
);
comment on table public.deletion_seals is
  'Signed checkpoints of the deletion history that account-data has accepted. If the outside place later has an older one, it was put back.';
alter table public.deletion_seals enable row level security;
revoke all on public.deletion_seals from public, anon, authenticated, service_role;
grant select on public.deletion_seals to service_role;

create function public.note_deletion_seal(p_key text, p_no integer, p_fingerprint text, p_made_at timestamptz)
returns void language plpgsql security definer set search_path = '' as $$
begin
  perform pg_advisory_xact_lock(320034);
  if exists (select 1 from public.deletion_seals s where s.key_id = p_key
             and (s.no > p_no or (s.no = p_no and s.fingerprint <> p_fingerprint))) then
    raise exception 'an older or different checkpoint than the one seen before' using errcode = '23505';
  end if;
  insert into public.deletion_seals (key_id, no, fingerprint, made_at) values (p_key, p_no, p_fingerprint, p_made_at)
  on conflict do nothing;
end;
$$;

-- 3. Every change of how somebody signs in ----------------------------------------------------
-- 0033 noted password, email and phone, and accounts linked later. Not one that was unlinked or
-- replaced, nor a second factor. What changes at each sign-in (last_sign_in_at, a picture) does not count.
create function public.note_sign_in_method_change()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  -- Joined, because this also runs while the account itself is being deleted.
  insert into public.account_credential_changes (user_id, changed_at)
  select u.id, clock_timestamp() from auth.users u
  where u.id in (case when tg_op <> 'DELETE' then new.user_id end, case when tg_op <> 'INSERT' then old.user_id end)
  on conflict (user_id) do update set changed_at = excluded.changed_at;
  return null;
end;
$$;
create trigger note_identity_change after update of user_id, provider, provider_id on auth.identities
  for each row when ((old.user_id, old.provider, old.provider_id) is distinct from (new.user_id, new.provider, new.provider_id))
  execute function public.note_sign_in_method_change();
create trigger note_identity_removed after delete on auth.identities
  for each row execute function public.note_sign_in_method_change();
create trigger note_factor_added after insert on auth.mfa_factors
  for each row when (new.status = 'verified') execute function public.note_sign_in_method_change();
create trigger note_factor_change after update of status, phone, secret, user_id on auth.mfa_factors
  for each row when ((old.status, old.phone, old.user_id) is distinct from (new.status, new.phone, new.user_id)
                     or (old.status = 'verified' and old.secret is distinct from new.secret))
  execute function public.note_sign_in_method_change();
create trigger note_factor_removed after delete on auth.mfa_factors
  for each row when (old.status = 'verified') execute function public.note_sign_in_method_change();
-- Passkeys. Older projects do not have the table.
do $$ begin
  if to_regclass('auth.webauthn_credentials') is not null then
    create trigger note_passkey_change after insert or delete on auth.webauthn_credentials
      for each row execute function public.note_sign_in_method_change();
  end if;
end $$;

-- 4. Upload protection that no receipt can lift -----------------------------------------------
create table public.account_upload_holds (
  subject_digest text primary key check (subject_digest ~ '^[0-9a-f]{64}$'),
  began_at       timestamptz not null default clock_timestamp()
);
comment on table public.account_upload_holds is
  'Whose deletion began to remove things, and when. For 2 h 10 min nothing is added to their folder, whatever a receipt says. Removed a day later, by the next deletion.';
alter table public.account_upload_holds enable row level security;
revoke all on public.account_upload_holds from public, anon, authenticated, service_role;
grant select on public.account_upload_holds to service_role;

-- As in 0032. The first step that changes anything for the person, so it cannot be left out.
create or replace function public.account_end_sessions(p_user uuid)
returns void language plpgsql security definer set search_path = '' set row_security = off as $$
begin
  if p_user is null then raise exception 'which user?' using errcode = '22004'; end if;
  insert into public.account_upload_holds (subject_digest) values (public.account_subject_digest(p_user))
    on conflict (subject_digest) do update set began_at = excluded.began_at;
  delete from public.account_upload_holds where began_at < clock_timestamp() - interval '1 day';
  delete from auth.refresh_tokens where user_id = p_user::text;
  delete from auth.sessions where user_id = p_user;
end;
$$;

-- As in 0033, and the two above.
create or replace function public.refuse_file_without_account()
returns trigger language plpgsql security definer set search_path = '' as $$
declare
  v_owner text := lower(split_part(new.name, '/', 1));
begin
  if public.database_gate_state() = 'closed' then raise exception 'closed after a restore' using errcode = '55000'; end if;
  if v_owner ~ '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$' then
    -- The lock makes a deletion wait for this upload, and its second clean-up then finds the file.
    perform 1 from public.profiles p where p.id = v_owner::uuid for key share;
    if not found then raise exception 'this account no longer exists' using errcode = '42501'; end if;
    if exists (select 1 from public.account_upload_holds h
               where h.subject_digest = public.account_subject_digest(v_owner::uuid)
                 and h.began_at > now() - interval '2 hours 10 minutes')
       or exists (select 1 from public.account_deletion_receipts r
               where r.subject_digest = public.account_subject_digest(v_owner::uuid)
                 and r.deleting_at > now() - interval '2 hours 10 minutes'
                 and not (r.status = 'blocked' and r.reason_code in ('record_failed', 'records_conflict', 'history_unproven'))) then
      raise exception 'this account is being deleted; files cannot be added for two hours' using errcode = '42501';
    end if;
  end if;
  return new;
end;
$$;

-- 5. Registry and permissions ----------------------------------------------------------------
insert into public.personal_data_registry (kind, name, class, owner_columns) values
  ('table', 'public.database_gate', 'none', '{}'),
  ('table', 'public.deletion_seals', 'none', '{}'),
  ('table', 'public.account_upload_holds', 'none', '{}');
revoke execute on function public.database_identity(), public.database_gate_state(), public.request_gate(), public.refuse_while_closed(),
  public.note_deletion_seal(text, integer, text, timestamptz), public.note_sign_in_method_change()
  from public, anon, authenticated, service_role;
grant execute on function public.request_gate() to anon, authenticated, service_role;
grant execute on function public.database_gate_state(), public.note_deletion_seal(text, integer, text, timestamptz) to service_role;
