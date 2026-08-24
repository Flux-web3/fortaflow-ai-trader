-- ---------------------------------------------------------------------------
-- 0008 — the provider integration layer: connections, accounts and everything
--        the sync engine pulls from a broker or an exchange.
--
-- Run after 0007. ADDITIVE ONLY: this file creates new types, new tables, new
-- indexes, new policies and new functions. It does not drop, rename or alter a
-- single object belonging to 0001-0007, so applying it cannot lose existing
-- data. Nothing here touches broker_connections, broker_trades or
-- broker_credentials from 0006 — the legacy MetaApi/cTrader path keeps working
-- unchanged while the provider path is built beside it.
--
-- Idempotent by construction, because it will be pasted into the SQL editor by
-- hand and possibly twice: every table is `create table if not exists`, every
-- index `create index if not exists`, every policy is dropped before it is
-- created, every enum is wrapped in the duplicate_object handler 0006
-- established, and both functions are `create or replace`.
--
-- THE ELEVEN TABLES, and why they are shaped this way
--   provider_connections    one credential grant
--   provider_credentials    the sealed secret — RLS ON, NO POLICY, see §3
--   provider_accounts       a tradable account inside a connection, plus its
--                           latest snapshot as columns rather than as history
--   provider_instruments    the markets an account can trade
--   provider_orders         intent
--   provider_executions     fills — the row count a trader would notice
--   provider_positions      current exposure
--   provider_balances       current assets
--   provider_transactions   the money ledger that is not a fill
--   provider_sync_jobs      the queue, claimed by lease — see §7
--   provider_sync_cursors   where the last durable write reached
--
-- THE UNIQUE CONSTRAINTS ARE THE CONTRACT, not an afterthought. Every synced
-- row is written with `upsert`, never `insert`, because the incremental window
-- deliberately re-reads days already pulled (a three-day overlap, because
-- brokers book swap and commission late). A conflict is therefore the NORMAL
-- case, which means a wrong key does not raise an error — it silently doubles a
-- trader's trade history. Each one below matches `CONFLICT_KEYS` in
-- supabase/functions/integrations/repo/tables.ts exactly, and the two must be
-- changed together or not at all.
--
-- Every key leads with `user_id` even where `account_id` alone would be unique.
-- That is deliberate rather than redundant: the service-role key inside the Edge
-- Function bypasses RLS, so `user_id` in the key means a row can only ever
-- collide with a row belonging to the same trader. A bug that confused two
-- accounts then inserts a duplicate rather than overwriting somebody else's
-- history.
--
-- ON DELETE CASCADE runs the whole way down, so disconnecting is one DELETE of
-- the provider_connections row and Postgres removes the accounts, the sealed
-- credential, the instruments, the orders, the fills, the positions, the
-- balances, the ledger, the queued jobs and the cursors itself. The same
-- argument 0006 records: cleanup in application code is one forgotten
-- early-return away from leaving a stranger's history in the database, and a
-- request that failed halfway would leave it half-deleted.
-- ---------------------------------------------------------------------------

-- ---------------------------------------------------------------------------
-- 1. Enumerated types.
--
-- One per closed union in supabase/functions/integrations/core/types.ts. They
-- are enums rather than text because every one of those unions already ends in
-- an escape hatch — `other`, `unknown`, `adjustment` — so an adapter meeting
-- something new has a legal value to map it to, and anything else is a mapper
-- bug worth failing loudly on rather than storing.
--
-- `create type` has no IF NOT EXISTS, hence the exception handler 0006 uses.
-- Each type needs its own block: a handler catches the first duplicate and
-- abandons the rest of the block, so one block for all of them would create
-- only the first missing type on a re-run.
--
-- The labels are the TypeScript literals verbatim, camelCase included
-- (`stopLimit`, `partiallyFilled`, `realisedPnl`). Renaming them to snake_case
-- would put a translation table between the adapters and the database whose only
-- purpose is aesthetic, and every mapper is one typo away from writing a label
-- that does not exist.
-- ---------------------------------------------------------------------------

-- Same five states as 0006's broker_connection_status, deliberately a separate
-- type rather than a reuse: coupling the two would mean a label added for a
-- provider had to be legal for a legacy broker row as well, and 0008 is not
-- allowed to alter a 0006 object.
do $$ begin
  create type provider_connection_status as enum
    ('pending', 'connected', 'syncing', 'error', 'disconnected');
exception when duplicate_object then null;
end $$;

-- `sandbox` is distinct from `demo`: a demo account is real infrastructure with
-- play money, a sandbox is a separate host that does not share order books.
do $$ begin
  create type provider_environment as enum ('live', 'demo', 'sandbox');
exception when duplicate_object then null;
end $$;

-- Which set of books inside a connection an account keeps. A segment, not an
-- asset class — both of Binance's futures wallets are `futures` and the
-- settlement difference between them rides on provider_accounts.settle_asset.
do $$ begin
  create type provider_account_segment as enum
    ('spot', 'margin', 'futures', 'options', 'funding', 'portfolio', 'trading');
exception when duplicate_object then null;
end $$;

do $$ begin
  create type provider_instrument_kind as enum
    ('spot', 'perp', 'future', 'option', 'forex', 'metal', 'index', 'cfd', 'crypto');
exception when duplicate_object then null;
end $$;

do $$ begin
  create type provider_side as enum ('buy', 'sell');
exception when duplicate_object then null;
end $$;

-- Not 0001's `direction` ('long','short') even though the labels coincide. That
-- type belongs to the journal and the backtester; widening its meaning to cover
-- hedge-mode exchange positions would make every future change to it a change to
-- two unrelated features at once.
do $$ begin
  create type provider_position_side as enum ('long', 'short');
exception when duplicate_object then null;
end $$;

do $$ begin
  create type provider_order_type as enum
    ('market', 'limit', 'stop', 'stopLimit', 'takeProfit', 'takeProfitLimit',
     'trailingStop', 'other');
exception when duplicate_object then null;
end $$;

-- `unknown` is a legitimate status and not a failure to try: some providers
-- return a historical order with no status field, and inferring `filled` from a
-- non-zero filled quantity would mislabel an order that partially filled and was
-- then cancelled.
do $$ begin
  create type provider_order_status as enum
    ('pending', 'open', 'partiallyFilled', 'filled', 'cancelled', 'rejected',
     'expired', 'unknown');
exception when duplicate_object then null;
end $$;

-- `GTX` is post-only under Binance's name for it; the others are the usual four.
do $$ begin
  create type provider_time_in_force as enum
    ('GTC', 'IOC', 'FOK', 'GTD', 'GTX', 'unknown');
exception when duplicate_object then null;
end $$;

-- Which side of the spread a fill was on, and therefore which fee schedule
-- applied. `unknown` is common on broker feeds and on older exchange history.
do $$ begin
  create type provider_liquidity as enum ('maker', 'taker', 'unknown');
exception when duplicate_object then null;
end $$;

do $$ begin
  create type provider_margin_mode as enum ('cross', 'isolated', 'unknown');
exception when duplicate_object then null;
end $$;

-- The nine kinds are the union of what the six providers actually report.
-- Anything that does not fit is `adjustment` with the provider's own wording in
-- provider_transactions.description — never dropped, because a movement missing
-- from the ledger is a balance that will not reconcile and no way to find out
-- why.
--
-- This type is half of provider_transactions' conflict key, so a label may never
-- be renamed: renaming one would change the key of every row that used it and
-- the next sync would insert duplicates beside them.
do $$ begin
  create type provider_transaction_kind as enum
    ('deposit', 'withdrawal', 'funding', 'fee', 'interest', 'realisedPnl',
     'rebate', 'transfer', 'adjustment');
exception when duplicate_object then null;
end $$;

do $$ begin
  create type provider_transaction_status as enum
    ('pending', 'completed', 'failed', 'cancelled', 'unknown');
exception when duplicate_object then null;
end $$;

-- Which of the three passes over an account's history a job is making.
do $$ begin
  create type provider_sync_mode as enum ('initial', 'incremental', 'reconcile');
exception when duplicate_object then null;
end $$;

-- The queue's states, and the whole vocabulary the worker may write.
--
--   queued     — waiting, or waiting out a backoff delay in `locked_until`
--   running    — leased until `locked_until`; reclaimable once that passes
--   succeeded  — terminal, never reclaimed
--   failed     — the attempt wrote a reason and pushed `locked_until` out by the
--                backoff delay; runnable again while attempts remain, terminal once
--                they are gone. `failed` IS the dead-letter state.
--   cancelled  — terminal, stopped on purpose rather than by an error
--
-- These five are exactly `JOB_STATUSES` in repo/tables.ts, in the same order,
-- because `sync-status` returns that union to the browser: a label here that is not
-- there is a value the client cannot render, and a label there that is not here is a
-- write Postgres rejects with `invalid input value for enum`.
--
-- There is deliberately NO `dead`. It was in an earlier draft of this file and was
-- wrong: `tables.ts` names it as the one status people reach for and must not add,
-- because a job that has given up is `failed` with `attempts` at the cap, and
-- sync/jobs.ts tells the two apart with `willRetry`, which is exactly
-- `status === 'failed' && attempts < maxAttempts`. A stored sixth state would give one
-- fact two representations that can disagree, and a UI querying `status = 'dead'`
-- would read "no dead-lettered jobs" when it meant "wrong column value".
--
-- Not 0001's `backtest_status`, whose success label is spelled `complete`. Two
-- spellings of success in one schema is how a claim query silently stops matching
-- a state, so this type is the single place the queue's words are defined and
-- §16's two functions are the only readers of them.
do $$ begin
  create type provider_job_status as enum
    ('queued', 'running', 'succeeded', 'failed', 'cancelled');
exception when duplicate_object then null;
end $$;

-- ---------------------------------------------------------------------------
-- NUMERIC PRECISION, once, because it applies to every table below.
--
-- Quantities, prices and money are numeric(38, 18) rather than 0006's
-- numeric(18, 2). That is not future-proofing, it is a correctness fix: 0006 held
-- MetaTrader and cTrader accounts denominated in fiat, where two decimals is the
-- whole story. These tables hold Binance, Bybit, OKX, Kraken and Coinbase, where
-- a balance of 0.00034 BTC is an ordinary holding and numeric(18, 2) rounds it to
-- zero. A rounded balance does not fail, it reconciles to the wrong number
-- quietly, which is the worst available outcome.
--
-- 18 decimal places is the ERC-20 maximum and covers every venue's tick sizes;
-- 20 integer digits is far beyond any real notional. Precision counts
-- (`price_precision`) are integers because they are counts, and `leverage` is
-- numeric(18, 4) because 3.5x exists.
-- ---------------------------------------------------------------------------

-- ---------------------------------------------------------------------------
-- 2. provider_connections — one credential grant.
--
-- Deliberately NOT unique on (user_id, provider_id): a trader may legitimately
-- hold two Binance keys, one read-only for the main account and one for a
-- sub-account, and a unique key there would make connecting the second silently
-- overwrite the first. Connection rows are inserted with an id we generate, which
-- is why `CONFLICT_KEYS` in tables.ts has no entry for this table.
-- ---------------------------------------------------------------------------

create table if not exists public.provider_connections (
  id               uuid primary key default gen_random_uuid(),
  user_id          uuid not null references auth.users (id) on delete cascade,
  -- The descriptor id from core/registry.ts: 'binance', 'bybit', 'metaapi'.
  -- Text and not an enum: a seventh provider is a code deploy, and requiring a
  -- migration to add one is exactly the coupling the descriptor design removes.
  provider_id      text not null,
  -- What the trader calls this connection. Defaults to the provider's name.
  label            text not null default '',
  status           provider_connection_status not null default 'pending',
  environment      provider_environment not null default 'live',
  -- The provider's own id for the grant, where it has one — OAuth mostly, null
  -- for API keys.
  external_id      text,
  -- When verify() last succeeded. Null on a connection that never has.
  last_verified_at timestamptz,
  -- Why the last attempt failed, as a sentence, or '' when nothing is wrong.
  -- Empty string rather than null so the UI never distinguishes "no error" from
  -- "error not recorded" — the same choice 0006 made.
  last_error       text not null default '',
  -- The non-secret per-connection settings: a MetaTrader server name, a broker's
  -- region, an account-type flag. Stored in the clear ON PURPOSE and kept strictly
  -- apart from provider_credentials, which is the encrypted half — a descriptor's
  -- AuthField decides which of the two a field belongs in, and `optionalOptions()`
  -- in actions/validate.ts names this column explicitly. A provider that accepted a
  -- secret as an option would have it stored in plaintext, so the split is the
  -- safeguard rather than an organisational preference.
  --
  -- jsonb and not text[]: the shape is a string-keyed map of strings, which is what
  -- validate.ts produces, and an array would need a separator convention that a
  -- broker's server name is free to contain.
  options          jsonb not null default '{}'::jsonb,
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now()
);

-- ---------------------------------------------------------------------------
-- 3. provider_credentials — the sealed secret, and nothing a browser may read.
--
-- RLS is enabled in §14 and NO POLICY IS EVER CREATED FOR THIS TABLE. That is
-- the entire security model of this table, not an omission: with RLS on and no
-- policy, every request made with the publishable key — which is compiled into
-- the JavaScript every visitor downloads — matches zero rows, for select, insert,
-- update and delete alike. Only the service_role key bypasses RLS, and that key
-- exists solely inside the `integrations` Edge Function.
--
-- ADDING A POLICY HERE IS A SECURITY BUG. Not a loosening, a bug: it would make
-- sealed API secrets and OAuth refresh tokens readable by anyone holding the
-- publishable key alongside any session.
--
-- The envelope from core/crypto.ts is three columns rather than one jsonb blob so
-- that `key_version` is a first-class indexed column. `needsResealing()` exists,
-- which means a key rotation has to be able to ask "which credentials are still
-- sealed under the previous key" — a question `secret->>'key_version'` can only
-- answer with a full table scan.
--
-- One row per connection, not per account: three accounts behind one API key
-- would otherwise mean the same ciphertext stored three times and nothing single
-- to revoke.
-- ---------------------------------------------------------------------------

create table if not exists public.provider_credentials (
  connection_id uuid primary key
                references public.provider_connections (id) on delete cascade,
  user_id       uuid not null references auth.users (id) on delete cascade,
  -- Base64 of ciphertext‖tag, exactly as crypto.subtle.encrypt returns it.
  ciphertext    text not null,
  -- Base64 of the twelve random bytes used for this seal and only this seal.
  iv            text not null,
  -- Which key sealed it. Selects the key in open() and drives re-sealing.
  --
  -- NO DEFAULT, deliberately, and the check is why: '' is not a version. A row
  -- inserted without one falls into crypto.ts's unknown-version path, which tries
  -- every key in the keyring — a timing-oracle defence, not a correctness path. It
  -- decrypts fine today and fails the moment the current key rotates out. Worse,
  -- rotation is finished when `select count(*) ... where key_version = $outgoing`
  -- reaches zero, and '' matches neither the outgoing nor the incoming version, so
  -- rotation would report itself complete while such a row was still sealed under
  -- a key about to be deleted. The pattern is fingerprint()'s output exactly: the
  -- low 48 bits of a domain-separated SHA-256, lower-case hex.
  key_version   text not null check (key_version ~ '^[0-9a-f]{12}$'),
  -- OAuth access-token expiry. Null for API keys, which do not expire.
  expires_at    timestamptz,
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now()
);

-- ---------------------------------------------------------------------------
-- 4. provider_accounts — a tradable account inside a connection, plus its
--    latest snapshot.
--
-- The snapshot is COLUMNS ON THIS ROW and not a provider_account_snapshots
-- table, matching what broker_connections does in 0006 and for the same reason:
-- only the current value is ever displayed, and equity over time is derived from
-- the executions and the ledger, which are already stored row by row. A history
-- table would be a second copy of a series we can already reconstruct, written
-- on every sync, and the first thing anyone would need is a query to find the
-- latest row per account.
--
-- Every figure in the snapshot is nullable and that is not laziness: cTrader can
-- report a balance but not equity without a live price stream, and reporting the
-- balance twice under two labels would tell a trader they had no floating loss
-- when they might have a large one.
--
-- CONFLICT KEY (user_id, connection_id, external_id) — matches
-- CONFLICT_KEYS.accounts. `external_id` is whatever the provider addresses this
-- account by, and where a provider has no id for a segment the adapter
-- synthesises a constant ('spot', 'usdm', 'coinm') and must keep using the same
-- constant forever, because it is a third of this key.
-- ---------------------------------------------------------------------------

create table if not exists public.provider_accounts (
  id             uuid primary key default gen_random_uuid(),
  user_id        uuid not null references auth.users (id) on delete cascade,
  connection_id  uuid not null
                 references public.provider_connections (id) on delete cascade,
  external_id    text not null,
  -- What to show the trader: 'Spot', 'USD-M Futures', 'MT5 5128834 (IC-Live)'.
  label          text not null default '',
  segment        provider_account_segment not null default 'trading',
  -- The account's own currency where it has a single one — MetaTrader, cTrader,
  -- Coinbase. Null on a multi-asset exchange wallet, which has no single one.
  currency       text,
  -- What derivatives on this account settle in, when that is a property of the
  -- account rather than of the market.
  settle_asset   text,
  environment    provider_environment not null default 'live',
  -- The broker's account number or the exchange's sub-account name.
  login          text,
  -- MetaTrader's trading server. Null everywhere it has no meaning.
  server         text,
  -- Narrows the provider descriptor for this one account. NULL means "everything
  -- the descriptor declares" — an empty array would mean "nothing", and the two
  -- must stay distinguishable: Binance as a provider supports positions, a
  -- Binance *spot* account has none, and an engine that called fetchPositions for
  -- it would record margin borrowings as open exposure.
  capabilities   text[],
  -- ---- snapshot, refreshed on every sync (core/types.ts AccountSnapshot) ----
  provider_name  text not null default '',
  balance        numeric(38, 18),
  equity         numeric(38, 18),
  leverage       numeric(18, 4),
  margin_used    numeric(38, 18),
  margin_free    numeric(38, 18),
  unrealised_pnl numeric(38, 18),
  -- When the snapshot above was read from the provider, which is not the same
  -- instant as the sync finishing.
  observed_at    timestamptz,
  last_synced_at timestamptz,
  last_error     text not null default '',
  -- The provider's untouched account payload, and separately the snapshot's.
  -- Providers add fields, rename them and scale money by a per-account exponent;
  -- keeping the original means a mapping bug is fixable by re-reading rows
  -- already stored rather than by re-syncing everybody.
  raw            jsonb not null default '{}'::jsonb,
  snapshot_raw   jsonb not null default '{}'::jsonb,
  created_at     timestamptz not null default now(),
  updated_at     timestamptz not null default now(),
  unique (user_id, connection_id, external_id)
);

-- ---------------------------------------------------------------------------
-- THE SYMBOL COLUMNS, once, because §5 to §9 all carry them.
--
--   provider_symbol  verbatim, exactly as the provider spells it, broker suffix
--                    included ('EURUSD.pro'). This is what addresses a request.
--   symbol           the normalised form: 'BTC/USDT:PERP', 'EUR/USD'. Exists so
--                    two providers' names for one market group together in the
--                    UI. Explicitly not a key.
--   instrument_kind  which of the nine market kinds it is.
--
-- All three are stored on every row rather than joined from provider_instruments
-- at read time, because the instrument list is a live view of what the provider
-- lists TODAY and a fill from eighteen months ago may name a market that has
-- since been delisted. A history that cannot render its own delisted symbols is a
-- history with holes in it.
--
-- `base` and `quote` are deliberately NOT repeated onto the history tables:
-- grouping by `symbol` answers every question grouping by `base` would, and two
-- more text columns on a hundred thousand fills is duplication the instrument
-- table already holds.
--
-- A PROVIDER'S OWN "last updated" TIME IS ALWAYS `provider_updated_at`, never
-- `updated_at`. `updated_at` is this row's bookkeeping and is maintained by the
-- touch trigger in §15, so a provider timestamp stored there would be silently
-- overwritten by the next write that touched the row — a corruption with no error
-- and no way to notice it from the data.
-- ---------------------------------------------------------------------------

-- ---------------------------------------------------------------------------
-- 5. provider_instruments — the markets one account can trade.
--
-- Per account rather than per provider, because they genuinely differ: a
-- MetaTrader broker's symbol list is that broker's, two Binance sub-accounts can
-- have different permissions, and the same venue lists different markets on spot
-- and on futures. Deduplicating across accounts would need a provider-level owner
-- that the tenancy model does not have.
--
-- The precision fields are here because they are the only honest way to round. A
-- quantity printed to eight decimals when the market trades in whole units reads
-- as a bug, and a price rounded to two decimals is wrong for anything quoted in
-- satoshis. Null where the provider does not publish a figure, so the caller
-- keeps full precision rather than guessing a scale.
--
-- CONFLICT KEY (user_id, account_id, provider_symbol) — CONFLICT_KEYS.instruments
-- ---------------------------------------------------------------------------

create table if not exists public.provider_instruments (
  id                 uuid primary key default gen_random_uuid(),
  user_id            uuid not null references auth.users (id) on delete cascade,
  account_id         uuid not null
                     references public.provider_accounts (id) on delete cascade,
  provider_symbol    text not null,
  symbol             text not null default '',
  base               text not null default '',
  quote              text not null default '',
  kind               provider_instrument_kind not null default 'spot',
  -- What the contract settles in, when that differs from the quote asset.
  settle             text,
  -- Expiry for dated contracts and options. Null on perpetuals and spot.
  expiry             timestamptz,
  -- How many units of the base asset one contract represents. Null for spot.
  contract_size      numeric(38, 18),
  price_precision    integer,
  quantity_precision integer,
  min_quantity       numeric(38, 18),
  -- Whether the market is currently listed and tradable, where the provider says.
  active             boolean not null default true,
  raw                jsonb not null default '{}'::jsonb,
  created_at         timestamptz not null default now(),
  updated_at         timestamptz not null default now(),
  unique (user_id, account_id, provider_symbol)
);

-- ---------------------------------------------------------------------------
-- 6. provider_orders — intent.
--
-- Kept separate from provider_executions because they answer different questions
-- and disagree usefully: an order that was placed and cancelled has no fill, an
-- order can fill in eleven pieces at eleven prices, and "why did I get half a
-- position" is only answerable if both sides are stored. Folding them together
-- would force a synthetic row for a cancelled order and lose the per-fill fee.
--
-- `reduce_only` and `post_only` are nullable rather than defaulted false, because
-- null means "this provider does not expose the flag" and false means "it does and
-- the order was not". A default of false would state as fact something no venue
-- ever told us.
--
-- CONFLICT KEY (user_id, account_id, external_id) — CONFLICT_KEYS.orders
-- ---------------------------------------------------------------------------

create table if not exists public.provider_orders (
  id                  uuid primary key default gen_random_uuid(),
  user_id             uuid not null references auth.users (id) on delete cascade,
  account_id          uuid not null
                      references public.provider_accounts (id) on delete cascade,
  -- The provider's order id, unique per account, which is what makes the upsert
  -- idempotent rather than the engine remembering what it already wrote.
  external_id         text not null,
  -- The id the client supplied when placing it, where the provider echoes one.
  client_order_id     text,
  provider_symbol     text not null default '',
  symbol              text not null default '',
  instrument_kind     provider_instrument_kind not null default 'spot',
  side                provider_side not null,
  -- Quoted because `type` is a keyword in enough dialects to make an unquoted
  -- occurrence a coin flip. The column is plain lower-case `type`, and naming it
  -- anything else would put a rename between core/types.ts and every mapper.
  "type"              provider_order_type not null default 'other',
  status              provider_order_status not null default 'unknown',
  -- Ordered size, in whole units of the base asset or in contracts. Positive.
  quantity            numeric(38, 18) not null default 0,
  -- How much of `quantity` has filled. Zero on an untouched order.
  filled_quantity     numeric(38, 18) not null default 0,
  -- Null on a market order, which by definition has no limit price.
  price               numeric(38, 18),
  average_price       numeric(38, 18),
  -- Trigger price for stops and take-profits.
  stop_price          numeric(38, 18),
  time_in_force       provider_time_in_force not null default 'unknown',
  reduce_only         boolean,
  post_only           boolean,
  -- On hedge-mode providers, which side of the book the order acts on.
  position_side       provider_position_side,
  placed_at           timestamptz not null default now(),
  -- The last change the PROVIDER recorded: the fill, the cancellation, the
  -- expiry. See the note above §5 on why this is not called updated_at.
  provider_updated_at timestamptz,
  raw                 jsonb not null default '{}'::jsonb,
  created_at          timestamptz not null default now(),
  updated_at          timestamptz not null default now(),
  unique (user_id, account_id, external_id)
);

-- ---------------------------------------------------------------------------
-- 7. provider_executions — fills. The table a trader would notice being wrong.
--
-- CONFLICT KEY (user_id, account_id, external_id) — CONFLICT_KEYS.executions, and
-- the most important index in this migration. A fill's external_id is the
-- provider's own id for that fill, so this key is the answer to "running the same
-- sync twice must not create a duplicate trade": the second run computes the same
-- key, Postgres finds the row, and the write updates it in place. The requirement
-- is met by this index, not by the engine remembering what it did — which is the
-- only version that survives a crash halfway through a page.
--
-- Being upserted rather than inserted is also what makes the three-day overlap
-- window safe, and the overlap is not optional: brokers book swap and commission
-- after the fill, so a fill read on the day it happened has an incomplete fee and
-- must be re-read and overwritten later.
--
-- `fee` is signed, negative when it cost the trader. A maker rebate is positive,
-- which is the whole reason it is signed rather than an absolute amount beside a
-- flag: summing an unsigned fee column gives the wrong net for any account that
-- ever earned a rebate.
-- ---------------------------------------------------------------------------

create table if not exists public.provider_executions (
  id                   uuid primary key default gen_random_uuid(),
  user_id              uuid not null references auth.users (id) on delete cascade,
  account_id           uuid not null
                       references public.provider_accounts (id) on delete cascade,
  -- The provider's fill id: its trade id, exec id or deal id.
  external_id          text not null,
  -- Text, not a foreign key to provider_orders. A fill's order may be older than
  -- the order history the provider will serve, and a null FK would either reject
  -- the fill or need the order invented to hold it.
  order_external_id    text,
  position_external_id text,
  provider_symbol      text not null default '',
  symbol               text not null default '',
  instrument_kind      provider_instrument_kind not null default 'spot',
  side                 provider_side not null,
  -- Filled size in whole units of the base asset or in contracts. Positive.
  quantity             numeric(38, 18) not null default 0,
  price                numeric(38, 18) not null default 0,
  -- Notional in the quote asset, when the provider gives it rather than making us
  -- multiply — the two disagree on venues that round the notional themselves.
  quote_quantity       numeric(38, 18),
  fee                  numeric(38, 18) not null default 0,
  -- Always present when `fee` is non-zero, and frequently not the quote asset.
  fee_currency         text not null default '',
  liquidity            provider_liquidity not null default 'unknown',
  -- The realised result the provider attributed to this fill, where it does.
  realised_pnl         numeric(38, 18),
  executed_at          timestamptz not null default now(),
  raw                  jsonb not null default '{}'::jsonb,
  created_at           timestamptz not null default now(),
  updated_at           timestamptz not null default now(),
  unique (user_id, account_id, external_id)
);

-- ---------------------------------------------------------------------------
-- 8. provider_positions — current exposure. Present tense, not history.
--
-- CONFLICT KEY (user_id, account_id, provider_symbol, side) —
-- CONFLICT_KEYS.positions. Keyed on the symbol and the side rather than on a
-- provider id for two reasons. A position is current state: there is exactly one
-- long and at most one short per market, and most providers give an open position
-- no durable id at all, so `external_id` is nullable and cannot be a key — under
-- Postgres's null-distinctness every sync would insert a fresh row beside the last
-- one.
--
-- `side` IS IN THE KEY AND MUST STAY THERE. A hedge-mode futures account holds a
-- long and a short on the same market simultaneously. Keying on the symbol alone
-- would have the second overwrite the first, and the trader's screen would show
-- one leg of a hedge as their whole exposure — a number that is not merely
-- incomplete but the opposite of the truth for the missing leg.
-- ---------------------------------------------------------------------------

create table if not exists public.provider_positions (
  id                  uuid primary key default gen_random_uuid(),
  user_id             uuid not null references auth.users (id) on delete cascade,
  account_id          uuid not null
                      references public.provider_accounts (id) on delete cascade,
  -- The provider's position id where it has one, null where a position is
  -- identified only by symbol and side. Stored either way, keyed on neither.
  external_id         text,
  provider_symbol     text not null,
  symbol              text not null default '',
  instrument_kind     provider_instrument_kind not null default 'perp',
  side                provider_position_side not null,
  -- Size held, in whole units of the base asset or in contracts. Never negative:
  -- the direction is `side`, and a signed quantity would encode it twice and
  -- eventually disagree with itself.
  quantity            numeric(38, 18) not null default 0,
  entry_price         numeric(38, 18),
  mark_price          numeric(38, 18),
  liquidation_price   numeric(38, 18),
  unrealised_pnl      numeric(38, 18),
  -- Realised so far on this position, where the provider tracks it per position.
  realised_pnl        numeric(38, 18),
  leverage            numeric(18, 4),
  margin_mode         provider_margin_mode not null default 'unknown',
  -- Margin currently committed, in the account's currency.
  margin              numeric(38, 18),
  opened_at           timestamptz,
  provider_updated_at timestamptz,
  raw                 jsonb not null default '{}'::jsonb,
  created_at          timestamptz not null default now(),
  updated_at          timestamptz not null default now(),
  unique (user_id, account_id, provider_symbol, side)
);

-- ---------------------------------------------------------------------------
-- 9. provider_balances — one asset's balance in one account.
--
-- `total` is stored as the provider reports it rather than computed as
-- free + locked, because on several exchanges it is not that sum: unrealised
-- futures profit, cross-margin collateral and pending withdrawals all land in a
-- wallet total without appearing in either component. Computing it would disagree
-- with the figure on the exchange's own screen, and they would be right.
--
-- CONFLICT KEY (user_id, account_id, asset) — CONFLICT_KEYS.balances
-- ---------------------------------------------------------------------------

create table if not exists public.provider_balances (
  id         uuid primary key default gen_random_uuid(),
  user_id    uuid not null references auth.users (id) on delete cascade,
  account_id uuid not null
             references public.provider_accounts (id) on delete cascade,
  -- The asset code as the provider spells it, uppercased: 'USDT', 'BTC', 'EUR'.
  asset      text not null,
  free       numeric(38, 18) not null default 0,
  locked     numeric(38, 18) not null default 0,
  total      numeric(38, 18) not null default 0,
  raw        jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (user_id, account_id, asset)
);

-- ---------------------------------------------------------------------------
-- 10. provider_transactions — everything that moved money and was not a fill.
--
-- CONFLICT KEY (user_id, account_id, kind, external_id) —
-- CONFLICT_KEYS.transactions. `kind` IS IN THE KEY AND IS NOT REDUNDANT.
-- Providers draw their ledger ids from per-endpoint sequences, so a deposit and a
-- funding payment can genuinely share the id '12345'. Without `kind` in the key
-- one would silently replace the other, the ledger would be short one movement,
-- and the balance would stop reconciling with no clue as to why — the failure is
-- a number that is quietly wrong, not an error anybody sees.
--
-- The discriminated union in core/types.ts is flattened into one table with the
-- per-kind columns nullable, rather than nine tables or a jsonb bag. One table
-- because reconciling a balance reads the ledger as a single stream ordered by
-- time, and nine tables would make that a nine-way union in every query.
-- Columns rather than jsonb because `amount`, `asset` and `occurred_at` are
-- summed, filtered and sorted on, and the per-kind fields are read by name in the
-- reconciler. The union stays the enforcement point: TypeScript refuses
-- `funding_rate` on a deposit, Postgres merely leaves it null.
--
-- `amount` is signed: negative when value left the trader. A withdrawal, a funding
-- payment paid and a fee are negative; a deposit, funding received and a rebate
-- are positive. This is the column the balance reconciles against, so an unsigned
-- amount here makes the whole ledger unusable.
-- ---------------------------------------------------------------------------

create table if not exists public.provider_transactions (
  id                   uuid primary key default gen_random_uuid(),
  user_id              uuid not null references auth.users (id) on delete cascade,
  account_id           uuid not null
                       references public.provider_accounts (id) on delete cascade,
  kind                 provider_transaction_kind not null,
  -- The provider's id for the movement, unique per account PER ENDPOINT — hence
  -- `kind` beside it in the key rather than this column alone.
  external_id          text not null,
  amount               numeric(38, 18) not null default 0,
  asset                text not null default '',
  occurred_at          timestamptz not null default now(),
  status               provider_transaction_status not null default 'unknown',
  -- A sentence for the trader, when the provider offers one, and the only place an
  -- `adjustment` explains itself. '' when the provider says nothing.
  description          text not null default '',
  -- ---- per-kind, all nullable because the kinds are genuinely disjoint ----
  -- deposit, withdrawal: the chain it moved on and the on-chain id. Null for fiat
  -- and for brokers.
  network              text,
  tx_id                text,
  -- withdrawal: the fee is charged separately from the amount on most providers.
  fee                  numeric(38, 18),
  fee_currency         text,
  -- funding, realisedPnl: always set. fee, interest: set only when the movement
  -- belongs to a market rather than to a borrowed asset.
  provider_symbol      text,
  symbol               text,
  -- funding: the rate applied, as a fraction. Null where only the payment is
  -- reported.
  funding_rate         numeric(38, 18),
  -- realisedPnl: which position the provider attributed it to.
  position_external_id text,
  -- transfer: the two sides of an internal move, in the provider's own terms
  -- ('SPOT', 'UMFUTURE', a portfolio uuid). Both null when the provider only says
  -- that a transfer happened.
  from_account         text,
  to_account           text,
  raw                  jsonb not null default '{}'::jsonb,
  created_at           timestamptz not null default now(),
  updated_at           timestamptz not null default now(),
  unique (user_id, account_id, kind, external_id)
);

-- ---------------------------------------------------------------------------
-- 11. provider_sync_jobs — the queue, claimed by lease.
--
-- Four columns carry the whole concurrency story: `status`, `locked_until`,
-- `attempts`, `started_at`. `run-jobs` is called by a cron schedule and by the
-- browser at the same time, and the wire contract requires that to be safe. Two
-- ticks that both selected status = 'queued' and then both marked it running would
-- each run the entire backfill, doubling every provider request and racing each
-- other's cursor writes. §16's provider_claim_sync_jobs() takes the lease and
-- selects the row in one statement, which is what makes the endpoint concurrent.
--
-- An expired lease is reclaimable, and that is not an edge case: an Edge Function
-- killed by its wall-clock limit never gets to write a status, so without
-- reclamation a job caught by the timeout stays 'running' forever and the trader's
-- connection never finishes.
--
-- `locked_until` is timestamptz, not epoch milliseconds. The port hands the clock
-- in as a number and repo/db.ts converts at the boundary; storing a bigint here
-- would make every operational query read to_timestamp(locked_until / 1000) and
-- make the backoff invisible to anyone looking at the table.
--
-- No unique constraint, and none in CONFLICT_KEYS: jobs are inserted, never
-- upserted. Two queued syncs for one account is not a bug to be deduplicated in
-- the schema — the second is claimed after the first completes and its overlap
-- window makes it cheap.
-- ---------------------------------------------------------------------------

create table if not exists public.provider_sync_jobs (
  id            uuid primary key default gen_random_uuid(),
  user_id       uuid not null references auth.users (id) on delete cascade,
  connection_id uuid not null
                references public.provider_connections (id) on delete cascade,
  -- Null on a connection-level job: the first sync has to discover the accounts
  -- before it can have one to work on.
  account_id    uuid references public.provider_accounts (id) on delete cascade,
  mode          provider_sync_mode not null default 'incremental',
  -- The capabilities this job was asked for: 'just balances', 'spot executions
  -- only'. Null or empty means everything the account declares.
  --
  -- NULLABLE, and that is a requirement rather than a looseness. `createJob()` in
  -- sync/jobs.ts writes `input.scope ? [...input.scope] : null`, an EXPLICIT null
  -- for an unscoped job — and an explicit null does not fall back to a column
  -- default, so `not null default '{}'` here would raise 23502 on every sync that
  -- did not name a capability, which is most of them. The read side is already
  -- null-safe: jobs.ts guards with `Array.isArray(...)` and treats anything else as
  -- the whole set, so null and '{}' mean the same thing to every reader.
  scope         text[],
  status        provider_job_status not null default 'queued',
  -- What the job is doing right now, as a sentence the trader reads on the
  -- connection card: 'Waiting to start', 'Reading fills, page 12'. Written by
  -- sync/jobs.ts on every progress report. Nullable rather than defaulted to ''
  -- because JOB_COLUMNS.phase is read through `asText`, which maps '' and null to
  -- the same absent value — so a default would only be a second spelling of null.
  phase         text,
  -- Progress as a fraction, and the two halves are deliberately not one column.
  -- `progress_done` is rows written so far; `progress_total` is how many are
  -- expected and is NULL whenever that is genuinely unknown — a provider that
  -- does not report a page count cannot be given a denominator, and inventing one
  -- would render as a progress bar that jumps backwards. The browser shows a
  -- determinate bar only when the total is present.
  progress_done  integer not null default 0,
  progress_total integer,
  -- The count INCLUDING the attempt in flight, incremented as the lease is taken
  -- rather than when the attempt ends — a worker killed by the wall clock never
  -- reaches its own error handler, and an attempt that is not counted is an
  -- attempt that can repeat forever.
  attempts      integer not null default 0,
  -- Both the lease and the backoff. A claim pushes it out by the lease; a failure
  -- pushes it out by the backoff delay from sync/backoff.ts.
  locked_until  timestamptz,
  started_at    timestamptz,
  finished_at   timestamptz,
  -- Why the last attempt failed, redacted and truncated by the engine before it
  -- gets here. Named `error` and NOT `last_error`, unlike provider_connections
  -- and provider_accounts, because JOB_COLUMNS.error in repo/tables.ts maps to
  -- exactly this name — the queue is the one table where the two spellings must
  -- not be interchanged.
  --
  -- Nullable, and null is the meaningful value: sync/jobs.ts clears it to null on
  -- every successful progress write, so `error is not null` is precisely "the
  -- last attempt failed". A '' default would make the same fact ambiguous, which
  -- is the opposite of the choice provider_connections.last_error makes for a
  -- column the UI renders directly.
  error         text,
  -- The window the job was asked for, so a reclaimed attempt asks for the same
  -- history rather than recomputing a window from a clock that has since moved.
  window_from   timestamptz,
  window_to     timestamptz,
  -- Anything else the action carried: a symbol allow-list, a reconcile target.
  payload       jsonb not null default '{}'::jsonb,
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now()
);

-- ---------------------------------------------------------------------------
-- 12. provider_sync_cursors — where the last durable write reached.
--
-- CONFLICT KEY (user_id, account_id, capability) — CONFLICT_KEYS.cursors.
--
-- A cursor is an opaque string owned by the adapter that produced it: a Binance
-- fromId, a Bybit nextPageCursor and an ISO instant are all valid values and
-- nothing outside the adapter may parse one. That is what lets a single paging
-- loop serve every provider, so the column is text and carries no structure.
--
-- Written only AFTER the page it describes is durably stored. The order is the
-- whole point: a cursor stored before its rows means a crash between the two loses
-- those rows permanently and silently, because the next sync starts after them and
-- no later run ever looks there again. Stored afterwards, a crash costs one page
-- re-read, which the conflict keys above make free.
--
-- `capability` is text and not an enum. The capability vocabulary lives in
-- core/capabilities.ts and grows when a provider gains an entity; requiring a
-- migration to add one would put a database change in the path of a TypeScript
-- one. The union is the enforcement point, and a cursor row naming a capability
-- nothing reads is inert rather than harmful.
-- ---------------------------------------------------------------------------

create table if not exists public.provider_sync_cursors (
  id         uuid primary key default gen_random_uuid(),
  user_id    uuid not null references auth.users (id) on delete cascade,
  account_id uuid not null
             references public.provider_accounts (id) on delete cascade,
  capability text not null,
  -- Quoted for the same reason as provider_orders."type": `cursor` is a keyword in
  -- enough dialects to be worth not gambling on. The column name is plain
  -- lower-case `cursor`, which is what the port's cursor() reads.
  "cursor"   text not null default '',
  -- The instant of the DURABLE WRITE, not of the read, and it is what every
  -- incremental window is measured back from. See §12's note on ordering: the
  -- cursor and this timestamp are written after the page they describe is stored.
  reached_at   timestamptz,
  -- Set once, when a capability has been backfilled all the way to the horizon,
  -- and NEVER CLEARED afterwards. That asymmetry is load-bearing: a routine
  -- incremental run does not reach the horizon and was never trying to, so writing
  -- "did this run complete" straight into the column would clear the flag on the
  -- first incremental sync after a successful backfill, `planWindow` would read the
  -- capability as interrupted, and the account would backfill two years again on
  -- every tick. `commitCursor` in sync/cursor.ts preserves the original instant.
  --
  -- It is also what distinguishes a backfill interrupted on page forty from one
  -- that finished, which is one of the six conditions the reconciler must detect.
  completed_at timestamptz,
  -- The window the last commit covered, kept so a resumed sync asks for the same
  -- history rather than recomputing a window from a clock that has since moved.
  window_from  timestamptz,
  window_to    timestamptz,
  -- Rows written for this capability, ACCUMULATED across every run rather than
  -- reset per run — which is what makes "synced but empty" (a row with zero) a
  -- different answer from "never synced" (no row at all), the distinction
  -- readCursor() depends on to stop quiet accounts re-backfilling nothing forever.
  --
  -- bigint because it only ever grows: an account synced every few minutes for
  -- years accumulates without a bound anyone has checked, and a counter that
  -- overflows is a sync that starts failing for a reason nobody would look for.
  rows_written bigint not null default 0,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (user_id, account_id, capability)
);

-- ---------------------------------------------------------------------------
-- 13. Indexes.
--
-- Three jobs, and only the first is obvious.
--
-- (a) Every RLS policy filters on user_id, so user_id leads an index on every
--     table or each query degrades into a full scan of everybody's history.
--
-- (b) A BARE (account_id) INDEX ON EVERY CHILD TABLE. This is the one that is
--     easy to leave out and expensive to have left out. The unique constraints
--     lead with user_id, so none of them can serve a lookup keyed on account_id
--     alone — and that is exactly the lookup Postgres performs for every row of
--     every child table when a cascade fires. Disconnecting an account with a
--     hundred thousand fills would otherwise sequentially scan executions, orders,
--     transactions, positions, balances and instruments, inside one transaction,
--     while the trader waits.
--
-- (c) The time-ordered composites the reads actually use: the history views page
--     by time descending, and the reconciler counts executions inside a window.
--
-- The unique constraints already create indexes, so nothing below repeats a
-- prefix one of them covers — (user_id, account_id) queries ride the unique index.
-- ---------------------------------------------------------------------------

create index if not exists provider_connections_user_idx
  on public.provider_connections (user_id, created_at desc);
create index if not exists provider_connections_provider_idx
  on public.provider_connections (user_id, provider_id);

-- Cheap answer to "which credentials are still sealed under the outgoing key",
-- which is the query that says whether a key rotation has finished.
create index if not exists provider_credentials_key_version_idx
  on public.provider_credentials (key_version);

create index if not exists provider_accounts_connection_idx
  on public.provider_accounts (connection_id);

create index if not exists provider_instruments_account_idx
  on public.provider_instruments (account_id);

create index if not exists provider_orders_account_idx
  on public.provider_orders (account_id);
create index if not exists provider_orders_placed_idx
  on public.provider_orders (user_id, account_id, placed_at desc);
-- Open orders are read as a set, and they are a tiny fraction of the table.
create index if not exists provider_orders_open_idx
  on public.provider_orders (user_id, account_id)
  where status in ('pending', 'open', 'partiallyFilled');

create index if not exists provider_executions_account_idx
  on public.provider_executions (account_id);
-- The reconciler's window count, and the per-account history page.
create index if not exists provider_executions_executed_idx
  on public.provider_executions (user_id, account_id, executed_at desc);
-- The portfolio-wide history page, across every account a trader has.
create index if not exists provider_executions_user_executed_idx
  on public.provider_executions (user_id, executed_at desc);

create index if not exists provider_positions_account_idx
  on public.provider_positions (account_id);

create index if not exists provider_balances_account_idx
  on public.provider_balances (account_id);

create index if not exists provider_transactions_account_idx
  on public.provider_transactions (account_id);
create index if not exists provider_transactions_occurred_idx
  on public.provider_transactions (user_id, account_id, occurred_at desc);
create index if not exists provider_transactions_user_occurred_idx
  on public.provider_transactions (user_id, occurred_at desc);

-- The claim query's index: it asks for runnable jobs ordered by age, and it is run
-- by every cron tick and every browser poll.
create index if not exists provider_sync_jobs_claim_idx
  on public.provider_sync_jobs (status, locked_until, created_at);
create index if not exists provider_sync_jobs_user_idx
  on public.provider_sync_jobs (user_id, created_at desc);
create index if not exists provider_sync_jobs_connection_idx
  on public.provider_sync_jobs (connection_id);
create index if not exists provider_sync_jobs_account_idx
  on public.provider_sync_jobs (account_id);

create index if not exists provider_sync_cursors_account_idx
  on public.provider_sync_cursors (account_id);

-- ---------------------------------------------------------------------------
-- 14. Row Level Security.
--
-- Enabled on all eleven tables. A table in the public schema without RLS is
-- readable by anyone holding the publishable key, which is compiled into the
-- JavaScript every visitor downloads.
--
-- The policies use `(select auth.uid()) = user_id` and not `auth.uid() = user_id`.
-- The subquery form lets the planner hoist the call out of the per-row loop and
-- evaluate it once; the bare form is a function call per row, which on a history
-- table of a hundred thousand fills is the difference between a page that loads
-- and one that times out. This is the house idiom — see 0006 — and the two forms
-- are otherwise identical in meaning.
--
-- WRITES ARE NOT GRANTED ON THE SYNCED TABLES, only reads. Everything from §4 down
-- is a mirror of what the provider says happened, written exclusively by the Edge
-- Function under the service-role key. Letting the browser edit a row would make it
-- disagree with the account it claims to reflect until the next sync silently
-- overwrote the change — and, worse, would make a fabricated fill indistinguishable
-- from a real one in the trader's own performance statistics. This follows
-- broker_trades in 0006.
--
-- provider_connections is the exception and takes a full policy: creating,
-- renaming and disconnecting are the trader's own actions, and a DELETE here is
-- what cascades the rest away.
-- ---------------------------------------------------------------------------

alter table public.provider_connections   enable row level security;
alter table public.provider_credentials   enable row level security;
alter table public.provider_accounts      enable row level security;
alter table public.provider_instruments   enable row level security;
alter table public.provider_orders        enable row level security;
alter table public.provider_executions    enable row level security;
alter table public.provider_positions     enable row level security;
alter table public.provider_balances      enable row level security;
alter table public.provider_transactions  enable row level security;
alter table public.provider_sync_jobs     enable row level security;
alter table public.provider_sync_cursors  enable row level security;

-- `create policy` has no IF NOT EXISTS, so each one is dropped first to keep this
-- file re-runnable.
--
-- provider_connections is `for select`, not `for all`. An earlier draft let the
-- browser insert, update and delete its own connection rows. The predicate held, so
-- it was never a cross-tenant hole, but it let a client fabricate a row with
-- `status = 'connected'` that never went through the connect flow — bad data and
-- queue noise from a key that ships in the bundle. Connect, verify and disconnect are
-- all function-mediated under service_role, which bypasses RLS, and `src/` contains
-- no reference to any provider_* table, so nothing loses a capability here. The
-- "own rows" drop below stays so a database that already has the wider policy from
-- that draft is narrowed rather than left with both.
drop policy if exists "own rows"      on public.provider_connections;
drop policy if exists "read own rows" on public.provider_connections;
create policy "read own rows" on public.provider_connections
  for select using ((select auth.uid()) = user_id);

drop policy if exists "read own rows" on public.provider_accounts;
create policy "read own rows" on public.provider_accounts
  for select using ((select auth.uid()) = user_id);

drop policy if exists "read own rows" on public.provider_instruments;
create policy "read own rows" on public.provider_instruments
  for select using ((select auth.uid()) = user_id);

drop policy if exists "read own rows" on public.provider_orders;
create policy "read own rows" on public.provider_orders
  for select using ((select auth.uid()) = user_id);

drop policy if exists "read own rows" on public.provider_executions;
create policy "read own rows" on public.provider_executions
  for select using ((select auth.uid()) = user_id);

drop policy if exists "read own rows" on public.provider_positions;
create policy "read own rows" on public.provider_positions
  for select using ((select auth.uid()) = user_id);

drop policy if exists "read own rows" on public.provider_balances;
create policy "read own rows" on public.provider_balances
  for select using ((select auth.uid()) = user_id);

drop policy if exists "read own rows" on public.provider_transactions;
create policy "read own rows" on public.provider_transactions
  for select using ((select auth.uid()) = user_id);

-- The connection card shows "syncing, 3 of 11 accounts", so the browser reads its
-- own queue. It does not write to it: enqueueing is an action on the Edge Function,
-- which decides the mode and the window.
drop policy if exists "read own rows" on public.provider_sync_jobs;
create policy "read own rows" on public.provider_sync_jobs
  for select using ((select auth.uid()) = user_id);

-- Readable so that "last synced through" is answerable without a function call.
-- Not writable: a client-set cursor would skip history that no later run would
-- ever look for again.
drop policy if exists "read own rows" on public.provider_sync_cursors;
create policy "read own rows" on public.provider_sync_cursors
  for select using ((select auth.uid()) = user_id);

-- ---------------------------------------------------------------------------
-- provider_credentials gets NO POLICY. Read §3 before adding one.
--
-- RLS is enabled above and this is the complete set of policies for that table:
-- none. Every request carrying the publishable key therefore matches zero rows for
-- select, insert, update and delete alike, including a request from the very user
-- who owns the credential. Only the service_role key bypasses RLS.
--
-- The drops below are here so that a policy added by hand in the dashboard is
-- removed the next time this migration is applied, rather than surviving because
-- nothing in the file mentions it.
-- ---------------------------------------------------------------------------
drop policy if exists "own rows"      on public.provider_credentials;
drop policy if exists "read own rows" on public.provider_credentials;

-- ---------------------------------------------------------------------------
-- 15. Triggers — updated_at, maintained by the database.
--
-- public.touch_updated_at() comes from 0001 and is reused rather than
-- reimplemented. Every table here is written by upsert, which means `updated_at`
-- answers the question the raw payload cannot: when did this row last actually
-- change. That is the first thing anyone asks when a fill's fee looks wrong, and a
-- value the writer has to remember to set is one the writer will eventually forget.
--
-- This is also why a provider's own modification time is `provider_updated_at`
-- everywhere: this trigger owns `updated_at` and would overwrite anything else
-- stored there on the next write.
-- ---------------------------------------------------------------------------

drop trigger if exists provider_connections_touch on public.provider_connections;
create trigger provider_connections_touch before update on public.provider_connections
  for each row execute function public.touch_updated_at();

drop trigger if exists provider_credentials_touch on public.provider_credentials;
create trigger provider_credentials_touch before update on public.provider_credentials
  for each row execute function public.touch_updated_at();

drop trigger if exists provider_accounts_touch on public.provider_accounts;
create trigger provider_accounts_touch before update on public.provider_accounts
  for each row execute function public.touch_updated_at();

drop trigger if exists provider_instruments_touch on public.provider_instruments;
create trigger provider_instruments_touch before update on public.provider_instruments
  for each row execute function public.touch_updated_at();

drop trigger if exists provider_orders_touch on public.provider_orders;
create trigger provider_orders_touch before update on public.provider_orders
  for each row execute function public.touch_updated_at();

drop trigger if exists provider_executions_touch on public.provider_executions;
create trigger provider_executions_touch before update on public.provider_executions
  for each row execute function public.touch_updated_at();

drop trigger if exists provider_positions_touch on public.provider_positions;
create trigger provider_positions_touch before update on public.provider_positions
  for each row execute function public.touch_updated_at();

drop trigger if exists provider_balances_touch on public.provider_balances;
create trigger provider_balances_touch before update on public.provider_balances
  for each row execute function public.touch_updated_at();

drop trigger if exists provider_transactions_touch on public.provider_transactions;
create trigger provider_transactions_touch before update on public.provider_transactions
  for each row execute function public.touch_updated_at();

drop trigger if exists provider_sync_jobs_touch on public.provider_sync_jobs;
create trigger provider_sync_jobs_touch before update on public.provider_sync_jobs
  for each row execute function public.touch_updated_at();

drop trigger if exists provider_sync_cursors_touch on public.provider_sync_cursors;
create trigger provider_sync_cursors_touch before update on public.provider_sync_cursors
  for each row execute function public.touch_updated_at();

-- ---------------------------------------------------------------------------
-- 16. The queue's two operations, in SQL because they cannot be done over REST.
--
-- WHY A FUNCTION AND NOT A QUERY IN repo/db.ts
-- Claiming a job must be one statement. Select-then-update over REST is two round
-- trips with a gap in the middle, and `run-jobs` is invoked by a cron schedule and
-- by the browser simultaneously — the wire contract requires that to be safe. Two
-- ticks that both read status = 'queued' and then both wrote 'running' would each
-- run the whole backfill, doubling every provider request and racing each other's
-- cursor writes. `for update skip locked` inside the same statement that takes the
-- lease makes the race impossible rather than unlikely; PostgREST cannot express
-- it, and neither can it express `attempts = attempts + 1`.
--
-- Invoker rights, NOT security definer. A definer function would let any
-- authenticated caller claim any trader's jobs, which is precisely the escalation
-- the tenancy model exists to prevent. Execute is granted to service_role alone in
-- §17, and that key lives only inside the Edge Function.
--
-- THE RUNNABLE PREDICATE IS WRITTEN TWICE, once in each function, and the two must
-- be changed together. Sharing it through a helper function would put a call in the
-- WHERE clause and stake the claim query's use of provider_sync_jobs_claim_idx on
-- the planner choosing to inline it. Adjacent copies are the version whose drift a
-- reviewer can see.
--
--   queued  / failed  — runnable once locked_until has passed (that is the backoff)
--   running           — runnable once the lease has expired, which is how a worker
--                       killed by the wall-clock limit is recovered rather than
--                       leaving the trader's connection stuck forever
--   succeeded / cancelled — never; both are terminal
--   attempts          — at or above the threshold is spent, so the job stays `failed`
--                       and is not reclaimed. `failed` with attempts at the cap IS
--                       the dead-letter state; there is no separate status for it.
--                       Null threshold means no ceiling.
-- ---------------------------------------------------------------------------

create or replace function public.provider_claim_sync_jobs(
  p_max          integer,
  p_now          timestamptz,
  p_lease_ms     integer,
  p_max_attempts integer default null
)
returns setof public.provider_sync_jobs
language sql
volatile
as $$
  with claimable as (
    select id
      from public.provider_sync_jobs
     where (p_max_attempts is null or attempts < p_max_attempts)
       and (
            (status in ('queued', 'failed')
              and (locked_until is null or locked_until <= p_now))
         or (status = 'running'
              and locked_until is not null and locked_until <= p_now)
       )
     order by created_at, id
     limit greatest(coalesce(p_max, 0), 0)
       for update skip locked
  )
  update public.provider_sync_jobs as j
     set status       = 'running',
         locked_until = p_now
                        + make_interval(secs => coalesce(p_lease_ms, 0)::double precision
                                               / 1000),
         attempts     = j.attempts + 1,
         started_at   = p_now
    from claimable as c
   where j.id = c.id
  returning j.*;
$$;

create or replace function public.provider_count_runnable_sync_jobs(
  p_now          timestamptz,
  p_max_attempts integer default null
)
returns bigint
language sql
stable
as $$
  select count(*)
    from public.provider_sync_jobs
   where (p_max_attempts is null or attempts < p_max_attempts)
     and (
          (status in ('queued', 'failed')
            and (locked_until is null or locked_until <= p_now))
       or (status = 'running'
            and locked_until is not null and locked_until <= p_now)
     );
$$;

-- ---------------------------------------------------------------------------
-- 17. Privileges — defence in depth, never a substitute for RLS.
--
-- RLS is what actually protects these tables, and the policies in §14 stand on
-- their own. What follows closes two doors that RLS does not cover.
--
-- (a) A newly created function grants EXECUTE to PUBLIC by default. Left alone,
--     any authenticated caller could invoke provider_claim_sync_jobs() and take
--     leases on other traders' jobs — the function reads no auth.uid() because the
--     worker legitimately crosses tenants, so RLS on the table is the only thing
--     that would stop it, and RLS does not apply to which rows an UPDATE inside a
--     function may see when the caller is service_role. Revoking from PUBLIC first
--     and granting to service_role alone is what makes the queue the Edge
--     Function's and nobody else's.
--
-- (b) provider_credentials has no policy, so the publishable key already matches
--     zero rows. Revoking the table privilege as well means a future migration that
--     adds a policy by accident still cannot expose ciphertext, because there is no
--     privilege underneath the policy for it to unlock.
--
-- Guarded on pg_roles because anon, authenticated and service_role are Supabase's
-- roles: on a plain Postgres this file should still apply rather than abort at the
-- last section.
-- ---------------------------------------------------------------------------

revoke execute on function
  public.provider_claim_sync_jobs(integer, timestamptz, integer, integer) from public;
revoke execute on function
  public.provider_count_runnable_sync_jobs(timestamptz, integer) from public;

do $$
begin
  if exists (select 1 from pg_roles where rolname = 'service_role') then
    grant execute on function
      public.provider_claim_sync_jobs(integer, timestamptz, integer, integer)
      to service_role;
    grant execute on function
      public.provider_count_runnable_sync_jobs(timestamptz, integer)
      to service_role;
  end if;

  if exists (select 1 from pg_roles where rolname = 'anon') then
    revoke all on public.provider_credentials from anon;
  end if;

  if exists (select 1 from pg_roles where rolname = 'authenticated') then
    revoke all on public.provider_credentials from authenticated;
  end if;
end $$;

-- ---------------------------------------------------------------------------
-- End of 0008. Nothing above dropped, renamed or altered an object created by
-- 0001-0007. The rollback lives in supabase/rollback/0008_rollback.sql and is
-- deliberately not a migration: `supabase db push` sweeps migrations/ in sorted
-- order, so teardown SQL kept there would be applied straight after the migration
-- it undoes.
-- ---------------------------------------------------------------------------
