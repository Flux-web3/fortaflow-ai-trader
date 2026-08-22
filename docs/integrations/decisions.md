# Integration layer — decision record

Cross-cutting decisions that no single component owns. Component-level rationale lives with
the component: `architecture.md`, `security.md`, `sync.md`, `metatrader.md`, `exchanges.md`.

## 1. The new `provider_*` schema coexists with the legacy `broker_*` schema

**Status:** decided and implemented.

FortaFlow already had a broker integration before this work. Migration `0006_broker_connections.sql`
created `broker_connections`, `broker_credentials` and `broker_trades` plus a `broker_platform`
enum (`mt4`, `mt5`, `ctrader`), and that schema is live — it is read by
`src/lib/services/brokerService.ts`, `src/lib/services/integrationService.ts`,
`src/lib/supabase/rows.ts` and the `supabase/functions/broker/` Edge Function
(which holds working MetaApi and cTrader Open API clients).

Migration `0008_integrations.sql` adds a parallel `provider_*` schema. It does **not** drop,
alter or truncate anything from 0006. Verified: 0008 contains no `drop table`, `drop column`,
`drop type`, `truncate`, or `alter table public.broker*`.

**Why a new schema rather than extending 0006.** In 0006 a _connection is an account_. That
holds for MetaTrader, where one login is one trading account, and fails for every exchange:
one Binance key reads spot, USD-M futures and COIN-M futures; one Kraken key reads spot and
futures; one Coinbase key reads every portfolio. Flattening those into one row per account
means storing the same encrypted secret once per account and having no single object to
revoke. The new model therefore splits `provider_connections` (one credential grant) from
`provider_accounts` (one tradable account), which is the split that makes a provider registry
possible at all.

The second reason is normalization. `broker_trades` is one flat table. The requirement is a
normalized Order / Execution / Position / Balance / Transaction model, because reconciliation
cannot detect a missing _fill_ if fills are not stored as their own rows. Reshaping
`broker_trades` into that model in place would have been a rewrite of 0006 with live data in
it — the riskier of the two paths, and the one that risks destroying existing data.

**Consequences, stated plainly.** There are temporarily two integration paths in the tree.
This is deliberate but it is debt, and it must not be left indefinitely:

- Existing MetaTrader connections keep working, unchanged, on `broker_*`. Nothing a trader
  has already connected breaks.
- No backfill from `broker_trades` into `provider_executions` exists yet. Until one does, a
  trader who reconnects through the new path re-syncs history from the provider rather than
  inheriting what FortaFlow already stored.
- `supabase/functions/broker/` is **not** deleted. Its MetaApi and cTrader code is proven
  against the real APIs and is the reference the new MetaTrader adapter is written from.
  Deleting it before the new path carries production traffic would trade working code for
  unproven code.
- cTrader exists in 0006's enum but is not in the new provider registry yet. It is a
  registry entry plus a directory when someone wants it — that is the point of the registry.

**Retirement path**, in order, none of it in scope here: backfill `broker_trades` →
`provider_executions`; cut `integrationService.ts` over to the new tables; migrate stored
credentials into `provider_credentials`; then retire `supabase/functions/broker/` and the
0006 tables in a later migration once no code reads them.

## 2. Read-only by default, enforced rather than intended

**Status:** decided, implemented, and verified by grep and by an architecture test.

The integration layer reads data. It never places, cancels or amends an order, and never
moves funds. This is a build-time property, not a convention:

- No order, transfer or withdrawal endpoint is called anywhere under
  `supabase/functions/integrations/providers/`. Verified directly.
- `tests/architecture/testability.test.ts` fails the build if a mutating verb appears on the
  same line as an order, trade, transfer or withdrawal path.
- `provider_credentials` is referenced nowhere in `src/` — the browser cannot reach the
  ciphertext table at all, and no code path reads a credential back out for display.

**Read-only is not the same rule as "no POST", and conflating them would force us to fabricate
endpoints.** Most providers expose reads as `GET`, and for those, a `POST` would be a red flag.
Kraken is the exception: its private endpoints are **POST-only by design**, including purely
informational ones like `Balance`, `TradesHistory`, `OpenOrders`, `ClosedOrders` and `Ledgers`.
POST there is Kraken's transport requirement for an authenticated read, not a state change,
and inventing `GET` equivalents that do not exist is precisely the fabrication this project
forbids. So the rule enforced is *which endpoint*, not *which verb*: `AddOrder`, `CancelOrder`,
`Withdraw` and `WalletTransfer` are absent, and no key is ever asked for trade or withdrawal
permission.

Note one thing a grep for "withdrawal" does surface, because it looks alarming and is not: the
MetaTrader deal mapper classifies a historical balance deal as `kind: "withdrawal"`. That is
_labelling a withdrawal the trader already made_, read out of account history for the journal.
Reading that a withdrawal happened and being able to cause one are different capabilities, and
only the first is present. No withdrawal permission is requested from any provider.

The three capability tiers — READ DATA, EXECUTE TRADES, WITHDRAW FUNDS — are kept separate,
and only the first is implemented. Adding execution later must be an explicit, separately
reviewed decision; it is not a small extension of this work.
