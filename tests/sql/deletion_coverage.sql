-- ===========================================================================
-- 0032: deletion coverage, at the database. tests/db/deletion-coverage.local.test.ts covers the
-- function, the operator's tool and the export.
--   A. Every place in this database is classified. **A migration that adds a table, schema or
--      bucket fails here until it also adds a row to personal_data_registry.**
--   B. Searching finds whole addresses only, in any spelling of the id.
--   C. Records from outside load once, merge, and refuse a contradiction.
--   D. After a restore, a deleted person is found with a login, or only in a copy without one; an
--      unfinished deletion is a question, not an answer.
--      A record missing from the middle is noticed; another person's note is not a return.
--   E. Only the service role may use it, and only a signed-in person may ask about themselves.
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

select pg_temp.expect('A1 unclassified: ' || coalesce(string_agg(place || ' (' || problem || ')', ', ' order by place), ''), count(*) = 0)
from public.personal_data_places() where problem is not null;
select pg_temp.expect('A2 it looks well beyond public', count(distinct split_part(place, '.', 1)) >= 6) from public.personal_data_places();

insert into auth.users (id, email) values
  ('a0320000-0000-4000-8000-00000000000a', 'ann@cover.test'), ('a0320000-0000-4000-8000-00000000000b', 'joann@cover.test');
create schema cover;
create table cover.t (n int, body text);
create function pg_temp.found() returns int language sql as $$
  select coalesce((public.account_data_audit('a0320000-0000-4000-8000-00000000000a') -> 'held' ->> 'cover.t')::int, 0) $$;
insert into cover.t values (1, 'joann@cover.test'), (2, 'ann@cover.test.example'), (3, 'x.ann@cover.test'), (4, 'a0320000-0000-4000-8000-00000000000b');
select pg_temp.expect('B1 a longer address is somebody else', pg_temp.found() = 0);
insert into cover.t values (5, 'ANN@Cover.Test'), (6, 'write to ann@cover.test.'), (7, '{"e":"ann@cover.test"}'),
  (8, 'A0320000-0000-4000-8000-00000000000A'), (9, 'a032000000004000800000000000000a');
select pg_temp.expect('B3 a phone number, however it is written',
  (public.account_data_audit(gen_random_uuid(), '{2348012345678}') -> 'held') is not distinct from '{}'::jsonb);
insert into cover.t values (10, 'call +234 801 234-5678 now'), (11, '+2348012345678'), (12, '92348012345678'), (13, '23480123456789');
select pg_temp.expect('B4 and no longer number', public.account_data_audit(gen_random_uuid(), '{2348012345678}') -> 'held' = '{"cover.t": 2}');
delete from cover.t where n >= 10;
select pg_temp.expect('B2 any spelling is found: ' || pg_temp.found(), pg_temp.found() = 5);
truncate cover.t;
create function pg_temp.problem(p_place text) returns text language sql as $$
  select string_agg(b ->> 'problem', ',') from jsonb_array_elements(public.account_data_audit('a0320000-0000-4000-8000-00000000000a') -> 'blockers') b where b ->> 'place' = p_place $$;
savepoint registered;
insert into public.personal_data_registry (kind, name) values ('schema', 'cover');
insert into public.personal_data_registry (kind, name, class) values ('table', 'cover.t', 'none');
select pg_temp.expect('B5 a table that holds nobody is quiet', pg_temp.problem('cover.t') is null);
alter table cover.t add client_phone text;
select pg_temp.expect('B6 until a column sounds like a person', pg_temp.problem('cover.t') = 'undeclared_link');
alter table cover.t drop client_phone, add blob bytea;
select pg_temp.expect('B7 an empty binary column is known to be empty', pg_temp.problem('cover.t') is null);
insert into cover.t (blob) values ('\x00');
select pg_temp.expect('B8 a full one is unknown, not empty', pg_temp.problem('cover.t') = 'unsearchable'
  and public.deletion_replay_check() -> 'problems' @> '[{"place": "cover.t", "problem": "unsearchable"}]');
rollback to registered;

create temporary table rec as select jsonb_build_object('id', 'a0320000-0000-4000-8000-0000000009aa',
  'subject_digest', public.account_subject_digest('a0320000-0000-4000-8000-00000000000a'), 'status', 'started',
  'requested_at', now(), 'deleting_at', now(), 'residual', '{}'::jsonb, 'mentioned', '{}'::jsonb, 'blockers', '[]'::jsonb,
  'files_deleted', 0, 'remote_unresolved', 0) as started;
alter table rec add done jsonb;
update rec set done = started || jsonb_build_object('status', 'completed', 'finished_at', now());
create function pg_temp.has(p_key text, p_value text) returns boolean language sql as $$
  select public.deletion_replay_check() -> p_key ? p_value $$;

select pg_temp.expect('C1 a record loads once', public.load_deletion_records(jsonb_build_array(started)) = 1 and public.load_deletion_records(jsonb_build_array(started)) = 0) from rec;
select pg_temp.expect('D1 an unfinished deletion is a question', pg_temp.has('undecided', 'a0320000-0000-4000-8000-0000000009aa') and not pg_temp.has('due', 'a0320000-0000-4000-8000-00000000000a'));
select pg_temp.expect('C2 the finished state wins, in either order', public.load_deletion_records(jsonb_build_array(done, started)) = 1 and public.load_deletion_records(jsonb_build_array(started)) = 0) from rec;
select pg_temp.expect('D2 the person is due again, and only that person',
  (select array_agg(user_id) = array['a0320000-0000-4000-8000-00000000000a'::uuid] from public.accounts_due_for_redeletion() where user_id::text like 'a0320000%')
  and not pg_temp.has('undecided', 'a0320000-0000-4000-8000-0000000009aa'));
select pg_temp.expect_error('C3 a contradicting record is refused', '23505',
  format('select public.load_deletion_records(%L)', jsonb_build_array(done || '{"status": "blocked"}'))) from rec;
select pg_temp.expect_error('C4 so is one about somebody else', '23505',
  format('select public.load_deletion_records(%L)', jsonb_build_array(done || jsonb_build_object('subject_digest', repeat('b', 64))))) from rec;
select pg_temp.expect_error('C5 completion needs a copy outside the database', '23514',
  $$insert into public.account_deletion_receipts (subject_digest, status, finished_at) values (repeat('c', 64), 'completed', now())$$);
select pg_temp.expect_error('C6 and nothing unaccounted for', '23514',
  $$insert into public.account_deletion_receipts (subject_digest, status, finished_at, record_copies, blockers) values (repeat('c', 64), 'completed', now(), 2, '[{}]')$$);
select pg_temp.expect_error('C7 one outside copy is not enough', '23514',
  $$insert into public.account_deletion_receipts (subject_digest, status, finished_at, record_copies) values (repeat('c', 64), 'completed', now(), 1)$$);
select pg_temp.expect('C8 a record saved in one place, then finished later, is one deletion', public.load_deletion_records(jsonb_build_array(
  done || jsonb_build_object('id', gen, 'subject_digest', repeat('d', 64)),
  done || jsonb_build_object('id', gen, 'subject_digest', repeat('d', 64), 'status', 'incomplete', 'reason_code', 'record_failed'))) = 1)
from rec, (select gen_random_uuid() gen) g;

insert into public.account_deletion_receipts (id, subject_digest, status, finished_at, deleting_at, reason_code) values
  ('a0320000-0000-4000-8000-0000000009bb', repeat('e', 64), 'incomplete', now(), now(), 'record_failed');
select pg_temp.expect_error('C9 a finished receipt does not change', '55000',
  $$update public.account_deletion_receipts set status = 'completed', reason_code = null, record_copies = 2, files_deleted = 9 where id = 'a0320000-0000-4000-8000-0000000009bb'$$);
select pg_temp.expect_error('C10 nor is it complete with one copy', '55000',
  $$update public.account_deletion_receipts set status = 'completed', reason_code = null, record_copies = 1 where id = 'a0320000-0000-4000-8000-0000000009bb'$$);
update public.account_deletion_receipts set status = 'completed', reason_code = null, record_copies = 2 where id = 'a0320000-0000-4000-8000-0000000009bb';

select pg_temp.expect_error('C10b nor by having been read from outside', '55000', $$with x as (
    insert into public.account_deletion_receipts (id, subject_digest, status, finished_at, deleting_at, reason_code, loaded_at) values
    ('a0320000-0000-4000-8000-0000000009bc', repeat('e', 64), 'incomplete', now(), now(), 'record_failed', now()) returning 1) select * from x;
  update public.account_deletion_receipts set status = 'completed', reason_code = null, record_copies = 1 where id = 'a0320000-0000-4000-8000-0000000009bc'$$);

savepoint refused_late;
insert into public.account_deletion_receipts (subject_digest, status, finished_at, deleting_at, reason_code) values
  (public.account_subject_digest('a0320000-0000-4000-8000-00000000000b'), 'blocked', now(), now(), 'storage_failed');
select pg_temp.expect('C13 one refused after it had started is for two people to decide, not forgotten',
  jsonb_array_length(public.deletion_replay_check() -> 'undecided') = 1 and not public.deletion_replay_check() -> 'due' @> '["a0320000-0000-4000-8000-00000000000b"]');
rollback to refused_late;

savepoint numbers;
delete from public.account_deletion_receipts;
insert into public.account_deletion_receipts (id, subject_digest) select gen_random_uuid(), repeat('f', 64) from generate_series(1, 4);
update public.account_deletion_receipts set deleting_at = now();
select pg_temp.expect('C11 deletions are numbered without a gap', (select array_agg(deletion_no order by deletion_no) = '{1,2,3,4}' from public.account_deletion_receipts)
  and public.deletion_replay_check() -> 'problems' @> '[{"problem": "record_missing"}]' is false);
delete from public.account_deletion_receipts where deletion_no = 3;
select pg_temp.expect('C12 one missing everywhere is noticed', public.deletion_replay_check() -> 'problems' @> '[{"place": "deletion record 3", "problem": "record_missing"}]');
rollback to numbers;

delete from auth.users where id = 'a0320000-0000-4000-8000-00000000000a';
select pg_temp.expect('D3 gone again', not pg_temp.has('due', 'a0320000-0000-4000-8000-00000000000a'));
update public.profiles set name = 'knew a0320000-0000-4000-8000-00000000000a' where id = 'a0320000-0000-4000-8000-00000000000b';
select pg_temp.expect('D3b another person''s note is not a return', not pg_temp.has('due', 'a0320000-0000-4000-8000-00000000000a'));
insert into cover.t values (1, 'was a0320000-0000-4000-8000-00000000000a');
select pg_temp.expect('D4 found in a copy that has no login', pg_temp.has('due', 'a0320000-0000-4000-8000-00000000000a'));
select pg_temp.expect('D5 and the copy itself is a problem', public.deletion_replay_check() -> 'problems' @> '[{"place": "cover.t", "problem": "unknown_table"}]');

select pg_temp.expect_error('D6 no file for an account that is gone, whoever sends it', '42501',
  $$insert into storage.objects (bucket_id, name) values ('journal-images', 'A0320000-0000-4000-8000-00000000000A/x.png')$$);
insert into storage.objects (bucket_id, name) values ('journal-images', 'a0320000-0000-4000-8000-00000000000b/x.png');
select pg_temp.expect_error('D7 nor by renaming one', '42501',
  $$update storage.objects set name = 'a0320000-0000-4000-8000-00000000000a/x.png' where name like 'a0320000-0000-4000-8000-00000000000b/%'$$);

select pg_temp.expect_error('E1 an anonymous coverage question', '42501', 'set local role anon; select public.my_data_coverage()');
set local role service_role;
select pg_temp.expect_error('E2 the service may not reclassify', '42501', $$update public.personal_data_registry set class = 'none' where name = 'public.profiles'$$);
select pg_temp.expect_error('E3 nor may it add an entry', '42501', $$insert into public.personal_data_registry (kind, name) values ('schema', 'cover')$$);
set local role authenticated;
select pg_temp.act_as('a0320000-0000-4000-8000-00000000000b');
select pg_temp.expect('E4 a person sees their own', public.my_data_coverage() -> 'held' @> '{"public.profiles": 1, "auth.users": 1}');
select pg_temp.expect('E5 and only how many places are unknown', public.my_data_coverage() -> 'unchecked' @> '{"unknown_schema": 1}' and public.my_data_coverage()::text not like '%cover.t%');
rollback;
