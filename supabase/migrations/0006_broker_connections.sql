-- ---------------------------------------------------------------------------
-- 0006 — connected broker accounts and the trade history pulled from them.
--
-- Run after 0005. Idempotent: every statement guards itself, so re-running it
-- changes nothing.
--
-- Three tables, and the shape of them is what enforces the product rule that
-- "connected account data is removed when the account is disconnected":
--
--   broker_connections   one row per connected MT4 / MT5 / cTrader account
--   broker_trades        the pulled history, ON DELETE CASCADE from the above
--   broker_credentials   OAuth tokens, RLS-enabled with NO POLICY — see below
--
-- Disconnecting is a single DELETE of the broker_connections row. Postgres then
-- removes the trades and the credentials itself. That is deliberate: if the
-- cleanup lived in application code it would be one forgotten early-return away
-- from leaving a stranger's trade history in the database, and a failed request
-- halfway through would leave it half-deleted. The cascade cannot be skipped and
-- cannot half-happen.
-- ---------------------------------------------------------------------------

-- `create type` has no IF NOT EXISTS, hence the exception handler.
do $$
begin
  create type broker_platform as enum ('mt4', 'mt5', 'ctrader');
exception
  when duplicate_object then null;
end $$;

do $$
begin
  -- pending  — the row exists but the provider has not confirmed the account yet
  --            (MetaApi answers 202 while it works out the broker's settings)
  -- syncing  — a pull is in flight
  -- error    — the last attempt failed; last_error says why, in a sentence
  create type broker_connection_status as enum (
    'pending', 'connected', 'syncing', 'error', 'disconnected'
  );
exception
  when duplicate_object then null;
end $$;

-- ---------------------------------------------------------------------------
-- 1. broker_connections
-- ---------------------------------------------------------------------------

create table if not exists public.broker_connections (
  id                  uuid primary key default gen_random_uuid(),
  user_id             uuid not null references auth.users (id) on delete cascade,
  platform            broker_platform not null,
  -- What the trader calls this account. Free text; defaults to platform + login.
  label               text not null default '',
  -- The broker's account number. Text, not bigint: MT logins are numeric but
  -- leading zeros exist in the wild and nothing here does arithmetic on it.
  account_login       text not null,
  -- MT only — the broker's trading server name, e.g. 'ICMarketsSC-Demo'. cTrader
  -- has no equivalent; the live/demo split is carried by is_live instead.
  server              text not null default '',
  is_live             boolean not null default true,
  -- The provider's own identifier for this account, which is what every
  -- subsequent request is addressed to. A MetaApi account id is a uuid; a
  -- cTrader ctidTraderAccountId is an integer. Text holds both without a
  -- per-platform column.
  external_account_id text,
  status              broker_connection_status not null default 'pending',
  -- "and other data": the account snapshot, refreshed on every sync. Kept on the
  -- connection rather than in a history table because only the current value is
  -- ever shown — equity over time is derived from the trades.
  broker_name         text not null default '',
  currency            text not null default '',
  balance             numeric(18, 2),
  equity              numeric(18, 2),
  leverage            integer,
  last_synced_at      timestamptz,
  -- Empty string rather than null so the UI never has to distinguish "no error"
  -- from "error not recorded".
  last_error          text not null default '',
  synced_trades       integer not null default 0,
  created_at          timestamptz not null default now(),
  updated_at          timestamptz not null default now(),
  -- One connection per account per person. Reconnecting the same login updates
  -- the existing row instead of quietly creating a second one that syncs the
  -- same trades into a parallel history.
  unique (user_id, platform, account_login)
);

-- ---------------------------------------------------------------------------
-- 2. broker_trades — realised trades only, one row per closed position.
--
-- Not folded into journal_entries. The journal is what the trader wrote down
-- about their own decisions — adherence score, rule checklist, notes, screenshot
-- — and is theirs to edit. This is a read-only mirror of what the broker says
-- happened, rebuilt on every sync. Merging them would mean a sync could overwrite
-- someone's own notes, and a hand-logged trade would be indistinguishable from a
-- pulled one. Importing from here into the journal is a separate, deliberate act.
-- ---------------------------------------------------------------------------

create table if not exists public.broker_trades (
  id            uuid primary key default gen_random_uuid(),
  connection_id uuid not null references public.broker_connections (id) on delete cascade,
  user_id       uuid not null references auth.users (id) on delete cascade,
  -- The broker's own id for the closing deal. Combined with connection_id this is
  -- what makes a re-sync an upsert: pulling an overlapping date range twice
  -- updates the same rows instead of duplicating the history.
  external_id   text not null,
  position_id   text not null default '',
  symbol        text not null default '',
  -- Nullable on purpose. Deposits, withdrawals and credit adjustments come back
  -- in the same history feed and have no side; they are stored so the balance
  -- reconciles, and a direction of 'long' would be a fabrication.
  direction     direction,
  volume        numeric(18, 6) not null default 0,
  entry_price   numeric(18, 6),
  exit_price    numeric(18, 6),
  opened_at     timestamptz,
  closed_at     timestamptz not null,
  -- Gross result, then the two costs, then the net. Stored separately rather than
  -- as one figure because "why is my edge smaller than the backtest said" is
  -- usually commission and swap, and that is not answerable from a total.
  profit        numeric(18, 2) not null default 0,
  commission    numeric(18, 2) not null default 0,
  swap          numeric(18, 2) not null default 0,
  net_pnl       numeric(18, 2) not null default 0,
  comment       text not null default '',
  -- The provider's untouched payload. Providers add fields, rename them and scale
  -- money by a per-account exponent; keeping the original means a mapping bug is
  -- fixable by re-reading rows already pulled rather than re-syncing everyone.
  raw           jsonb not null default '{}'::jsonb,
  created_at    timestamptz not null default now(),
  unique (connection_id, external_id)
);

-- ---------------------------------------------------------------------------
-- 3. broker_credentials — OAuth tokens, and nothing the browser may ever read.
--
-- RLS is enabled and NO POLICY IS CREATED. That is the whole point, not an
-- omission: with RLS on and no policy, every request made with the publishable
-- key — which is compiled into the JavaScript every visitor downloads — matches
-- zero rows, for select, insert, update and delete alike. Only the service_role
-- key bypasses RLS, and that key exists solely inside the `broker` Edge Function.
--
-- MT4/MT5 accounts have no row here at all. Their investor password is forwarded
-- straight to MetaApi at connect time and never stored by us; what comes back is
-- an account id, which lives in broker_connections.external_account_id and is
-- useless without the server-side MetaApi token.
-- ---------------------------------------------------------------------------

create table if not exists public.broker_credentials (
  connection_id uuid primary key references public.broker_connections (id) on delete cascade,
  user_id       uuid not null references auth.users (id) on delete cascade,
  secret        jsonb not null default '{}'::jsonb,
  expires_at    timestamptz,
  updated_at    timestamptz not null default now()
);

-- ---------------------------------------------------------------------------
-- 4. Indexes. Every RLS policy filters on user_id, so it has to be indexed or
--    each query degrades into a full table scan.
-- ---------------------------------------------------------------------------

create index if not exists broker_connections_user_idx
  on public.broker_connections (user_id, created_at desc);
create index if not exists broker_trades_connection_idx
  on public.broker_trades (connection_id, closed_at desc);
create index if not exists broker_trades_user_idx
  on public.broker_trades (user_id, closed_at desc);

-- ---------------------------------------------------------------------------
-- 5. Row Level Security
-- ---------------------------------------------------------------------------

alter table public.broker_connections enable row level security;
alter table public.broker_trades      enable row level security;
alter table public.broker_credentials enable row level security;

-- `create policy` has no IF NOT EXISTS either, so drop first to stay re-runnable.
drop policy if exists "own rows" on public.broker_connections;
create policy "own rows" on public.broker_connections
  for all using ((select auth.uid()) = user_id)
          with check ((select auth.uid()) = user_id);

-- Read-only from the browser. The trades are a mirror of the broker's records —
-- only the Edge Function writes them, and letting the client edit a row would
-- make it disagree with the account it claims to reflect until the next sync
-- silently overwrote the change.
drop policy if exists "own rows"      on public.broker_trades;
drop policy if exists "read own rows" on public.broker_trades;
create policy "read own rows" on public.broker_trades
  for select using ((select auth.uid()) = user_id);

-- Nothing for broker_credentials, deliberately. See the note on the table above.
-- If a policy is ever added here, OAuth refresh tokens become readable by anyone
-- holding the publishable key alongside a session.
drop policy if exists "own rows" on public.broker_credentials;

-- ---------------------------------------------------------------------------
-- 6. Triggers
-- ---------------------------------------------------------------------------

drop trigger if exists broker_connections_touch on public.broker_connections;
create trigger broker_connections_touch before update on public.broker_connections
  for each row execute function public.touch_updated_at();

drop trigger if exists broker_credentials_touch on public.broker_credentials;
create trigger broker_credentials_touch before update on public.broker_credentials
  for each row execute function public.touch_updated_at();
