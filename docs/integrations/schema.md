# Provider integration schema

The eleven tables migration `0008_integrations.sql` adds, what each column means, and
why the parts that look redundant are not.

- **Migration:** `supabase/migrations/0008_integrations.sql`
- **Rollback:** `supabase/rollback/0008_rollback.sql` — deliberately outside `migrations/`
- **Names and keys, in code:** `supabase/functions/integrations/repo/tables.ts`
- **The port these tables serve:** `supabase/functions/integrations/repo/port.ts`
- **The implementation:** `supabase/functions/integrations/repo/db.ts`

## Applying it

There is no Docker in this environment, so `supabase start` and `supabase db lint`
cannot run and this SQL has never been executed locally. It is written to be pasted
into the Supabase SQL Editor once, by hand, and to survive being pasted twice: every
table is `create table if not exists`, every index `create index if not exists`, every
policy is dropped before it is created, every enum is wrapped in the
`duplicate_object` handler, and both functions are `create or replace`.

**0008 is additive.** It creates new types, tables, indexes, policies and functions and
does not drop, rename or alter one object belonging to `0001`–`0007`. The legacy
`broker_connections` / `broker_trades` / `broker_credentials` path from `0006` is still
live, still read by `supabase/functions/broker/`, and untouched.

## The frozen contract

Every synced row is written with `upsert`, never `insert`, because the incremental
window deliberately re-reads days already pulled — a three-day overlap, because brokers
book swap and commission late. **A conflict is therefore the normal case, so a wrong
key does not raise an error: it silently doubles a trader's trade history.** These nine
keys must match `CONFLICT_KEYS` in `tables.ts` character for character, and the two are
changed together or not at all.

| Table                   | Conflict key                                 | Enforced by |
| ----------------------- | -------------------------------------------- | ----------- |
| `provider_accounts`     | `user_id, connection_id, external_id`        | `unique`    |
| `provider_credentials`  | `connection_id`                              | primary key |
| `provider_instruments`  | `user_id, account_id, provider_symbol`       | `unique`    |
| `provider_orders`       | `user_id, account_id, external_id`           | `unique`    |
| `provider_executions`   | `user_id, account_id, external_id`           | `unique`    |
| `provider_positions`    | `user_id, account_id, provider_symbol, side` | `unique`    |
| `provider_balances`     | `user_id, account_id, asset`                 | `unique`    |
| `provider_transactions` | `user_id, account_id, kind, external_id`     | `unique`    |
| `provider_sync_cursors` | `user_id, account_id, capability`            | `unique`    |

`provider_connections` and `provider_sync_jobs` have no conflict key and none in
`CONFLICT_KEYS`: both are inserted with an id we generate. A trader may legitimately
hold two API keys for one exchange, and two queued syncs for one account is not a bug
to deduplicate in the schema.

### The three that look redundant

**`kind` in the transactions key.** Providers draw their ledger ids from _per-endpoint_
sequences, so a deposit and a funding payment can genuinely both be id `12345`. Without
`kind`, one silently replaces the other, the ledger is short one movement, and the
balance stops reconciling with no clue as to why.

**`side` in the positions key.** A hedge-mode futures account holds a long _and_ a short
on the same market at once. Keyed on the symbol alone, the second overwrites the first
and the trader's screen shows one leg of a hedge as their whole exposure — not merely
incomplete but the opposite of the truth for the missing leg.

**`user_id` leading every key, even where `account_id` alone is unique.** The
service-role key inside the Edge Function bypasses RLS, so `user_id` in the key means a
row can only ever collide with a row belonging to the same trader. A bug that confused
two accounts then _inserts a duplicate_ rather than overwriting someone else's history.

## Enumerated types

Every label is spelled **exactly** as the corresponding union member in
`core/types.ts`, camelCase and all, so a mapper assigns the string straight through
and there is no translation table to drift. `'partiallyFilled'` is not
`'partially_filled'`; Postgres enum labels are case-sensitive and an unlisted label is
an error, not a coercion.

| Type                          | Labels                                                                                           | `core/types.ts`     |
| ----------------------------- | ------------------------------------------------------------------------------------------------ | ------------------- |
| `provider_connection_status`  | `pending` `connected` `syncing` `error` `disconnected`                                           | `ConnectionStatus`  |
| `provider_environment`        | `live` `demo` `sandbox`                                                                          | `Environment`       |
| `provider_account_segment`    | `spot` `margin` `futures` `options` `funding` `portfolio` `trading`                              | `AccountSegment`    |
| `provider_instrument_kind`    | `spot` `perp` `future` `option` `forex` `metal` `index` `cfd` `crypto`                           | `InstrumentKind`    |
| `provider_side`               | `buy` `sell`                                                                                     | `Side`              |
| `provider_position_side`      | `long` `short`                                                                                   | `PositionSide`      |
| `provider_order_type`         | `market` `limit` `stop` `stopLimit` `takeProfit` `takeProfitLimit` `trailingStop` `other`        | `OrderType`         |
| `provider_order_status`       | `pending` `open` `partiallyFilled` `filled` `cancelled` `rejected` `expired` `unknown`           | `OrderStatus`       |
| `provider_time_in_force`      | `GTC` `IOC` `FOK` `GTD` `GTX` `unknown`                                                          | `TimeInForce`       |
| `provider_liquidity`          | `maker` `taker` `unknown`                                                                        | `Liquidity`         |
| `provider_margin_mode`        | `cross` `isolated` `unknown`                                                                     | `MarginMode`        |
| `provider_transaction_kind`   | `deposit` `withdrawal` `funding` `fee` `interest` `realisedPnl` `rebate` `transfer` `adjustment` | `TransactionKind`   |
| `provider_transaction_status` | `pending` `completed` `failed` `cancelled` `unknown`                                             | `TransactionStatus` |
| `provider_sync_mode`          | `initial` `incremental` `reconcile`                                                              | `SyncMode`          |
| `provider_job_status`         | `queued` `running` `succeeded` `failed` `cancelled`                                              | `JobStatus`         |

**`provider_job_status` is frozen** the same way the conflict keys are — and by the same
file. It is exactly `JOB_STATUSES` in `repo/tables.ts`, in the same order, because
`sync-status` returns that union to the browser. A label here that is missing there is a
value the client cannot render; a label there that is missing here is a write Postgres
rejects outright with `invalid input value for enum`.

**`failed` is the dead-letter state. There is deliberately no `dead`.** A job that has
given up is `failed` with `attempts` at the cap, and `sync/jobs.ts` tells that apart from
a failure that will retry with `willRetry`, which is exactly `status === 'failed' &&
attempts < maxAttempts`. Storing a sixth status would give one fact two representations
that can disagree, and a UI querying `status = 'dead'` would return nothing and read as
"no dead-lettered jobs" rather than "wrong column value". `repo/tables.ts` names `dead`
as the one status people reach for and must not add; an earlier draft of `0008` had it
anyway and it was removed before first execution. Do not put it back.

Both queue functions in §16 select on `status`, `attempts` and `locked_until` together,
so adding a state means editing a predicate in two places, not just a string.

Three deliberate escape hatches: `order_type.other`, `order_status.unknown` and
`liquidity.unknown` / `margin_mode.unknown` / `time_in_force.unknown`. A provider
inventing a new order type must degrade to `other` and still record the fill — losing a
trade because an enum was a month out of date is worse than a coarse label. The `raw`
column keeps the original either way, so a value mapped to `other` can be re-derived
later without re-fetching.

**These are new types, not 0006's.** `broker_connection_status` and
`broker_platform` already exist and some labels coincide. Reusing them would have
coupled two independent lifecycles: the legacy path could not add a label without
considering eleven provider tables, and vice versa. `alter type ... add value` also
cannot run inside a transaction block on older Postgres, so a shared type turns a
one-line change into a migration that has to be split.

## Tables

Columns marked **key** form the conflict key. `id`, `created_at` and `updated_at` are
on all eleven tables and are not repeated below: `id uuid primary key default
gen_random_uuid()` (except `provider_credentials`, whose primary key _is_
`connection_id`), and both timestamps `timestamptz not null default now()`.

`user_id uuid not null references auth.users (id) on delete cascade` is on all eleven
tables too, and is part of nine of the keys. Deleting a Supabase user erases every
provider row they own with no application code involved.

### provider_connections

One credential grant: one API key, or one OAuth authorisation. The row a trader creates.

| Column             | Type                         | Notes                                                                                                                                                                                                                               |
| ------------------ | ---------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `provider_id`      | `text not null`              | Descriptor id from `core/registry.ts` — `binance`, `bybit`, `metaapi`. **Text, not an enum**: a seventh provider should be a code deploy, and needing a migration to add one is exactly the coupling the descriptor design removes. |
| `label`            | `text not null default ''`   | What the trader calls it.                                                                                                                                                                                                           |
| `status`           | `provider_connection_status` | default `pending`.                                                                                                                                                                                                                  |
| `environment`      | `provider_environment`       | default `live`.                                                                                                                                                                                                                     |
| `external_id`      | `text`                       | The provider's own id for the grant. OAuth mostly; null for API keys.                                                                                                                                                               |
| `last_verified_at` | `timestamptz`                | Last successful `verify()`. Null on one that never has.                                                                                                                                                                             |
| `last_error`       | `text not null default ''`   | Empty string, never null, so the UI cannot distinguish "no error" from "error not recorded" — the choice 0006 made.                                                                                                                 |

No conflict key: a trader may legitimately hold two keys for one exchange, and the id is
ours.

### provider_credentials

The sealed secret. **The only table in 0008 with RLS enabled and no policy at all.**

| Column          | Type                                       | Notes                                                                                                                                                                                                                             |
| --------------- | ------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `connection_id` | `uuid primary key`                         | **key.** References `provider_connections(id) on delete cascade` — revoking the connection destroys the secret in the same statement. One secret per connection, enforced by the primary key rather than a separate unique index. |
| `ciphertext`    | `text not null`                            | Base64 of ciphertext‖tag, exactly as `crypto.subtle.encrypt` returns it.                                                                                                                                                          |
| `iv`            | `text not null`                            | Base64 of the twelve random bytes used for this seal and only this seal.                                                                                                                                                          |
| `key_version`   | `text not null check (~ '^[0-9a-f]{12}$')` | `fingerprint()`'s output: low 48 bits of a domain-separated SHA-256, lower-case hex.                                                                                                                                              |
| `expires_at`    | `timestamptz`                              | OAuth access-token expiry. Null for API keys.                                                                                                                                                                                     |

`key_version` has **no default**, deliberately, and the check is why. `''` is not a
version. A row inserted without one falls into `crypto.ts`'s unknown-version path, which
tries every key in the keyring — a timing-oracle defence, not a correctness path. It
decrypts fine today and fails the moment the current key rotates out. Worse, rotation is
"finished" when `select count(*) ... where key_version = $outgoing` reaches zero, and
`''` matches neither the outgoing nor the incoming version, so rotation would report
itself complete while that row was still sealed under a key about to be deleted. Index
`provider_credentials_key_version_idx` exists to make that count cheap.

The three columns are the `SealedCredential` envelope from `core/crypto.ts`, flattened.
The plaintext shape — key, secret, passphrase, subaccount — is inside the ciphertext and
is deliberately not modelled here: no column means no accidental `select *` leak, and
adding a provider that needs a fourth secret field is not a migration.

### provider_accounts

A tradable account inside a connection, **plus its latest snapshot as columns**.

| Column                                                              | Type                          | Notes                                                                                              |
| ------------------------------------------------------------------- | ----------------------------- | -------------------------------------------------------------------------------------------------- |
| `connection_id`                                                     | `uuid not null`               | **key.** → `provider_connections(id)`, cascade.                                                    |
| `external_id`                                                       | `text not null`               | **key.** The provider's account id: a Binance sub-account, an MT5 login.                           |
| `label`, `provider_name`                                            | `text not null default ''`    | Trader's name for it, provider's name for it.                                                      |
| `segment`                                                           | `provider_account_segment`    | default `trading`.                                                                                 |
| `currency`                                                          | `text`                        | Denomination of `balance` / `equity`.                                                              |
| `settle_asset`                                                      | `text`                        | Settlement asset where it differs from `currency`.                                                 |
| `environment`                                                       | `provider_environment`        | default `live`.                                                                                    |
| `login`, `server`                                                   | `text`                        | MT4/MT5 only; null for exchanges.                                                                  |
| `capabilities`                                                      | `text[]`                      | Which `Capability` values this account actually supports.                                          |
| `balance`, `equity`, `margin_used`, `margin_free`, `unrealised_pnl` | `numeric(38,18)`              | The snapshot.                                                                                      |
| `leverage`                                                          | `numeric(18,4)`               | Account leverage, e.g. `500.0000`.                                                                 |
| `observed_at`                                                       | `timestamptz`                 | When the provider reported that snapshot.                                                          |
| `last_synced_at`                                                    | `timestamptz`                 | When a sync last completed for this account.                                                       |
| `last_error`                                                        | `text not null default ''`    |                                                                                                    |
| `raw`, `snapshot_raw`                                               | `jsonb not null default '{}'` | Provider payloads, kept apart so refreshing a snapshot does not overwrite the account description. |

**Why the snapshot is columns and not a `provider_account_snapshots` table.** Every
screen that shows an account shows its equity, so a separate table makes the commonest
read a join, and the value that matters is only ever the newest one. A history table
would also grow once per poll per account forever, for data nobody queries by time. When
equity-over-time is genuinely wanted it belongs in its own append-only table with its own
retention policy — a different feature, not this one deferred.

### provider_instruments

The markets one account can trade. Written by the reference-data sync, read by the
mappers to turn a provider symbol into a normalised one.

| Column                                  | Type                            | Notes                                                                                    |
| --------------------------------------- | ------------------------------- | ---------------------------------------------------------------------------------------- |
| `account_id`                            | `uuid not null`                 | **key.** → `provider_accounts(id)`, cascade.                                             |
| `provider_symbol`                       | `text not null`                 | **key.** The provider's spelling: `BTCUSDT`, `BTC-USD`, `XBTUSD`, `EURUSD.pro`.          |
| `symbol`                                | `text not null default ''`      | Ours: `SymbolRef.normalised`.                                                            |
| `base`, `quote`                         | `text not null default ''`      |                                                                                          |
| `kind`                                  | `provider_instrument_kind`      | default `spot`.                                                                          |
| `settle`                                | `text`                          | Settlement asset for a derivative.                                                       |
| `expiry`                                | `timestamptz`                   | Dated futures and options; null for spot and perps.                                      |
| `contract_size`, `min_quantity`         | `numeric(38,18)`                |                                                                                          |
| `price_precision`, `quantity_precision` | `integer`                       | Decimal places, as the provider states them.                                             |
| `active`                                | `boolean not null default true` | Delisted markets stay, flagged false — a trade in a delisted market still has to render. |
| `raw`                                   | `jsonb not null default '{}'`   |                                                                                          |

Keyed on `provider_symbol`, not `symbol`: the provider's spelling is the only one
guaranteed unique per account. Two provider symbols can normalise to the same
`symbol` (a quarterly and a perp both reaching `BTC/USDT`), and keying on ours would
collapse them into one row.

### provider_orders

Intent. What the trader asked for, filled or not.

| Column                                 | Type                                 | Notes                                                                                                                                             |
| -------------------------------------- | ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| `account_id`                           | `uuid not null`                      | **key.**                                                                                                                                          |
| `external_id`                          | `text not null`                      | **key.** The provider's order id.                                                                                                                 |
| `client_order_id`                      | `text`                               | The trader's own id where one was sent. Not the key — it is optional, provider-scoped and frequently reused.                                      |
| `provider_symbol`, `symbol`            | `text not null default ''`           |                                                                                                                                                   |
| `instrument_kind`                      | `provider_instrument_kind`           | default `spot`.                                                                                                                                   |
| `side`                                 | `provider_side not null`             |                                                                                                                                                   |
| `"type"`                               | `provider_order_type`                | default `other`. **Double-quoted in the DDL** — `type` is a reserved word — so the column name stays exactly `type` for the mappers and the port. |
| `status`                               | `provider_order_status`              | default `unknown`.                                                                                                                                |
| `quantity`, `filled_quantity`          | `numeric(38,18) not null default 0`  |                                                                                                                                                   |
| `price`, `average_price`, `stop_price` | `numeric(38,18)`                     | Nullable: a market order has no limit price, and `0` would read as free.                                                                          |
| `time_in_force`                        | `provider_time_in_force`             | default `unknown`.                                                                                                                                |
| `reduce_only`, `post_only`             | `boolean`                            | Nullable three-state: null means the provider did not say, which is not the same as false.                                                        |
| `position_side`                        | `provider_position_side`             | Hedge-mode accounts only.                                                                                                                         |
| `placed_at`                            | `timestamptz not null default now()` |                                                                                                                                                   |
| `provider_updated_at`                  | `timestamptz`                        | See the timestamps note below.                                                                                                                    |
| `raw`                                  | `jsonb not null default '{}'`        |                                                                                                                                                   |

### provider_executions

Fills. The table a trader would notice being wrong, and the reason the conflict keys are
frozen.

| Column                      | Type                                 | Notes                                                                                                                                                   |
| --------------------------- | ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `account_id`                | `uuid not null`                      | **key.**                                                                                                                                                |
| `external_id`               | `text not null`                      | **key.** The provider's trade/fill id — _not_ the order id. One order produces many fills.                                                              |
| `order_external_id`         | `text`                               | The parent order's provider id, as text, not a foreign key: fills routinely arrive before the order row, and a real FK would reject them.               |
| `position_external_id`      | `text`                               | Where the provider reports one (MT5 tickets, OKX position ids).                                                                                         |
| `provider_symbol`, `symbol` | `text not null default ''`           |                                                                                                                                                         |
| `instrument_kind`           | `provider_instrument_kind`           | default `spot`.                                                                                                                                         |
| `side`                      | `provider_side not null`             |                                                                                                                                                         |
| `quantity`, `price`         | `numeric(38,18) not null default 0`  |                                                                                                                                                         |
| `quote_quantity`            | `numeric(38,18)`                     | Where the provider gives the quote-side amount rather than making us multiply.                                                                          |
| `fee`                       | `numeric(38,18) not null default 0`  |                                                                                                                                                         |
| `fee_currency`              | `text not null default ''`           | Separate column because the fee is often charged in a third asset (BNB, a rebate token) and folding it into the quote currency silently misstates cost. |
| `liquidity`                 | `provider_liquidity`                 | default `unknown`.                                                                                                                                      |
| `realised_pnl`              | `numeric(38,18)`                     | Nullable — only closing fills have one, and `0` is a real value for a scratch.                                                                          |
| `executed_at`               | `timestamptz not null default now()` |                                                                                                                                                         |
| `raw`                       | `jsonb not null default '{}'`        |                                                                                                                                                         |

### provider_positions

Current exposure. Present tense: this table is the state of the account now, not a
history of what it has been.

| Column                                           | Type                                | Notes                                                                                                          |
| ------------------------------------------------ | ----------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| `account_id`                                     | `uuid not null`                     | **key.**                                                                                                       |
| `provider_symbol`                                | `text not null`                     | **key.**                                                                                                       |
| `side`                                           | `provider_position_side not null`   | **key.** `long` \| `short`.                                                                                    |
| `external_id`                                    | `text`                              | Nullable, and _not_ in the key — most exchanges do not give a position an id, and the ones that do recycle it. |
| `symbol`                                         | `text not null default ''`          |                                                                                                                |
| `instrument_kind`                                | `provider_instrument_kind`          | default `perp` here, not `spot`: spot has no positions.                                                        |
| `quantity`                                       | `numeric(38,18) not null default 0` | Always positive; direction lives in `side`.                                                                    |
| `entry_price`, `mark_price`, `liquidation_price` | `numeric(38,18)`                    |                                                                                                                |
| `unrealised_pnl`, `realised_pnl`, `margin`       | `numeric(38,18)`                    |                                                                                                                |
| `leverage`                                       | `numeric(18,4)`                     |                                                                                                                |
| `margin_mode`                                    | `provider_margin_mode`              | default `unknown`.                                                                                             |
| `opened_at`, `provider_updated_at`               | `timestamptz`                       |                                                                                                                |
| `raw`                                            | `jsonb not null default '{}'`       |                                                                                                                |

A closed position is **deleted**, not flagged — that is what "present tense" means, and
it is why `sync/reconcile.ts` has to diff a full snapshot against the table rather than
upsert blindly.

### provider_balances

One asset's balance in one account.

| Column                    | Type                                | Notes                                                                                                                                                                                                        |
| ------------------------- | ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `account_id`              | `uuid not null`                     | **key.**                                                                                                                                                                                                     |
| `asset`                   | `text not null`                     | **key.** `USDT`, `BTC`, `EUR`.                                                                                                                                                                               |
| `free`, `locked`, `total` | `numeric(38,18) not null default 0` | `total` is stored, not computed: providers report a total that does not always equal free + locked (staked, in transfer, negative-equity edge cases), and silently correcting them hides a real discrepancy. |
| `raw`                     | `jsonb not null default '{}'`       |                                                                                                                                                                                                              |

### provider_transactions

Everything that moved money and was not a fill. The `Transaction` union from
`core/types.ts`, flattened into one table.

| Column                       | Type                                 | Notes                                                                              |
| ---------------------------- | ------------------------------------ | ---------------------------------------------------------------------------------- |
| `account_id`                 | `uuid not null`                      | **key.**                                                                           |
| `kind`                       | `provider_transaction_kind not null` | **key.** No default — the discriminant of the union is never a guess.              |
| `external_id`                | `text not null`                      | **key.**                                                                           |
| `amount`                     | `numeric(38,18) not null default 0`  | Signed. Negative is money out.                                                     |
| `asset`                      | `text not null default ''`           |                                                                                    |
| `occurred_at`                | `timestamptz not null default now()` |                                                                                    |
| `status`                     | `provider_transaction_status`        | default `unknown`.                                                                 |
| `description`                | `text not null default ''`           |                                                                                    |
| `network`, `tx_id`           | `text`                               | Deposits and withdrawals: chain and on-chain hash.                                 |
| `fee`, `fee_currency`        | `numeric(38,18)`, `text`             | Nullable — most ledger entries have no fee of their own.                           |
| `provider_symbol`, `symbol`  | `text`                               | Funding, interest and realised-PnL entries belong to a market; a deposit does not. |
| `funding_rate`               | `numeric(38,18)`                     | `funding` only.                                                                    |
| `position_external_id`       | `text`                               | `realisedPnl` and `funding`.                                                       |
| `from_account`, `to_account` | `text`                               | `transfer` only.                                                                   |
| `raw`                        | `jsonb not null default '{}'`        |                                                                                    |

**One table, not nine.** The variant-specific columns are nullable and only meaningful
for their own `kind`. The alternative — a table per variant — makes the query every
screen actually wants ("this account's ledger, newest first") a nine-way union, and adds
a table every time a provider invents a movement type. The cost is that the database
cannot enforce "`funding_rate` is set iff `kind = 'funding'`"; `core/types.ts` and the
mappers do, and a wrong null here degrades a display rather than corrupting a balance.

### Disconnected connections

`status = 'disconnected'` is final and is enforced by triggers (migration 0031), not only by
the functions. Reaching it deletes the credential, revokes devices, expires codes and cancels
open jobs in the same transaction, and sets `disconnected_at`. After that, inserts and updates
under the connection are refused with SQLSTATE `ZD001`; a row whose `user_id` is not the
connection's owner is refused with `42501`. Deleting the connection still cascades.
`disconnect_provider_connection()` and `purge_provider_connection()` are executable by
`service_role` only.

### provider_sync_jobs

The queue. Claimed by lease, never by `select` then `update`. `cancelled` is final.

| Column                      | Type                           | Notes                                                                                                                                                                                                                                                                                                                                                          |
| --------------------------- | ------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `connection_id`             | `uuid not null`                | → `provider_connections(id)`, cascade.                                                                                                                                                                                                                                                                                                                         |
| `account_id`                | `uuid`                         | **Nullable**: a discovery job runs before any account exists.                                                                                                                                                                                                                                                                                                  |
| `mode`                      | `provider_sync_mode`           | default `incremental`.                                                                                                                                                                                                                                                                                                                                         |
| `scope`                     | `text[] not null default '{}'` | Which capabilities this job covers. Empty means all of them.                                                                                                                                                                                                                                                                                                   |
| `status`                    | `provider_job_status`          | default `queued`. **`failed` is the dead-letter state — there is deliberately no `'dead'` value.** A job that has given up is `failed` with `attempts` at the cap; `willRetry` in `sync/jobs.ts` is what distinguishes it from one that will try again. Do not add a sixth status on the reasonable-looking assumption that a dead-letter queue needs its own. |
| `attempts`                  | `integer not null default 0`   | Incremented **by the claim itself**, so a worker that dies mid-run has still spent an attempt and cannot loop forever.                                                                                                                                                                                                                                         |
| `locked_until`              | `timestamptz`                  | Lease expiry. Null when not held.                                                                                                                                                                                                                                                                                                                              |
| `started_at`, `finished_at` | `timestamptz`                  |                                                                                                                                                                                                                                                                                                                                                                |
| `last_error`                | `text not null default ''`     |                                                                                                                                                                                                                                                                                                                                                                |
| `window_from`, `window_to`  | `timestamptz`                  | The range this job is to fetch.                                                                                                                                                                                                                                                                                                                                |
| `payload`                   | `jsonb not null default '{}'`  |                                                                                                                                                                                                                                                                                                                                                                |

No conflict key, and none in `CONFLICT_KEYS`: two queued syncs for one account is not a
bug for the schema to deduplicate.

### provider_sync_cursors

Where the last durable write reached, per account per capability.

| Column       | Type                       | Notes                                                                                                                                                                                                                                                             |
| ------------ | -------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `account_id` | `uuid not null`            | **key.**                                                                                                                                                                                                                                                          |
| `capability` | `text not null`            | **key.** A `Capability` value. Text, not an enum, for the same reason `provider_id` is: `core/capabilities.ts` is code.                                                                                                                                           |
| `"cursor"`   | `text not null default ''` | **Double-quoted in the DDL** — reserved word — so the column is exactly `cursor`, matching the port and the in-memory double. Opaque text: a page token for one provider, an epoch-ms string for another. Nothing but the adapter that wrote it may interpret it. |

`''` rather than null for "no cursor", so `ScopedRepo.cursor()` never has to distinguish
an absent row from a present empty one. `db.ts` maps `''` back to `undefined` at the port
boundary.

## Conventions

### Money and quantities are `numeric(38,18)`

Not `numeric(18,2)`, which is what `0006` used for the legacy broker tables, and not
`double precision`.

`0006`'s two decimal places are correct for a forex account denominated in euros and
wrong for everything this migration exists to support: **0.00034 BTC rounds to 0.00**, a
funding payment of 0.0000041 USDT rounds to zero, and a gas fee vanishes. Postgres
rounds on insert without complaint, so the loss is silent and unrecoverable from the
stored value. 18 decimal places is a wei-scale figure chosen so no asset in scope
truncates; 38 total digits leaves 20 integer digits, which covers a SHIB balance.

`double precision` was rejected because `0.1 + 0.2 != 0.3` in a column a trader
reconciles against their exchange statement. `numeric` is exact, and the arithmetic here
is summing a few thousand rows, not a hot loop.

`leverage` is the exception at `numeric(18,4)`: it is a ratio, not money, and four places
is more than any provider quotes.

**Over the wire, `numeric` arrives in JavaScript as a string.** PostgREST does not
downcast it to a float, precisely so 18 places survive. Anything consuming these columns
must parse deliberately; `Number(row.quantity)` is lossy at the top of the range and
`row.quantity + 1` is string concatenation.

### Three kinds of timestamp

| Column                | Owner            | Meaning                                          |
| --------------------- | ---------------- | ------------------------------------------------ |
| `created_at`          | database default | When _we_ first wrote the row.                   |
| `updated_at`          | trigger          | When _we_ last wrote the row.                    |
| `provider_updated_at` | mapper           | When the _provider_ says the thing last changed. |

`updated_at` is maintained by a **`before update`** trigger calling
`public.touch_updated_at()` — the function `0001` created, reused rather than duplicated —
on all eleven tables. `before`, not `after`: the function works by assigning to `new`, and
an `after` trigger's assignment is discarded, so the column would silently never move.
That is also why a provider's own modification time cannot share the column: the trigger
would overwrite it on the next sync, and the two answer different questions. A stale
`provider_updated_at` with a fresh `updated_at` is the signature of a sync that ran and
found nothing new, which is a thing worth being able to see.

Everything is `timestamptz`. No `timestamp`, anywhere: providers report in UTC, traders
read in local time, and a naive timestamp makes that conversion the reader's problem.

### `raw` on every synced table

`jsonb not null default '{}'`. The provider's original payload for the row, kept so that
a mapping bug is repairable without re-fetching — which matters because the window is
gone: Binance's futures income endpoint serves three months and no more.

Not null with a default so `raw->>'x'` never has to be null-guarded, and `'{}'` reads as
"nothing kept" rather than "unknown".

## Row Level Security

RLS is enabled on **all eleven tables**. This is a hard requirement, not a default: the
`anon` key is in the browser, so a table without RLS is a public table.

| Tables                        | Policy                                                             |
| ----------------------------- | ------------------------------------------------------------------ |
| the ten non-credential tables | `"read own rows" for select using ((select auth.uid()) = user_id)` |
| `provider_credentials`        | **RLS enabled, no policy at all**                                  |

There is **no write policy anywhere in 0008.** Ten identical select policies and one
table with none.

### Why the `(select ...)` wrapper

`(select auth.uid()) = user_id`, never `auth.uid() = user_id`. The subquery makes the
call an InitPlan that Postgres evaluates once per statement and hoists out of the per-row
loop; written bare it is re-evaluated per row. On a trader with 80,000 executions that is
the difference between a scan and a scan plus 80,000 function calls. It is the idiom
`0006` uses and it is matched here exactly — a policy is not the place to be original.

### Why every table is read-only to the browser

**No policy in 0008 permits a write.** All ten are `for select`. Every provider table is
written only by the Edge Function under the service-role key, which bypasses RLS
entirely.

`provider_connections` was `for all` in an earlier draft, on the reasoning that a trader
creates and deletes their own connections. The predicate held, so it was never a
cross-tenant hole, but it let a client `insert` a row with `status = 'connected'` that had
never been through the connect flow — invented state and queue noise, from a key that
ships in the browser bundle. Connect, verify and disconnect are all function-mediated, and
`src/` contains no reference to any `provider_*` table, so narrowing it cost no feature.

The same argument applies everywhere else and is why it was the right default to begin
with: `insert` on `provider_executions` would let a trader invent fills and inflate their
own statistics, and `update` on `provider_sync_cursors` would let them rewind a cursor and
force an unbounded re-sync.

### Why provider_credentials has no policy

RLS enabled with zero policies means **deny all** for `anon` and `authenticated`. There
is no expression that could be written here safely, because the row is a sealed API key
and the trader's browser has no business reading even the ciphertext: the `iv` and
`key_version` are an oracle for offline work, and the ciphertext is the whole secret if
the key is ever exposed. Only the service-role key, which lives in the Edge Function's
environment and never reaches a client, can read it.

**Adding a policy to this table is a security bug, not a fix.** The comment in the
migration says so at the point where a future reader would be tempted. `§17` backs it up
with `revoke all on public.provider_credentials from anon, authenticated` — belt and
braces, so a mistaken `alter table ... disable row level security` still does not open it.

## Indexes

The nine unique constraints already create their own indexes, and a query filtering on a
key prefix (`user_id`, or `user_id, account_id`) uses them. The 21 indexes in `§13` are
the ones that are _not_ implied:

**Every foreign key.** `provider_accounts(connection_id)`, and `(account_id)` on
instruments, orders, executions, positions, balances, transactions, cursors, plus
`(connection_id)` and `(account_id)` on jobs. Postgres does **not** index a referencing
column automatically, and `on delete cascade` has to find the children — without these,
deleting one connection sequentially scans every provider table.

**The read paths, newest first.** `(user_id, account_id, placed_at desc)` on orders,
`(user_id, account_id, executed_at desc)` on executions, `(user_id, account_id,
occurred_at desc)` on transactions, and account-less variants `(user_id, executed_at
desc)` / `(user_id, occurred_at desc)` for the all-accounts views. `desc` is in the index
because the ordering every screen wants is newest first, and a descending scan of an
ascending index cannot be combined with a `limit` as cheaply.

**Open orders, partial.**

```sql
create index if not exists provider_orders_open_idx
  on public.provider_orders (user_id, account_id)
  where status in ('pending', 'open', 'partiallyFilled');
```

Open orders are a tiny fraction of a busy account's order history and are polled far more
often than anything else. A partial index over the three live statuses stays small enough
to remain cached. **It names three enum labels**, which is one of the reasons
`provider_job_status`' and `provider_order_status`' vocabularies are frozen: adding a live
status means editing this index too, or it silently stops matching rows it should.

**The claim path.** `provider_sync_jobs (status, locked_until, created_at)` — exactly the
columns `provider_claim_sync_jobs` filters and orders on, in that order.

**Rotation.** `provider_credentials (key_version)`, so "how many rows are still on the
outgoing key" is an index-only count rather than a scan of every credential.

## The queue's two functions

Both are in the migration because **PostgREST cannot express either one**.

```sql
public.provider_claim_sync_jobs(p_max integer, p_now timestamptz,
                                p_lease_ms integer, p_max_attempts integer default null)
  returns setof public.provider_sync_jobs

public.provider_count_runnable_sync_jobs(p_now timestamptz,
                                         p_max_attempts integer default null)
  returns bigint
```

`claimJobs` needs `for update skip locked` so two concurrent workers cannot take the same
job, and `attempts = attempts + 1` computed from the stored value rather than one the
client read a moment ago. Neither has a REST representation. Done as select-then-update
over HTTP it is a race with a window of one round trip, and the symptom is a trader's
history imported twice.

The claim is one statement: a `for update skip locked` CTE selecting ids, feeding an
`update ... from` that sets `status = 'running'`, `locked_until = p_now + p_lease_ms`,
`attempts + 1` and `started_at`, returning the claimed rows.

**Runnable means one of three things:** `queued` or `failed` with no live lease, or
`running` with an **expired** lease — the last is how a worker killed mid-job is
recovered, and why the lease exists at all. `succeeded` and `cancelled` are terminal.
`failed` is _not_ — it is the retry state and, once `attempts` reaches the cap, the
dead-letter state as well.
`p_max_attempts`, when given, excludes jobs that have already burned their retries.

Both are **invoker-rights, not `security definer`**. A `security definer` claim function
would run as its owner and let any authenticated caller lease another trader's jobs — the
function deliberately reads no `auth.uid()`, because the worker legitimately crosses
tenants, so nothing inside it would object. Invoker rights plus `revoke execute ... from
public` and `grant execute ... to service_role` means the queue belongs to the Edge
Function and to nobody else. The revoke is necessary because a new function grants
EXECUTE to `PUBLIC` by default.

That revoke was not sufficient on Supabase, and migration `0017` closes the rest. The
platform's default privileges grant EXECUTE on every new function in `public` to `anon`,
`authenticated` and `service_role` **by name**, and `revoke ... from public` does not
touch a named grant — so until `0017` both queue functions were callable with the
publishable key. RLS still held (a SELECT-only policy on `provider_sync_jobs` means the
claim's UPDATE matches nothing), but that was a table property doing a function
privilege's job. `0017` revokes from `anon` and `authenticated` explicitly, and
`tests/sql/function_privileges.sql` asserts it.

The predicate is duplicated between the two functions rather than factored into a shared
`is_runnable(job)` helper. That is deliberate: a function call in the `where` clause is
opaque to the planner and would cost the `(status, locked_until, created_at)` index. The
comment in `§16` says so, so the duplication is not tidied away by someone who reads it
as an oversight.

## The boundary in `repo/db.ts`

`port.ts` is the interface, `tests/support/repo.ts` is the in-memory double every other
test runs against, and `repo/db.ts` is the one implementation that talks to Postgres. It
is also one of only three files under `integrations/` permitted to import
`@supabase/supabase-js` or name `Deno` — `tests/architecture/testability.test.ts` enforces
that list, because `bun` can resolve neither, so an `npm:` import in a mapper makes the
mapper and everything importing it untestable.

Five places where the database's shape and the port's shape do not agree, and what the
adapter does about it:

**`inserted` / `updated`.** PostgREST cannot say which upserted rows were new — there is
no `xmax` in the response and no `RETURNING` distinction. `db.ts` therefore reads the
existing conflict tuples for the batch first and classifies against that set. It is not
transactional with the write and does not pretend to be: these two numbers are a progress
report, not an invariant. The lookup is chunked at 200 keys because an `in`-list goes in
the URI and gateways cap its length.

**In-batch duplicates.** A provider page routinely echoes the boundary record of the
previous page, and Postgres answers a repeated conflict target inside one `on conflict do
update` with error **21000**, _"ON CONFLICT DO UPDATE command cannot affect row a second
time"_ — which would fail an entire 500-row chunk over one duplicate. `db.ts` deduplicates
by conflict key before writing, last occurrence winning, matching the double's behaviour.
Writes are then chunked at `WRITE_CHUNK` (500) from `tables.ts`.

**Tenancy is applied last.** `{ ...where, ...tenancy }` — a caller cannot pass
`user_id` and read another trader's rows, because the scope overwrites it. This is a
deliberate divergence from the double, which merges the other way.

**`locked_until` is `timestamptz` here and epoch milliseconds in the port.** The in-memory
double stores a number, `claimJobs({ now, leaseMs })` takes numbers, and Postgres wants a
timestamp. `db.ts` converts on the three columns where it can happen — `locked_until`,
`started_at`, `finished_at` — and **throws** if the number is below `1e12`, because a
seconds-valued clock silently dates a lease to 1970 and every job becomes claimable at
once.

**`null` is not `undefined`.** PostgREST needs `.is()` for null and `.eq()` for a value,
so a `where` entry of `null` becomes `.is(col, null)` and an entry of `undefined` throws
rather than matching everything. `update` and `delete` additionally refuse an empty
effective filter: a typo in a where key must not become "every row".

Errors are surfaced with the operation and table name and **never the values** — a
credential row's `ciphertext` and `iv` would otherwise land in the function logs.

## What has and has not been verified

**The SQL has never been executed.** There is no Docker in this environment, so there was
no `supabase start`, no `supabase db lint`, no `supabase db push`. Treat the first run as
the first test and run it against a branch database.

`repo/db.ts`, by contrast, **is** type-checked: `bun run check:edge` runs
`tsc -p tsconfig.edge.json` over the whole function directory and needs no Deno. It
reports no errors in this file.

What was checked in the SQL, statically, by reading it and by script:

- **Dependency order** — every `references public.X` target is created earlier in the
  file; all 15 enums are created before the first column that uses one; every table
  precedes its own indexes, `enable row level security`, policies and triggers.
  `public.touch_updated_at()` is `0001`'s and legitimately pre-exists; `0006` already
  calls it schema-qualified, so that reference is proven against the live database.
- **Enum agreement** — every enum-typed column's `default`, and every label named in a
  partial index predicate, resolves to a label that exists in that type, spelled
  identically. `provider_job_status` was checked against `JOB_STATUSES` in
  `repo/tables.ts` rather than only against itself, which is how the `'dead'` / `'cancelled'`
  mismatch was found.
- **Policy completeness** — 10 policies, all `for select` with a `using` clause. No
  `insert`, `update`, `delete` or `for all` policy exists, so no policy can write a row
  with a `user_id` other than `(select auth.uid())`. `provider_credentials` has none, by
  design.
- **Idempotency** — 11 `create table if not exists`, 21 `create index if not exists`, 2
  `create or replace function`, 11 `drop trigger if exists` before 11 `create trigger`,
  12 `drop policy if exists` before 10 `create policy` (two extra sweeps deliberately
  remove policies an earlier draft could have left on `provider_credentials` and
  `provider_connections`). All 15 enums use the `do $$ begin create type ...; exception
when duplicate_object then null; end $$;` form — `create type ... if not exists` is not
  valid Postgres. `alter table ... enable row level security` is a no-op when already on.
- **Balanced syntax** — parentheses net to zero across the file with comments stripped;
  36 `$$` tokens, even, accounted for as 16 `do` blocks and 2 function bodies; no trailing
  comma before a closing paren; no bare `create table` or `create index`.

Also checked against the frozen contract: the eleven table names against `TABLES`, and
the nine unique constraints against `CONFLICT_KEYS` character for character.

## Changing this schema

1. **A conflict key is not a schema decision alone.** It is duplicated in
   `repo/tables.ts` and the sync engine is written against it. Change both in one commit
   or duplicate a trader's history.
2. **Adding an enum label** means a new migration with `alter type ... add value` — which
   cannot run inside a transaction block on older Postgres — and a check of whether any
   partial index names the labels (`provider_orders_open_idx` does).
3. **A new table needs RLS in the same migration.** Not the next one. An unprotected table
   is readable with the key that ships in the browser bundle.
4. **Never add a policy to `provider_credentials`.**
5. Keep the DDL re-runnable: `if not exists`, `drop policy if exists` before `create
policy`, `create or replace` for functions, the `duplicate_object` handler for types.
   Somebody will paste it twice.
