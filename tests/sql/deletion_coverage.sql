-- ===========================================================================
-- 0032: deletion coverage, at the database. tests/db/deletion-coverage.local.test.ts covers the
-- function, the operator's tool and the export.
--   A. Every place in this database is classified. **A migration that adds a table, schema or
--      bucket fails here until it also adds a row to personal_data_registry.**
--   B. Searching finds whole addresses only, in any spelling of the id.
--   C. Records from outside load once, merge, and refuse a contradiction.
--   D. After a restore, a deleted person is found with a login, or only in a copy without one; an
--      unfinished deletion is a question, not an answer.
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
select pg_temp.expect('B2 any spelling is found: ' || pg_temp.found(), pg_temp.found() = 5);
truncate cover.t;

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
  $$insert into public.account_deletion_receipts (subject_digest, status, finished_at, record_copies, blockers) values (repeat('c', 64), 'completed', now(), 1, '[{}]')$$);

delete from auth.users where id = 'a0320000-0000-4000-8000-00000000000a';
select pg_temp.expect('D3 gone again', not pg_temp.has('due', 'a0320000-0000-4000-8000-00000000000a'));
insert into cover.t values (1, 'was a0320000-0000-4000-8000-00000000000a');
select pg_temp.expect('D4 found in a copy that has no login', pg_temp.has('due', 'a0320000-0000-4000-8000-00000000000a'));
select pg_temp.expect('D5 and the copy itself is a problem', public.deletion_replay_check() -> 'problems' @> '[{"place": "cover.t", "problem": "unknown_table"}]');

select pg_temp.expect_error('E1 an anonymous coverage question', '42501', 'set local role anon; select public.my_data_coverage()');
set local role service_role;
select pg_temp.expect_error('E2 the service may not reclassify', '42501', $$update public.personal_data_registry set class = 'none' where name = 'public.profiles'$$);
select pg_temp.expect_error('E3 nor may it add an entry', '42501', $$insert into public.personal_data_registry (kind, name) values ('schema', 'cover')$$);
set local role authenticated;
select pg_temp.act_as('a0320000-0000-4000-8000-00000000000b');
select pg_temp.expect('E4 a person sees their own', public.my_data_coverage() -> 'held' @> '{"public.profiles": 1, "auth.users": 1}');
select pg_temp.expect('E5 and only how many places are unknown', public.my_data_coverage() -> 'unchecked' @> '{"unknown_schema": 1}' and public.my_data_coverage()::text not like '%cover.t%');
rollback;
