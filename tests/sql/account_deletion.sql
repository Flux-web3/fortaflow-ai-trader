-- ===========================================================================
-- SPR-09 / 0029: account deletion evidence.
--   A. The footprint finds every table holding the user, including files and a table that
--      did not exist when 0029 was written.
--   B. Deleting the auth user cascades every row but NOT files; the footprint says so.
--   C. Receipts hold no identity, cannot claim completion with residue, and find the same
--      account again after a restore. Only service_role can use any of it.
--   D. Disconnecting one broker account removes its stored tokens, and only its own.
-- ===========================================================================
begin;
create function pg_temp.act_as(p_user uuid, p_role text default 'authenticated') returns void language plpgsql as $$
begin
  perform set_config('request.jwt.claims', json_build_object('sub', p_user, 'role', p_role)::text, true);
  perform set_config('request.jwt.claim.sub', coalesce(p_user::text, ''), true);
end; $$;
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

insert into auth.users (id, email, created_at) values
  ('a0280000-0000-4000-8000-00000000000a', 'spr09-a@example.test', now() - interval '10 days'),
  ('a0280000-0000-4000-8000-00000000000b', 'spr09-b@example.test', now() - interval '10 days') on conflict (id) do nothing;
insert into public.strategies (id, user_id, name, timeframe, version) values
  ('a0280000-0000-4000-8000-0000000001aa', 'a0280000-0000-4000-8000-00000000000a', 'A', 'H1', '1.0'),
  ('a0280000-0000-4000-8000-0000000001bb', 'a0280000-0000-4000-8000-00000000000b', 'B', 'H1', '1.0');
create table public.spr09_future_table (id uuid primary key default gen_random_uuid(), owner_ref uuid references auth.users (id) on delete cascade);
insert into public.spr09_future_table (owner_ref) values ('a0280000-0000-4000-8000-00000000000a');
insert into storage.objects (bucket_id, name) values ('journal-images', 'a0280000-0000-4000-8000-00000000000a/one.png');
select pg_temp.expect('A1 files, rows, a later table and the login are all found',
  public.account_footprint('a0280000-0000-4000-8000-00000000000a') @>
  '{"auth.users": 1, "public.profiles": 1, "public.strategies": 1, "public.spr09_future_table": 1, "storage.objects": 1}');
select pg_temp.expect('A2 another user''s are not', not public.account_footprint('a0280000-0000-4000-8000-00000000000b') ? 'storage.objects');
-- Every public table that can hold a person is either in the footprint by user_id/FK, or
-- holds nobody. A table naming a user any other way would escape: fail if one appears.
select pg_temp.expect('A3 no public table names a user outside the footprint: ' || coalesce(string_agg(c.relname || '.' || a.attname, ', '), ''), count(*) = 0)
from pg_class c join pg_attribute a on a.attrelid = c.oid and a.attnum > 0 and not a.attisdropped
where c.relnamespace = 'public'::regnamespace and c.relkind = 'r' and a.attname in ('owner_id', 'account_owner', 'created_by', 'email')
  and c.relname <> 'profiles'
  and not exists (select 1 from pg_attribute u where u.attrelid = c.oid and u.attname = 'user_id');

insert into public.account_deletion_receipts (id, subject_digest) values ('a0280000-0000-4000-8000-0000000009aa', public.account_subject_digest('a0280000-0000-4000-8000-00000000000a'));
delete from auth.users where id = 'a0280000-0000-4000-8000-00000000000a';
select pg_temp.expect('B1 every row went; the file did not', public.account_footprint('a0280000-0000-4000-8000-00000000000a') = '{"storage.objects": 1}');
select pg_temp.expect('B2 the other user is untouched', public.account_footprint('a0280000-0000-4000-8000-00000000000b') @> '{"auth.users": 1, "public.strategies": 1}');

select pg_temp.expect_error('C1 completion with residue is impossible', '23514',
  $$update public.account_deletion_receipts set status = 'completed', finished_at = now(), residual = '{"storage.objects": 1}' where id = 'a0280000-0000-4000-8000-0000000009aa'$$);
update public.account_deletion_receipts set status = 'completed', finished_at = now(), record_copies = 2 where id = 'a0280000-0000-4000-8000-0000000009aa';
select pg_temp.expect('C2 the receipt does not name the user', (select to_jsonb(r)::text !~ 'a0280000-0000-4000-8000-00000000000a' and to_jsonb(r)::text !~ 'spr09-a' from public.account_deletion_receipts r where id = 'a0280000-0000-4000-8000-0000000009aa'));
select pg_temp.expect('C3a a file left behind keeps the account due (0032)',
  (select array_agg(user_id) = array['a0280000-0000-4000-8000-00000000000a'::uuid] from public.accounts_due_for_redeletion()));
delete from storage.objects where name like 'a0280000-0000-4000-8000-00000000000a/%';
select pg_temp.expect('C3 nothing due while the account is gone', not exists (select 1 from public.accounts_due_for_redeletion()));
insert into auth.users (id, email) values ('a0280000-0000-4000-8000-00000000000a', 'spr09-a@example.test');
select pg_temp.expect('C4 a restored account is found again, and only it',
  (select array_agg(user_id) = array['a0280000-0000-4000-8000-00000000000a'::uuid] from public.accounts_due_for_redeletion()));

insert into public.broker_connections (id, user_id, platform, account_login) values
  ('a0280000-0000-4000-8000-0000000002b1', 'a0280000-0000-4000-8000-00000000000b', 'ctrader', '1'),
  ('a0280000-0000-4000-8000-0000000002b2', 'a0280000-0000-4000-8000-00000000000b', 'ctrader', '2');
insert into public.broker_credentials (connection_id, user_id, secret)
  select id, user_id, '{"accessToken": "t"}' from public.broker_connections where user_id = 'a0280000-0000-4000-8000-00000000000b';
delete from public.broker_connections where id = 'a0280000-0000-4000-8000-0000000002b1';
select pg_temp.expect('D1 the disconnected account''s tokens are gone and the other''s remain',
  (select array_agg(connection_id) = array['a0280000-0000-4000-8000-0000000002b2'::uuid] from public.broker_credentials where user_id = 'a0280000-0000-4000-8000-00000000000b'));

set local role authenticated;
select pg_temp.act_as('a0280000-0000-4000-8000-00000000000b');
select pg_temp.expect_error('C5 a signed-in user cannot read a footprint', '42501', $$select public.account_footprint('a0280000-0000-4000-8000-00000000000b')$$);
select pg_temp.expect_error('C6 nor receipts', '42501', $$select * from public.account_deletion_receipts$$);
set local role service_role;
select pg_temp.expect_error('C7 receipts cannot be deleted by the service', '42501', $$delete from public.account_deletion_receipts$$);
rollback;
