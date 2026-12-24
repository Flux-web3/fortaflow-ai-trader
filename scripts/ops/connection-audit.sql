-- Connection audit: orphaned credentials, stale jobs, cross-owner rows. READ-ONLY.
--
-- Returns counts only: no ids, labels, account numbers or other personal data. It names no
-- column newer than migration 0015, so it runs before and after 0031.
--
-- `problem` rows must be 0. Anything else: docs/operations/connection-disconnect-runbook.md.
-- `info` rows are context and may be any number.
--
-- It is one select, so it is the same in psql and in the Supabase SQL editor.
select kind, what, count from (values
  (1, 'problem', 'credentials on a disconnected connection', (select count(*) from provider_credentials x join provider_connections c on c.id=x.connection_id where c.status='disconnected')),
  (2, 'problem', 'live computers on a disconnected connection', (select count(*) from connector_devices x join provider_connections c on c.id=x.connection_id where c.status='disconnected' and x.revoked_at is null)),
  (3, 'problem', 'usable pairing codes on a disconnected connection', (select count(*) from connector_pairings x join provider_connections c on c.id=x.connection_id where c.status='disconnected' and x.claimed_at is null and x.expires_at>now())),
  (4, 'problem', 'open sync jobs on a disconnected connection', (select count(*) from provider_sync_jobs x join provider_connections c on c.id=x.connection_id where c.status='disconnected' and x.status in ('queued','running'))),
  (5, 'problem', 'running sync jobs whose lease ended over 1 hour ago', (select count(*) from provider_sync_jobs where status='running' and locked_until < now() - interval '1 hour')),
  (6, 'problem', 'queued sync jobs older than 24 hours', (select count(*) from provider_sync_jobs where status='queued' and created_at < now() - interval '24 hours')),
  (7, 'problem', 'provider_credentials: owner differs from the connection', (select count(*) from provider_credentials x join provider_connections c on c.id=x.connection_id where x.user_id<>c.user_id)),
  (8, 'problem', 'provider_accounts: owner differs from the connection', (select count(*) from provider_accounts x join provider_connections c on c.id=x.connection_id where x.user_id<>c.user_id)),
  (9, 'problem', 'provider_sync_jobs: owner differs from the connection', (select count(*) from provider_sync_jobs x join provider_connections c on c.id=x.connection_id where x.user_id<>c.user_id)),
  (10, 'problem', 'connector_pairings: owner differs from the connection', (select count(*) from connector_pairings x join provider_connections c on c.id=x.connection_id where x.user_id<>c.user_id)),
  (11, 'problem', 'connector_devices: owner differs from the connection', (select count(*) from connector_devices x join provider_connections c on c.id=x.connection_id where x.user_id<>c.user_id)),
  (12, 'problem', 'provider_sync_jobs: account belongs to another connection', (select count(*) from provider_sync_jobs x join provider_accounts a on a.id=x.account_id where x.connection_id<>a.connection_id)),
  (13, 'problem', 'provider_instruments: owner differs from the account', (select count(*) from provider_instruments x join provider_accounts a on a.id=x.account_id where x.user_id<>a.user_id)),
  (14, 'problem', 'provider_orders: owner differs from the account', (select count(*) from provider_orders x join provider_accounts a on a.id=x.account_id where x.user_id<>a.user_id)),
  (15, 'problem', 'provider_executions: owner differs from the account', (select count(*) from provider_executions x join provider_accounts a on a.id=x.account_id where x.user_id<>a.user_id)),
  (16, 'problem', 'provider_positions: owner differs from the account', (select count(*) from provider_positions x join provider_accounts a on a.id=x.account_id where x.user_id<>a.user_id)),
  (17, 'problem', 'provider_balances: owner differs from the account', (select count(*) from provider_balances x join provider_accounts a on a.id=x.account_id where x.user_id<>a.user_id)),
  (18, 'problem', 'provider_transactions: owner differs from the account', (select count(*) from provider_transactions x join provider_accounts a on a.id=x.account_id where x.user_id<>a.user_id)),
  (19, 'problem', 'provider_sync_cursors: owner differs from the account', (select count(*) from provider_sync_cursors x join provider_accounts a on a.id=x.account_id where x.user_id<>a.user_id)),
  (20, 'problem', 'broker_credentials: owner differs from the connection', (select count(*) from broker_credentials x join broker_connections c on c.id=x.connection_id where x.user_id<>c.user_id)),
  (21, 'problem', 'broker_trades: owner differs from the connection', (select count(*) from broker_trades x join broker_connections c on c.id=x.connection_id where x.user_id<>c.user_id)),
  (22, 'problem', 'journal_entries: linked to an account of another owner', (select count(*) from journal_entries x join provider_accounts a on a.id=x.provider_account_id where x.user_id<>a.user_id)),
  (23, 'problem', 'browser roles: privileges on tables that hold secrets', (select count(*) from (values ('provider_credentials'),('connector_devices'),('connector_pairings'),('broker_credentials')) t(n), (values ('anon'),('authenticated')) r(n) where has_table_privilege(r.n, 'public.'||t.n, 'select') and exists (select 1 from pg_policies p where p.schemaname='public' and p.tablename=t.n))),
  (24, 'info', 'provider connections', (select count(*) from provider_connections)),
  (25, 'info', 'of which disconnected', (select count(*) from provider_connections where status='disconnected')),
  (26, 'info', 'computers ever paired', (select count(*) from connector_devices)),
  (27, 'info', 'stored provider credentials', (select count(*) from provider_credentials)),
  (28, 'info', 'old MetaTrader connections (MetaApi)', (select count(*) from broker_connections where platform::text in ('mt4','mt5'))),
  (29, 'info', 'cTrader connections', (select count(*) from broker_connections where platform::text='ctrader'))
) audit(n, kind, what, count)
order by n;
