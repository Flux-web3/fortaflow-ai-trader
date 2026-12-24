-- Behaviour of a restored copy. Raises on the first problem. Never run on a live database.
do $$ begin
  if current_database() = 'postgres' then raise exception 'this is not a restored copy'; end if;
end $$;

-- 1. Lineage: every run points at a version of its own strategy and owner, and so does every trade.
do $$
declare n bigint; total bigint;
begin
  select count(*) into total from public.backtests;
  if total = 0 or not exists (select 1 from public.backtest_trades) then
    raise exception 'there are no runs with trades to check; run scripts/e2e/operations.mjs first';
  end if;
  select count(*) into n from public.backtests b
    left join public.strategy_versions v on v.id = b.strategy_version_id
    where b.strategy_version_id is not null
      and (v.id is null or v.strategy_id <> b.strategy_id or v.user_id <> b.user_id);
  if n > 0 then raise exception '% runs lost their version', n; end if;
  select count(*) into n from public.backtest_trades t
    left join public.backtests b on b.id = t.backtest_id where b.id is null or b.user_id <> t.user_id;
  if n > 0 then raise exception '% trades lost their run', n; end if;
end $$;

-- 2. Isolation: as one person, only that person's rows; as nobody, none.
begin;
select set_config('request.jwt.claims',
  '{"sub":"bbbbbbbb-0000-4000-8000-00000000000b","role":"authenticated"}', true) \g /dev/null
set local role authenticated;
do $$ begin
  if (select count(*) from public.strategies) = 0 then raise exception 'B cannot see their own strategies'; end if;
  if exists (select 1 from public.strategies where user_id <> 'bbbbbbbb-0000-4000-8000-00000000000b')
     or exists (select 1 from public.backtests where user_id <> 'bbbbbbbb-0000-4000-8000-00000000000b')
  then raise exception 'B can see rows of others'; end if;
end $$;
rollback;

-- 3. A finished run still cannot be rewritten by its owner.
begin;
select set_config('request.jwt.claims',
  '{"sub":"aaaaaaaa-0000-4000-8000-00000000000a","role":"authenticated"}', true) \g /dev/null
set local role authenticated;
do $$ begin
  begin
    update public.backtests set initial_capital = initial_capital + 1 where status = 'complete';
  exception when others then return;
  end;
  if found then raise exception 'a finished run could be rewritten'; end if;
end $$;
rollback;

-- 4. An account deleted after the backup came back with it. Its receipt, exported before the
--    restore, finds it; deleting it again leaves nothing in the database.
begin;
insert into public.account_deletion_receipts (subject_digest, status, finished_at, record_copies)
values (public.account_subject_digest('bbbbbbbb-0000-4000-8000-00000000000b'), 'completed', now(), 2);
do $$
declare n bigint; v_left jsonb;
begin
  select count(*) into n from public.accounts_due_for_redeletion();
  if n <> 1 then raise exception 'expected one account to delete again, found %', n; end if;
  delete from auth.users where id = 'bbbbbbbb-0000-4000-8000-00000000000b';
  perform public.account_erase_login_traces('bbbbbbbb-0000-4000-8000-00000000000b', '{trader.b@fortaflow.example.test}');
  v_left := public.account_footprint('bbbbbbbb-0000-4000-8000-00000000000b') - 'storage.objects';
  if v_left <> '{}'::jsonb then raise exception 'repeat deletion left %', v_left; end if;
  if (select count(*) from public.accounts_due_for_redeletion()) <> 0 then raise exception 'still due'; end if;
end $$;
rollback;
