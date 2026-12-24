-- ===========================================================================
-- 0034: the gate, the checkpoints seen, changes of how somebody signs in, and the upload holds, at the
-- database. Over HTTP: tests/db/deletion-closure.local.test.ts. A real restore: scripts/ops/replay-drill.ts.
--   A. Anything but the database that was opened is closed; without every part it is "unarmed".
--   B. A checkpoint that was seen is not exchanged for an older or another one.
--   C. Every change of how somebody signs in is noted, and a sign-in is not one.
--   D. The upload protection comes with the first step of a deletion, and no receipt lifts it.
--   E. The service role can use all this and change none of it.
-- ===========================================================================
begin;
create function pg_temp.expect_error(p_label text, p_state text, p_sql text) returns void language plpgsql as $$
begin
  begin
    execute p_sql;
  exception when others then
    if sqlstate <> p_state then raise exception 'FAIL: % (expected %, got % %)', p_label, p_state, sqlstate, sqlerrm; end if;
    return;
  end;
  raise exception 'FAIL: % (expected %, but it succeeded)', p_label, p_state;
end; $$;
create function pg_temp.expect(p_label text, p_ok boolean) returns void language plpgsql as $$
begin
  if p_ok is not true then raise exception 'FAIL: %', p_label; end if;
end; $$;
grant execute on all functions in schema pg_temp to public;
create function pg_temp.state(p text) returns void language plpgsql as $$
begin
  if public.database_gate_state() <> p then raise exception 'FAIL: % instead of %', public.database_gate_state(), p; end if;
end; $$;

\i scripts/ops/gate-arm.sql
select pg_temp.state('open');
select public.request_gate();
insert into auth.users (id, email, encrypted_password) values ('a0340000-0000-4000-8000-00000000000a', 'ann@gate.test', 'x');
insert into auth.sessions (id, user_id, created_at) values ('a0340000-0000-4000-8000-0000000000b1', 'a0340000-0000-4000-8000-00000000000a', now());
create function pg_temp.closed(p text) returns void language plpgsql as $$
begin
  perform pg_temp.state('closed');
  perform pg_temp.expect_error('A ' || p || ': ' || q, s, q) from (values
    ('PT503', 'select public.request_gate()'),
    ('55000', 'insert into auth.users (id, email) values (gen_random_uuid(), ''new@gate.test'')'),
    ('55000', 'update auth.users set encrypted_password = ''y'''),
    ('55000', 'insert into auth.sessions (id, user_id) values (gen_random_uuid(), ''a0340000-0000-4000-8000-00000000000a'')'),
    ('55000', 'update auth.sessions set refreshed_at = now()'),
    ('55000', 'insert into auth.refresh_tokens (token, user_id) values (''t'', ''a0340000-0000-4000-8000-00000000000a'')'),
    ('55000', 'update auth.refresh_tokens set revoked = true'),
    ('55000', 'insert into storage.objects (bucket_id, name) values (''journal-images'', ''a0340000-0000-4000-8000-00000000000a/a.png'')')) t (s, q);
end; $$;
savepoint opened;
update public.database_gate set identity = regexp_replace(identity, '^[0-9]+', '1');
select pg_temp.closed('another cluster');
rollback to opened;
update public.database_gate set identity = regexp_replace(identity, '/[0-9]+/', '/1/');
select pg_temp.closed('another database in it');
rollback to opened;
update public.database_gate set identity = regexp_replace(identity, '[0-9A-F]{8}$', '000000FF');
select pg_temp.closed('another timeline');
rollback to opened;
delete from public.database_gate;
select pg_temp.closed('no identity');
rollback to opened;
-- Removing goes on, for the replay.
update public.database_gate set identity = 'x';
delete from auth.users where id = 'a0340000-0000-4000-8000-00000000000a';
rollback to opened;
alter role authenticator reset pgrst.db_pre_request;
select pg_temp.state('unarmed');
delete from public.database_gate;
select pg_temp.state('unarmed');
rollback to opened;
drop trigger refuse_while_closed on auth.sessions;
select pg_temp.state('unarmed');
rollback to opened;
create or replace trigger refuse_while_closed before insert on auth.refresh_tokens for each statement execute function public.refuse_while_closed();
select pg_temp.state('unarmed');
rollback to opened;

select public.note_deletion_seal(repeat('a', 16), 3, repeat('1', 64), now());
select public.note_deletion_seal(repeat('a', 16), 3, repeat('1', 64), now());
select pg_temp.expect_error('B1 another one with the same number', '23505', format('select public.note_deletion_seal(%L, 3, %L, now())', repeat('a', 16), repeat('2', 64)));
select pg_temp.expect_error('B2 an older one', '23505', format('select public.note_deletion_seal(%L, 2, %L, now())', repeat('a', 16), repeat('2', 64)));
select public.note_deletion_seal(repeat('a', 16), 4, repeat('2', 64), now());
select public.note_deletion_seal(repeat('b', 16), 1, repeat('3', 64), now());
select pg_temp.expect('B3 what was seen stays', count(*) = 3) from public.deletion_seals where key_id in (repeat('a', 16), repeat('b', 16));

create function pg_temp.changed() returns boolean language sql as $$ select public.account_credentials_changed_at('a0340000-0000-4000-8000-00000000000a') is not null $$;
insert into auth.identities (id, user_id, provider_id, provider, identity_data, created_at) values
  ('a0340000-0000-4000-8000-0000000000c1', 'a0340000-0000-4000-8000-00000000000a', 'g', 'google', '{}', now());
insert into auth.mfa_factors (id, user_id, factor_type, status, created_at, updated_at, secret) values
  ('a0340000-0000-4000-8000-0000000000d1', 'a0340000-0000-4000-8000-00000000000a', 'totp', 'unverified', now(), now(), 'x');
update auth.identities set last_sign_in_at = now(), updated_at = now(), identity_data = '{"picture": "p"}' where id = 'a0340000-0000-4000-8000-0000000000c1';
update auth.mfa_factors set updated_at = now() where id = 'a0340000-0000-4000-8000-0000000000d1';
select pg_temp.expect('C1 signing in, and a factor that is not finished, are no change', not pg_temp.changed());
savepoint unchanged;
create function pg_temp.notes(p_label text, p_sql text) returns void language plpgsql as $$
begin
  execute p_sql;
  if not pg_temp.changed() then raise exception 'FAIL: % was not noted', p_label; end if;
  raise exception using errcode = 'P0999';
exception when sqlstate 'P0999' then null;
end; $$;
select pg_temp.notes(l, q) from (values
  ('C2 Google unlinked', $q$delete from auth.identities where id = 'a0340000-0000-4000-8000-0000000000c1'$q$),
  ('C3 another Google account in its place', $q$update auth.identities set provider_id = 'h' where id = 'a0340000-0000-4000-8000-0000000000c1'$q$),
  ('C4 a second factor finished', $q$update auth.mfa_factors set status = 'verified' where id = 'a0340000-0000-4000-8000-0000000000d1'$q$),
  ('C5 one added finished', $q$insert into auth.mfa_factors (id, user_id, factor_type, status, created_at, updated_at, friendly_name) values (gen_random_uuid(), 'a0340000-0000-4000-8000-00000000000a', 'totp', 'verified', now(), now(), 'b')$q$),
  ('C6 the phone of one changed', $q$update auth.mfa_factors set phone = '2348000000009' where id = 'a0340000-0000-4000-8000-0000000000d1'$q$)) t (l, q);
update auth.mfa_factors set status = 'verified' where id = 'a0340000-0000-4000-8000-0000000000d1';
delete from public.account_credential_changes;
select pg_temp.notes(l, q) from (values
  ('C7 the second factor removed', $q$delete from auth.mfa_factors where id = 'a0340000-0000-4000-8000-0000000000d1'$q$),
  ('C8 its secret exchanged', $q$update auth.mfa_factors set secret = 'z' where id = 'a0340000-0000-4000-8000-0000000000d1'$q$)) t (l, q);
-- Deleting the person takes all of it along and notes nothing about them.
delete from auth.users where id = 'a0340000-0000-4000-8000-00000000000a';
select pg_temp.expect('C9 nothing is noted about somebody who is gone', count(*) = 0) from public.account_credential_changes;
rollback to unchanged;

create function pg_temp.upload() returns void language sql as $$
  insert into storage.objects (bucket_id, name) values ('journal-images', 'a0340000-0000-4000-8000-00000000000a/' || gen_random_uuid() || '.png') $$;
-- Only this suite's own hold is counted below. All of it is rolled back at the end.
delete from public.account_upload_holds;
select pg_temp.upload();
select public.account_end_sessions('a0340000-0000-4000-8000-00000000000a');
select pg_temp.expect('D1 without any receipt', not exists (select 1 from public.account_deletion_receipts where subject_digest = public.account_subject_digest('a0340000-0000-4000-8000-00000000000a')));
select pg_temp.expect_error('D2 nothing is added', '42501', 'select pg_temp.upload()');
insert into public.account_deletion_receipts (id, subject_digest, status, reason_code, finished_at) values
  ('a0340000-0000-4000-8000-0000000000e1', public.account_subject_digest('a0340000-0000-4000-8000-00000000000a'), 'blocked', 'record_failed', now());
select pg_temp.expect_error('D3 whatever a receipt says', '42501', 'select pg_temp.upload()');
update public.account_upload_holds set began_at = now() - interval '2 hours 9 minutes';
select pg_temp.expect_error('D4 for as long as a link lives', '42501', 'select pg_temp.upload()');
savepoint nearly;
update public.account_upload_holds set began_at = now() - interval '2 hours 11 minutes';
select pg_temp.upload();
rollback to nearly;
select public.account_end_sessions('a0340000-0000-4000-8000-00000000000a');
select pg_temp.expect('D5 trying again begins it anew', began_at > now() - interval '1 minute') from public.account_upload_holds;
update public.account_upload_holds set began_at = now() - interval '25 hours';
select public.account_end_sessions(gen_random_uuid());
select pg_temp.expect('D6 and it is forgotten a day later', count(*) = 1) from public.account_upload_holds;

set local role service_role;
select pg_temp.expect_error('E1 ' || q, '42501', q) from unnest(array[
  'delete from public.database_gate', 'update public.database_gate set identity = ''x''', 'insert into public.database_gate (identity) values (''x'')',
  'delete from public.deletion_seals', 'update public.deletion_seals set no = 1', 'delete from public.account_upload_holds',
  'update public.account_upload_holds set began_at = ''2020-01-01''', 'select public.database_identity()']) q;
select pg_temp.state('open');
set local role authenticated;
select public.request_gate();
select pg_temp.expect_error('E2 ' || q, '42501', q) from unnest(array[
  'select 1 from public.database_gate', 'select 1 from public.deletion_seals', 'select 1 from public.account_upload_holds',
  'select public.database_gate_state()', 'select public.note_deletion_seal(''a'', 1, ''b'', now())']) q;
rollback;
