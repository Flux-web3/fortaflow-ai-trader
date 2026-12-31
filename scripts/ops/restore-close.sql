-- Run as `postgres` on a restored database BEFORE anything can reach it, and on a running one to close it.
-- Nobody can read or change data through the API, sign in or upload, whatever key they have, until
-- scripts/ops/restore-open.sql has checked the deletions. A deleted person's login may be in the
-- backup, and its old password works again.
--
-- It takes permissions away inside the database, so it works from the moment it is committed: no
-- service has to read a setting first. Needs none of our migrations, so it closes any backup.
-- The operator's tool works over its own database connection (SUPABASE_DB_URL).
--
-- Two steps. The first waits for nobody. The second needs a lock on Storage's and Auth's tables, which
-- an upload that hangs may hold for as long as it likes, so it ends those connections until it has it.
-- It is closed when the last line says CLOSED, and not before.
begin;
revoke usage on schema public from public, anon, authenticated, service_role;
do $$
declare r text;
begin
  -- A revoke that changes nothing is only a warning.
  foreach r in array array['anon', 'authenticated', 'service_role'] loop
    if has_schema_privilege(r, 'public', 'usage') then
      raise exception 'NOT CLOSED: run this as the owner of the database' using errcode = '42501';
    end if;
  end loop;
end $$;
do $$ begin
  if to_regclass('public.database_gate') is not null then
    update public.database_gate set identity = 'closed by hand';
  end if;
end $$;
commit;
do $$
declare
  p record;
  v_table text;
  v_done boolean := false;
begin
  set local lock_timeout = '300ms';
  for i in 1..50 loop
    begin
      perform pg_terminate_backend(pid) from pg_stat_activity
        where datname = current_database() and usename in ('authenticator', 'supabase_auth_admin', 'supabase_storage_admin');
      create or replace function public.closed_after_restore() returns trigger language plpgsql set search_path = '' as $f$
      begin
        raise exception 'closed after a restore' using errcode = '55000';
      end;
      $f$;
      -- Upload links skip the policy below, and Auth has its own connection. It renews a session with an update. Removing stays possible: the replay removes.
      create or replace trigger a_closed_after_restore before insert or update on storage.objects
        for each statement execute function public.closed_after_restore();
      foreach v_table in array array['auth.users', 'auth.sessions', 'auth.refresh_tokens'] loop
        execute format('create or replace trigger a_closed_after_restore before insert or update on %s
                        for each statement execute function public.closed_after_restore()', v_table);
      end loop;
      -- Its name holds the time: records read before it (they may be in the backup) prove nothing.
      for p in select policyname from pg_policies where schemaname = 'storage' and tablename = 'objects' and policyname like 'closed after a restore %' loop
        execute format('drop policy %I on storage.objects', p.policyname);
      end loop;
      execute format('create policy %I on storage.objects as restrictive for all to anon, authenticated using (false) with check (false)',
        'closed after a restore ' || extract(epoch from clock_timestamp()));
      v_done := true;
    exception when lock_not_available or deadlock_detected then
      perform pg_stat_clear_snapshot();
    end;
    exit when v_done;
  end loop;
  if not v_done then
    raise exception 'NOT CLOSED for Auth and Storage: something else holds their tables. Run this again.' using errcode = '55000';
  end if;
end $$;
-- What had begun before that still has its permissions. End it, and wait until it has ended.
do $$
declare v_left text;
begin
  for i in 1..50 loop
    perform pg_stat_clear_snapshot();
    select string_agg(a.pid::text, ', ') into v_left from (
      select pid, pg_terminate_backend(pid) from pg_stat_activity
      where datname = current_database() and usename in ('authenticator', 'supabase_auth_admin', 'supabase_storage_admin')
        -- One that connected after the closure has nothing.
        and backend_start < transaction_timestamp()) a;
    exit when v_left is null;
    perform pg_sleep(0.1);
  end loop;
  if v_left is not null then
    raise exception 'CLOSED, but these connections are still finishing what they began: %. Run this again.', v_left using errcode = '55000';
  end if;
end $$;
\echo CLOSED
