-- ===========================================================================
-- 0033: the history of deletions, at the database. The function, the stores and the operator's tool are in
-- tests/db/deletion-assurance.local.test.ts.
--   A. Each deletion is linked to the one before, and a link does not change.
--   B. A record that was changed, made up, used twice or not linked is a problem; a gap alone is not.
--   C. Records from outside bring their links back, and may not contradict one that is here.
--   D. A change of password, email or phone is noted, and nothing else is; a late identity counts.
--   E. Nothing is added to a person's folder for two hours after their deletion began.
--   F. Only the service role may use it, and it may not write a replay by itself.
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
create function pg_temp.has(p_no text, p_problem text) returns boolean language sql as $$
  select public.deletion_history_check() @> jsonb_build_array(jsonb_build_object('place', 'deletion history ' || p_no, 'problem', p_problem)) $$;
grant execute on all functions in schema pg_temp to public;
delete from public.account_deletion_receipts;

insert into public.account_deletion_receipts (id, subject_digest)
select ('a0330000-0000-4000-8000-00000000000' || n)::uuid, repeat(n::text, 64) from generate_series(1, 4) n;
update public.account_deletion_receipts set deleting_at = '2026-01-01 00:00:00.123456+00' where id = 'a0330000-0000-4000-8000-000000000001';
update public.account_deletion_receipts set deleting_at = '2026-01-02 00:00:00+00' where id = 'a0330000-0000-4000-8000-000000000002';
update public.account_deletion_receipts set deleting_at = '2026-01-03 00:00:00+00' where id = 'a0330000-0000-4000-8000-000000000003';
select pg_temp.expect('A1 the first has nothing before it', deletion_no = 1 and previous_chain is null
  and chain = encode(sha256(convert_to('|1|a0330000-0000-4000-8000-000000000001|' || repeat('1', 64) || '|2026-01-01T00:00:00.123Z', 'UTF8')), 'hex'))
from public.account_deletion_receipts where id = 'a0330000-0000-4000-8000-000000000001';
select pg_temp.expect('A2 the others name the one before', count(*) = 2)
from public.account_deletion_receipts a join public.account_deletion_receipts b on b.deletion_no = a.deletion_no - 1 and a.previous_chain = b.chain;
select pg_temp.expect('A3 one that never began has no place', deletion_no is null and chain is null) from public.account_deletion_receipts where id = 'a0330000-0000-4000-8000-000000000004';
select pg_temp.expect('A4 and all is well', public.deletion_history_check() = '[]');
select pg_temp.expect_error('A5 ' || c || ' does not change', '55000',
  format('update public.account_deletion_receipts set %s where id = %L', c, 'a0330000-0000-4000-8000-000000000002'))
from unnest(array['chain = repeat(''a'', 64)', 'previous_chain = null', 'deletion_no = 9', 'deleting_at = now()', 'subject_digest = repeat(''f'', 64)']) c;
update public.account_deletion_receipts set status = 'blocked', reason_code = 'records_conflict', finished_at = now(), record_places = '{a}' where id = 'a0330000-0000-4000-8000-000000000002';
update public.account_deletion_receipts set record_places = '{a,b}' where id = 'a0330000-0000-4000-8000-000000000002';
select pg_temp.expect_error('A6 a finished one only gains places', '55000',
  $$update public.account_deletion_receipts set record_places = '{a}', files_deleted = 3 where id = 'a0330000-0000-4000-8000-000000000002'$$);

savepoint whole;
alter table public.account_deletion_receipts disable trigger account_deletion_receipts_final;
update public.account_deletion_receipts set subject_digest = repeat('f', 64) where deletion_no = 2;
select pg_temp.expect('B1 somebody else in it', pg_temp.has('2', 'record_changed'));
update public.account_deletion_receipts set chain = public.deletion_chain(previous_chain, deletion_no, id, subject_digest, deleting_at) where deletion_no = 2;
select pg_temp.expect('B2 with a chain that fits again, the next does not', not pg_temp.has('2', 'record_changed') and pg_temp.has('3', 'chain_broken'));
rollback to whole;
alter table public.account_deletion_receipts disable trigger account_deletion_receipts_final;
update public.account_deletion_receipts set chain = null where deletion_no = 2;
select pg_temp.expect('B3 a link taken away', pg_temp.has('2', 'record_not_linked'));
rollback to whole;
insert into public.account_deletion_receipts (subject_digest, deleting_at, deletion_no, chain) values (repeat('a', 64), now(), 3, repeat('a', 64));
select pg_temp.expect('B4 a number used twice, and a made-up chain', pg_temp.has('3', 'number_used_twice') and pg_temp.has('3', 'record_changed'));
rollback to whole;
delete from public.account_deletion_receipts where deletion_no = 2;
select pg_temp.expect('B5 a gap is for deletion_replay_check', public.deletion_history_check() = '[]'
  and public.deletion_replay_check() -> 'problems' @> '[{"place": "deletion record 2", "problem": "record_missing"}]');
rollback to whole;
delete from public.account_deletion_receipts where deletion_no = 1;
update public.account_deletion_receipts set deleting_at = now() where id = 'a0330000-0000-4000-8000-000000000004';
select pg_temp.expect('B6 the next goes on from the last there is', deletion_no = 4) from public.account_deletion_receipts where id = 'a0330000-0000-4000-8000-000000000004';
rollback to whole;

create temporary table kept as select jsonb_agg(to_jsonb(r) - '{rows_before,record_copies,record_places,loaded_at}'::text[] order by deletion_no) as records
from public.account_deletion_receipts r where deleting_at is not null;
delete from public.account_deletion_receipts;
select pg_temp.expect('C1 they load, linked', public.load_deletion_history(records) = 3 and public.deletion_history_check() = '[]') from kept;
select pg_temp.expect('C2 and again, without a change', public.load_deletion_history(records) = 0) from kept;
select pg_temp.expect_error('C3 one with another link is refused', '23505',
  format('select public.load_deletion_history(%L)', jsonb_build_array(records -> 0 || jsonb_build_object('chain', repeat('a', 64))))) from kept;
select pg_temp.expect_error('C4 or with another number', '23505',
  format('select public.load_deletion_history(%L)', jsonb_build_array(records -> 0 || '{"deletion_no": 7}'))) from kept;
-- As the 0032 function would load them.
delete from public.account_deletion_receipts;
select public.load_deletion_records(records) from kept;
select pg_temp.expect('C5 without links they are a problem, not a history', pg_temp.has('1', 'record_not_linked'));
select public.load_deletion_history(records) from kept;
select pg_temp.expect('C6 until the links are read too', public.deletion_history_check() = '[]');

insert into auth.users (id, email, encrypted_password) values ('a0330000-0000-4000-8000-00000000000a', 'ann@history.test', 'x');
create function pg_temp.changed() returns timestamptz language sql as $$ select public.account_credentials_changed_at('a0330000-0000-4000-8000-00000000000a') $$;
insert into auth.identities (id, user_id, provider_id, provider, identity_data, created_at) values
  (gen_random_uuid(), 'a0330000-0000-4000-8000-00000000000a', 'a', 'email', '{}', now());
update auth.users set created_at = now(), last_sign_in_at = now(), raw_user_meta_data = '{"a":1}', encrypted_password = 'x' where id = 'a0330000-0000-4000-8000-00000000000a';
select pg_temp.expect('D1 signing in is not a change', pg_temp.changed() is null);
savepoint unchanged;
update auth.users set encrypted_password = 'y' where id = 'a0330000-0000-4000-8000-00000000000a';
select pg_temp.expect('D2 a new password is', pg_temp.changed() > now() - interval '1 minute');
rollback to unchanged;
update auth.users set email = 'other@history.test' where id = 'a0330000-0000-4000-8000-00000000000a';
select pg_temp.expect('D3 a new email is', pg_temp.changed() is not null);
rollback to unchanged;
update auth.users set phone = '2348000000001' where id = 'a0330000-0000-4000-8000-00000000000a';
select pg_temp.expect('D4 a new phone is', pg_temp.changed() is not null);
rollback to unchanged;
insert into auth.identities (id, user_id, provider_id, provider, identity_data, created_at) values
  (gen_random_uuid(), 'a0330000-0000-4000-8000-00000000000a', 'g', 'google', '{}', now() + interval '2 minutes');
select pg_temp.expect('D5 another way to sign in, added later, is', pg_temp.changed() > now());
rollback to unchanged;

create function pg_temp.upload() returns void language sql as $$
  insert into storage.objects (bucket_id, name) values ('journal-images', 'a0330000-0000-4000-8000-00000000000a/' || gen_random_uuid() || '.png') $$;
select pg_temp.upload();
insert into public.account_deletion_receipts (id, subject_digest) values
  ('a0330000-0000-4000-8000-0000000000e1', public.account_subject_digest('a0330000-0000-4000-8000-00000000000a'));
select pg_temp.upload();
update public.account_deletion_receipts set deleting_at = now() where id = 'a0330000-0000-4000-8000-0000000000e1';
select pg_temp.expect_error('E1 not while it runs', '42501', 'select pg_temp.upload()');
savepoint running;
update public.account_deletion_receipts set status = 'blocked', reason_code = 'storage_failed', finished_at = now() where id = 'a0330000-0000-4000-8000-0000000000e1';
select pg_temp.expect_error('E2 nor after it stopped halfway', '42501', 'select pg_temp.upload()');
rollback to running;
update public.account_deletion_receipts set status = 'blocked', reason_code = 'record_failed', finished_at = now() where id = 'a0330000-0000-4000-8000-0000000000e1';
select pg_temp.upload();
rollback to running;
alter table public.account_deletion_receipts disable trigger account_deletion_receipts_final;
update public.account_deletion_receipts set deleting_at = now() - interval '2 hours 1 minute' where id = 'a0330000-0000-4000-8000-0000000000e1';
select pg_temp.expect_error('E3 a link made in the last moment is still covered', '42501', 'select pg_temp.upload()');
update public.account_deletion_receipts set deleting_at = now() - interval '2 hours 11 minutes' where id = 'a0330000-0000-4000-8000-0000000000e1';
select pg_temp.upload();
rollback to running;

set local role service_role;
select pg_temp.expect_error('F1 the service may not write a replay itself', '42501', $$insert into public.deletion_replays (proof, receipts) values ('none', 0)$$);
select pg_temp.expect_error('F2 nor forget one', '42501', 'delete from public.deletion_replays');
select pg_temp.expect_error('F3 nor forget a change of password', '42501', 'delete from public.account_credential_changes');
select public.record_deletion_replay('none', null);
select pg_temp.expect_error('F4 a proof must be shown', '23514', $$select public.record_deletion_replay('checkpoint', null)$$);
select pg_temp.expect('F5 the numbers are the database''s own', receipts = 4 and last_no = 4) from public.deletion_replays order by finished_at desc limit 1;
set local role authenticated;
select pg_temp.expect_error('F6 nobody signed in: ' || q, '42501', q) from unnest(array[
  'select public.deletion_history_check()', 'select public.load_deletion_history(''[]'')', 'select public.record_deletion_replay(''none'', null)',
  'select public.account_credentials_changed_at(gen_random_uuid())', 'select 1 from public.deletion_replays', 'select 1 from public.account_credential_changes']) q;
rollback;
