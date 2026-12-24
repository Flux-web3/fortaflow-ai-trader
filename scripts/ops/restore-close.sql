-- Run as `postgres` straight after a restore, before anything else: nobody but the operator's tool
-- can read or change data until scripts/ops/restore-open.sql has checked the deletions.
-- A deleted person's login may be in the backup, and its old password works again.
revoke usage on schema public from public, anon, authenticated;
do $$ begin
  -- A revoke that changes nothing is only a warning.
  if has_schema_privilege('anon', 'public', 'usage') or has_schema_privilege('authenticated', 'public', 'usage') then
    raise exception 'NOT CLOSED: run this as the owner of the database' using errcode = '42501';
  end if;
end $$;
-- Its name holds the time: records read before it (they may be in the backup) prove nothing.
do $$
declare p record;
begin
  for p in select policyname from pg_policies where schemaname = 'storage' and tablename = 'objects' and policyname like 'closed after a restore %' loop
    execute format('drop policy %I on storage.objects', p.policyname);
  end loop;
  execute format('create policy %I on storage.objects as restrictive for all to anon, authenticated using (false) with check (false)',
    'closed after a restore ' || extract(epoch from clock_timestamp()));
end $$;
-- The edge functions use the server's own key, which passes everything above: a computer paired by a
-- deleted person could send trades again. So the API asks this function before every request, and only the
-- operator's tool says the word. It keeps out what runs by itself, not somebody who has the key.
create or replace function public.refuse_while_restoring() returns void language plpgsql set search_path = '' as $$
begin
  if coalesce(nullif(current_setting('request.headers', true), '')::json ->> 'x-fortaflow-restore', '') <> 'operator' then
    raise exception 'closed after a restore' using errcode = '42501';
  end if;
end;
$$;
grant execute on function public.refuse_while_restoring() to public;
do $$ begin
  execute format('alter role authenticator in database %I set pgrst.db_pre_request = %L', current_database(), 'public.refuse_while_restoring');
end $$;
notify pgrst, 'reload config';
notify pgrst, 'reload schema';
