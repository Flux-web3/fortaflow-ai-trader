-- ===========================================================================
-- 0031: a disconnected provider connection stores nothing, holds nothing, and stays that way.
-- One transaction ending in ROLLBACK. Concurrency is proved against the real API in
-- tests/db/connection-disconnect.local.test.ts; this file proves each rule on its own.
-- ===========================================================================
begin;
\set alice '11111111-1111-4111-8111-111111111111'
\set bob   '22222222-2222-4222-8222-222222222222'
\set conn  'c0310000-0000-4000-8000-000000000001'
\set other 'c0310000-0000-4000-8000-000000000002'
\set acct  'c0310000-0000-4000-8000-0000000000a1'
\set dev   'c0310000-0000-4000-8000-0000000000d1'
\set bobc  'c0310000-0000-4000-8000-0000000000b1'

create function pg_temp.ok(p_name text, p_pass boolean) returns void language plpgsql as $$
begin
  if p_pass is not true then raise exception 'DISCONNECT FAIL: %', p_name; end if;
end; $$;
-- Runs a statement that must be refused with this SQLSTATE.
create function pg_temp.refused(p_name text, p_state text, p_sql text) returns void language plpgsql as $$
begin
  begin execute p_sql;
  exception when others then
    if sqlstate = p_state then return; end if;
    raise exception 'DISCONNECT FAIL: % gave % (%), expected %', p_name, sqlstate, sqlerrm, p_state;
  end;
  raise exception 'DISCONNECT FAIL: % was accepted', p_name;
end; $$;
grant execute on all functions in schema pg_temp to service_role;

insert into auth.users (id, email) values (:'alice', 'alice@disc.test'), (:'bob', 'bob@disc.test') on conflict (id) do nothing;
set local role service_role;

insert into public.provider_connections (id, user_id, provider_id, status) values
  (:'conn', :'alice', 'metatrader5', 'connected'), (:'other', :'alice', 'binance', 'connected'),
  (:'bobc', :'bob', 'metatrader5', 'connected');
insert into public.provider_credentials (connection_id, user_id, ciphertext, iv, key_version) values
  (:'conn', :'alice', 'x', 'y', '0123456789ab'), (:'other', :'alice', 'x', 'y', '0123456789ab');
insert into public.provider_accounts (id, user_id, connection_id, external_id) values (:'acct', :'alice', :'conn', '555');
insert into public.provider_positions (user_id, account_id, provider_symbol, side, quantity) values (:'alice', :'acct', 'EURUSD', 'long', 1);
insert into public.connector_pairings (user_id, connection_id, code_hash, expires_at) values
  (:'alice', :'conn', 'code-open', now() + interval '10 min'), (:'alice', :'conn', 'code-open-2', now() + interval '10 min'),
  (:'bob', :'bobc', 'code-bob', now() + interval '10 min');
insert into public.connector_devices (id, user_id, connection_id, token_hash) values
  (:'dev', :'alice', :'conn', 'tok-1'), ('c0310000-0000-4000-8000-0000000000d9', :'bob', :'bobc', 'tok-bob');
insert into public.provider_sync_jobs (user_id, connection_id, account_id, status, locked_until) values
  (:'alice', :'conn', :'acct', 'queued', now()), (:'alice', :'conn', :'acct', 'running', now() + interval '5 min'),
  (:'alice', :'conn', :'acct', 'failed', now()), (:'alice', :'conn', :'acct', 'succeeded', null),
  (:'alice', :'other', null, 'queued', now());

-- Another user's connection: the same answer as one that does not exist, and no change.
select pg_temp.ok('foreign id looks absent', public.disconnect_provider_connection(:'bob', :'conn') = '{"found": false}'
  and public.disconnect_provider_connection(:'bob', gen_random_uuid()) = '{"found": false}');
select pg_temp.ok('foreign id changes nothing', (select status from public.provider_connections where id = :'conn') = 'connected');
select pg_temp.ok('foreign purge refused', not public.purge_provider_connection(:'bob', :'conn'));
select pg_temp.ok('purge needs a disconnect first', not public.purge_provider_connection(:'alice', :'conn'));

-- A row owned by somebody other than the connection's owner is refused, whatever writes it.
select pg_temp.refused('cross-user device', '42501', format('insert into public.connector_devices (user_id, connection_id, token_hash) values (%L, %L, ''x1'')', :'bob', :'conn'));
select pg_temp.refused('cross-user position', '42501', format('insert into public.provider_positions (user_id, account_id, provider_symbol, side, quantity) values (%L, %L, ''X'', ''long'', 1)', :'bob', :'acct'));
select pg_temp.refused('moving a device', '42501', format('update public.connector_devices set connection_id = %L where id = %L', :'other', :'dev'));

-- While connected, everything still works.
update public.provider_accounts set balance = 5 where id = :'acct';
select pg_temp.ok('claim works while connected', (select connection_id = :'conn' and user_id = :'alice'
  from public.claim_connector_pairing('code-open-2', now(), 'c0310000-0000-4000-8000-0000000000d2', 'tok-2', 'PC', 'mt5', null)));

-- Disconnect: one call, everything retired, state reported from what is stored.
create temporary table r1 as select public.disconnect_provider_connection(:'alice', :'conn') j;
select pg_temp.ok('result', (select (j->>'found')::boolean and (j->>'changed')::boolean
  and j->'remaining' = '{"credentials": 0, "live_devices": 0, "open_codes": 0, "open_jobs": 0}'
  and j->'devices' = '{"total": 2, "refused": 0, "unpaired": 0, "confirmed": 0}' from r1));
select pg_temp.ok('credential gone, the other one kept', (select array_agg(connection_id) from public.provider_credentials where user_id = :'alice') = array[:'other'::uuid]);
select pg_temp.ok('jobs', (select array_agg(status::text || ':' || (locked_until is null) order by status::text) from public.provider_sync_jobs where connection_id = :'conn')
  = array['cancelled:true', 'cancelled:true', 'cancelled:true', 'succeeded:true']);
select pg_temp.ok('the other connection is untouched', (select status from public.provider_sync_jobs where connection_id = :'other') = 'queued');
select pg_temp.ok('bob is untouched', (select revoked_at is null from public.connector_devices where token_hash = 'tok-bob')
  and (select expires_at > now() from public.connector_pairings where code_hash = 'code-bob'));
select pg_temp.ok('history kept', (select count(*) from public.provider_positions where account_id = :'acct') = 1);

-- Nothing gets back in.
select pg_temp.refused('reviving the connection', 'ZD001', format('update public.provider_connections set status = ''connected'' where id = %L', :'conn'));
select pg_temp.refused('an error status', 'ZD001', format('update public.provider_connections set status = ''error'' where id = %L', :'conn'));
select pg_temp.ok('open code cannot be claimed', not exists (select 1 from
  public.claim_connector_pairing('code-open', now() - interval '1 hour', gen_random_uuid(), 'tok-3', 'PC', 'mt5', null)));
select pg_temp.refused('late ' || t, 'ZD001', s) from (values
  ('credential', format('insert into public.provider_credentials (connection_id, user_id, ciphertext, iv, key_version) values (%L, %L, ''x'', ''y'', ''0123456789ab'')', :'conn', :'alice')),
  ('code', format('insert into public.connector_pairings (user_id, connection_id, code_hash, expires_at) values (%L, %L, ''n'', now())', :'alice', :'conn')),
  ('device', format('insert into public.connector_devices (user_id, connection_id, token_hash) values (%L, %L, ''n'')', :'alice', :'conn')),
  ('job', format('insert into public.provider_sync_jobs (user_id, connection_id) values (%L, %L)', :'alice', :'conn')),
  ('account update', format('update public.provider_accounts set balance = 9 where id = %L', :'acct')),
  ('new account', format('insert into public.provider_accounts (user_id, connection_id, external_id) values (%L, %L, ''2'')', :'alice', :'conn')),
  ('position upsert', format('insert into public.provider_positions (user_id, account_id, provider_symbol, side, quantity) values (%L, %L, ''EURUSD'', ''long'', 2)
     on conflict (user_id, account_id, provider_symbol, side) do update set quantity = excluded.quantity', :'alice', :'acct')),
  ('position prune', format('delete from public.provider_positions where account_id = %L', :'acct')),
  ('order', format('insert into public.provider_orders (user_id, account_id, external_id) values (%L, %L, ''1'')', :'alice', :'acct')),
  ('execution', format('insert into public.provider_executions (user_id, account_id, external_id) values (%L, %L, ''1'')', :'alice', :'acct')),
  ('transaction', format('insert into public.provider_transactions (user_id, account_id, kind, external_id) values (%L, %L, ''deposit'', ''1'')', :'alice', :'acct')),
  ('balance', format('insert into public.provider_balances (user_id, account_id, asset) values (%L, %L, ''USD'')', :'alice', :'acct')),
  ('instrument', format('insert into public.provider_instruments (user_id, account_id, provider_symbol) values (%L, %L, ''X'')', :'alice', :'acct')),
  ('cursor', format('insert into public.provider_sync_cursors (user_id, account_id, capability) values (%L, %L, ''orders'')', :'alice', :'acct')),
  ('job finish', format('update public.provider_sync_jobs set status = ''succeeded'' where connection_id = %L and status = ''cancelled''', :'conn'))
) v(t, s);

-- Revocation is final and keeps its first time; so does the evidence.
create temporary table rev as select revoked_at from public.connector_devices where id = :'dev';
update public.connector_devices set revoked_at = null, refused_at = '2026-01-02' where id = :'dev';
update public.connector_devices set revoked_at = now() + interval '1 day', refused_at = '2026-01-03' where id = :'dev';
select pg_temp.ok('first revocation stands', (select d.revoked_at = r.revoked_at and d.refused_at = '2026-01-02' from public.connector_devices d, rev r where d.id = :'dev'));

-- Again: same time, nothing changed, evidence counted.
select pg_temp.ok('repeat', (select not (n->>'changed')::boolean and n->>'disconnected_at' = j->>'disconnected_at'
  and n->'devices' = '{"total": 2, "refused": 1, "unpaired": 0, "confirmed": 1}'
  from r1, lateral (select public.disconnect_provider_connection(:'alice', :'conn') n) x));

-- Purge removes everything under it and nothing else; repeating it is harmless.
select pg_temp.ok('purge', public.purge_provider_connection(:'alice', :'conn'));
select pg_temp.ok('purge again', not public.purge_provider_connection(:'alice', :'conn'));
select pg_temp.ok('nothing left', (select count(*) from public.provider_accounts where connection_id = :'conn') = 0
  and (select count(*) from public.connector_devices where connection_id = :'conn') = 0
  and (select count(*) from public.connector_pairings where connection_id = :'conn') = 0
  and (select count(*) from public.provider_positions where account_id = :'acct') = 0
  and (select count(*) from public.provider_sync_jobs where connection_id = :'conn') = 0);
select pg_temp.refused('writing after a purge', 'ZD001', format('insert into public.provider_positions (user_id, account_id, provider_symbol, side, quantity) values (%L, %L, ''X'', ''long'', 1)', :'alice', :'acct'));

-- Deleting the user takes connected and disconnected connections alike.
select public.disconnect_provider_connection(:'alice', :'other') is not null as disconnected;
reset role;
insert into public.provider_accounts (id, user_id, connection_id, external_id) values ('c0310000-0000-4000-8000-0000000000b2', :'bob', :'bobc', '7');
insert into public.provider_positions (user_id, account_id, provider_symbol, side, quantity) values (:'bob', 'c0310000-0000-4000-8000-0000000000b2', 'X', 'long', 1);
delete from auth.users where id in (:'alice', :'bob');
select pg_temp.ok('user deletion leaves nothing', (select count(*) from public.provider_connections where user_id in (:'alice', :'bob'))
  + (select count(*) from public.connector_devices where user_id in (:'alice', :'bob'))
  + (select count(*) from public.connector_pairings where user_id in (:'alice', :'bob'))
  + (select count(*) from public.provider_positions where user_id in (:'alice', :'bob')) = 0);
\echo 'connection_disconnect: all checks passed'
rollback;
