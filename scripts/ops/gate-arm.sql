-- Run ONCE as `postgres`, after 0034 and before account deletion is switched on: from then on the API
-- asks the gate before every request, and a restored copy of this database is closed by itself.
-- Backups made before this do not know the gate. Close those by hand (restore-close.sql).
--
-- Safe to repeat. Refuses on a closed database: that one needs restore-open.sql. To undo it, see
-- supabase/rollback/0034_rollback.sql.
do $$ begin
  if public.database_gate_state() = 'closed' then
    raise exception 'not armed: this database is closed after a restore' using errcode = '55000';
  end if;
  if exists (select 1 from pg_db_role_setting s, unnest(s.setconfig) c
             where s.setrole = 'authenticator'::regrole and c like 'pgrst.db_pre_request=%' and c <> 'pgrst.db_pre_request=public.request_gate') then
    raise exception 'not armed: the API already asks another function' using errcode = '55000';
  end if;
  -- The row first: with the setting and no row everything is refused.
  insert into public.database_gate (identity) values (public.database_identity()) on conflict (singleton) do nothing;
  -- For every database in this cluster, so that one put in this one's place is asked too.
  alter role authenticator set pgrst.db_pre_request = 'public.request_gate';
  -- Auth has its own connection, and renews a session with an update.
  create or replace trigger refuse_while_closed before insert or update on auth.users for each statement execute function public.refuse_while_closed();
  create or replace trigger refuse_while_closed before insert or update on auth.sessions for each statement execute function public.refuse_while_closed();
  create or replace trigger refuse_while_closed before insert or update on auth.refresh_tokens for each statement execute function public.refuse_while_closed();
  if public.database_gate_state() <> 'open' then raise exception 'not armed' using errcode = '55000'; end if;
end $$;
notify pgrst, 'reload config';
notify pgrst, 'reload schema';
