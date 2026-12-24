-- Undoes restore-close.sql, but only when nobody on record as deleted is in this database.
-- Run scripts/ops/account-deletion.ts replay first: this looks again, it loads no records.
--
-- Two people may accept named exceptions in the same session, and write down why:
--   set fortaflow.restore_accept = '<undecided receipt id>,deletion record 7';
--   set fortaflow.no_deletions_ever = 'on';   -- nobody was ever deleted from any copy
--   set fortaflow.no_outside_proof = 'on';    -- there is no checkpoint and no written-down code
do $$
declare
  v jsonb;
  v_accept text[] := string_to_array(coalesce(current_setting('fortaflow.restore_accept', true), ''), ',');
  v_policy text;
  v_replay record;
  v_closed timestamptz;
  v_unproven boolean := coalesce(current_setting('fortaflow.no_outside_proof', true), '') = 'on';
  v_never boolean := coalesce(current_setting('fortaflow.no_deletions_ever', true), '') = 'on';
begin
  select policyname into strict v_policy from pg_policies where schemaname = 'storage' and tablename = 'objects' and policyname like 'closed after a restore %';
  v_closed := to_timestamp(split_part(v_policy, 'closed after a restore ', 2)::float8);
  if to_regprocedure('public.deletion_history_check()') is null then
    if not v_never then
      raise exception 'not opened: this backup is older than 0033. Apply the migrations, then replay the deletions.' using errcode = '55000';
    end if;
  else
    -- Read since it was closed. The backup may hold rows from an earlier replay, which prove nothing.
    if not v_never and not exists (select 1 from public.account_deletion_receipts
        where loaded_at > v_closed) then
      raise exception 'not opened: no outside deletion records were loaded since it was closed' using errcode = '55000';
    end if;
    v := public.deletion_replay_check();
    v := jsonb_set(v, '{problems}', (v -> 'problems') || public.deletion_history_check());
    if v -> 'due' <> '[]'
       or exists (select 1 from jsonb_array_elements_text(v -> 'undecided') u where u <> all (v_accept))
       or exists (select 1 from jsonb_array_elements(v -> 'problems') p where p ->> 'place' <> all (v_accept)) then
      raise exception 'not opened: % due, % undecided, % problems', jsonb_array_length(v -> 'due'),
        jsonb_array_length(v -> 'undecided'), jsonb_array_length(v -> 'problems') using errcode = '55000';
    end if;
    -- The replay has to have finished since, on the very receipts that are here now.
    execute 'select * from public.deletion_replays where finished_at > $1 order by finished_at desc limit 1' into v_replay using v_closed;
    if not v_never then
      if v_replay.id is null then
        raise exception 'not opened: no replay has finished since it was closed' using errcode = '55000';
      end if;
      if (v_replay.receipts, v_replay.last_chain) is distinct from (
           (select count(*) from public.account_deletion_receipts where deleting_at is not null),
           (select chain from public.account_deletion_receipts where deletion_no is not null order by deletion_no desc limit 1)) then
        raise exception 'not opened: the receipts changed after the last replay. Replay again.' using errcode = '55000';
      end if;
      if v_replay.proof = 'none' and not v_unproven then
        raise exception 'not opened: nothing proved that the records are complete. Replay with a checkpoint or the last known deletion.' using errcode = '55000';
      end if;
    end if;
  end if;
  grant usage on schema public to public, anon, authenticated;
  execute format('drop policy %I on storage.objects', v_policy);
  -- Last: if anything above failed, the API stays closed.
  execute format('alter role authenticator in database %I reset pgrst.db_pre_request', current_database());
  drop function if exists public.refuse_while_restoring();
end $$;
notify pgrst, 'reload config';
notify pgrst, 'reload schema';
