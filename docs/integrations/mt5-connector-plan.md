# The native MT5 connector — implementation plan

> **Superseded for new customers (FFB-134, 2026-12-07).** New MetaTrader 5 connections use the
> FortaFlow-managed gateway: the customer installs nothing. See
> [`mt-managed-gateway.md`](./mt-managed-gateway.md). This document is kept for already-paired
> connectors and as history; it no longer describes what `/accounts` offers.

Replaces the MetaApi bridge with a connector the trader runs on their own Windows
machine, talking to their own MT5 terminal through the official `MetaTrader5` Python
package. No per-account vendor fee, because there is no vendor.

Written after inspecting what exists. Every claim below is cited; where something was
not verifiable from this machine it says so rather than guessing.

---

## 1. What already exists (and therefore is not being built)

**Six of the eight tables the brief proposed are already there**, under `provider_*`
names in `0008_integrations.sql`:

| Brief's name                | Reality                                                                                                                                                                                            |
| --------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `trading_connections`       | `provider_connections` (`0008:249`)                                                                                                                                                                |
| `trading_accounts`          | `provider_accounts` (`0008:360`) — already carries `login` (`:377`) and `server` (`:379`) for exactly this                                                                                         |
| `trading_positions`         | `provider_positions` (`0008:618`)                                                                                                                                                                  |
| `trading_orders`            | `provider_orders` (`0008:500`)                                                                                                                                                                     |
| `trading_deals`             | `provider_executions` (`0008:565`) — note the name; there is no `provider_deals`                                                                                                                   |
| `sync_runs`                 | `provider_sync_jobs` (`0008:777`) + `provider_sync_cursors` (`0008:867`)                                                                                                                           |
| `trading_account_snapshots` | **Deliberately absent.** `0008:340-346` rejects a snapshot table by name: the snapshot is columns on the account row, and equity-over-time is derived. Creating it reverses a documented decision. |
| `connector_devices`         | **Genuinely new.** Zero matches for `device`/`connector`/`heartbeat` in any migration.                                                                                                             |

**The MT5 → `provider_*` field mapping is already written**, in
`supabase/functions/integrations/providers/metatrader/map/`. It is MetaApi-shaped, but
the semantic decisions are the expensive part and they are provider-independent: lots
are not units (`map/deals.ts:114-124`), swap becomes its own `funding` transaction row
with a stable `:swap` id suffix (`:204-232`), `openPrice` means three different things
depending on order type (`map/orders.ts:159-170`), `null` not `0` for values a provider
cannot report (`map/positions.ts:140-142`). This is adapted, not rewritten.

**`provider_id` is plain `text` with no enum and no check constraint** (`0008:252-255`,
verified — the only `check (` in that file is on `provider_credentials.key_version`).
Adding or changing a provider id needs no migration. That was designed:
_"a seventh provider is a code deploy."_

**Idempotency keys already exist** and are mirrored in
`repo/tables.ts:73-82`. Every synced row is written with `upsert`, never `insert`, and a
conflict is the normal case because the incremental window re-reads a three-day overlap.
So repeated MT5 syncs cannot duplicate a fill, provided the connector supplies a stable
`external_id` per deal:

```
executions:  unique (user_id, account_id, external_id)        0008:597
orders:      unique (user_id, account_id, external_id)        0008:540
positions:   unique (user_id, account_id, provider_symbol, side)  0008:649
accounts:    unique (user_id, connection_id, external_id)     0008:407
```

Positions are keyed on symbol+side rather than ticket on purpose (`0008:603-615`):
most providers give an open position no durable id, and `side` keeps hedge-mode legs
apart. MT5 _does_ have position tickets, which is an improvement available later — but
changing that key is a schema change plus a code change in lockstep, not a free win.

---

## 2. The finding that changes the shape of the work

**Nothing in the application reads any `provider_*` table.** Verified directly: the
complete set of tables `src/` queries is `alerts`, `backtest_trades`, `backtests`,
`broker_connections`, `broker_trades`, `journal_entries`, `profiles`, `strategies`,
`strategy_versions`. Analytics is built from `journal_entries` alone —
`analyticsService.ts:19-36` composes `journalService.list()` with
`profileService.startingEquity()` and nothing else.

So MT5 fills pushed into `provider_executions` would appear in the product as **row
counts on the connections screen** and nowhere else. Not the dashboard, not the equity
curve, not analytics, not the journal.

**This is not a bug to be fixed by auto-copying rows.** `0006:90-95` states the
separation as a decision:

> Not folded into `journal_entries`. The journal is what the trader wrote down about
> their own decisions — adherence score, rule checklist, notes, screenshot — and is
> theirs to edit. This is a read-only mirror of what the broker says happened, rebuilt
> on every sync. Merging them would mean a sync could overwrite someone's own notes, and
> a hand-logged trade would be indistinguishable from a pulled one. **Importing from here
> into the journal is a separate, deliberate act.**

The deliberate act already exists and already works: the CSV import at
`journal.import.tsx`, which builds `Omit<JournalEntry, "id">[]` and hands it to
`journalService.createMany` (`:192`). It even already dedupes **by ticket** —
`tradeImport.ts:404-421` writes `Ticket <n>` into `notes` and parses it back with
`TICKET_NOTE`, so a re-import is recognised across sessions with no schema column.

**Therefore:** phase 7 adds a second _source_ to that existing flow — "import from a
connected account" beside "upload a CSV" — reusing `buildImportPreview`, its duplicate
detection, and its review step. No migration, no new write path, and the trader still
chooses what enters their journal.

Stated plainly because it is the difference between shipped and useful: **without phase
7 the sync is real but invisible.** Phases 0–6 make MT5 data arrive correctly; phase 7
is what makes it show up in analytics.

---

## 3. Structural read-only — the mechanisms, not the promise

The brief asks for execution to be _structurally unavailable_. Four mechanisms, in
descending order of strength:

1. **There is no command channel.** The connector only ever POSTs. It never polls for
   instructions, and the ingest API has no route that returns an action. A fully
   compromised FortaFlow server cannot make a connector place a trade, because no
   message exists that would tell it to. This is the load-bearing one.
2. **An allowlist wrapper.** One module, `mt5_readonly.py`, imports `MetaTrader5` and
   re-exports _only_ read functions. Nothing else in the connector imports
   `MetaTrader5`. Of the 32 functions in the package exactly one mutates trading state
   (`order_send`); `order_check` / `order_calc_margin` / `order_calc_profit` are
   evaluation-only and are still excluded, because a wrapper that admits "harmless"
   trading-adjacent calls stops being an allowlist.
3. **A build guard the connector is actually covered by.**
   `tests/architecture/testability.test.ts` already fails a build where a mutating verb
   shares a line with a trading path — but it walks only
   `supabase/functions/integrations/` (verified at `:38-40`), so it cannot see a Python
   connector. Phase 8 adds the equivalent gate over the connector tree: no
   `order_send`, no `import MetaTrader5` outside the wrapper.
4. **No credentials, therefore no login.** See §4.

Also worth carrying forward honestly: under MetaApi, the read-only guarantee came from
the _broker_ refusing writes on an investor password —
`metatrader.md:117-121` says it "holds even if the token leaked or the code changed,
because the refusal comes from the broker." Against a terminal the trader has already
logged into themselves, that external refusal is gone. `metatrader.md:118-120` already
names the weaker state: _"it is our code policing our code."_ The docs must say so
rather than inherit the stronger claim.

---

## 4. The credential model: none

The brief forbids requiring the master password. The official Python example calls
`mt5.initialize()` **with no arguments** and reads successfully — it never calls
`login()` and never supplies credentials, because it attaches to the terminal session
the trader has already authenticated. That is the flow.

Consequence: the connector holds no MT5 secret at all, so there is nothing to leak,
nothing to encrypt, and nothing to transit. `login()` is excluded from the allowlist
wrapper alongside `order_send`.

The connector verifies it attached to the _expected_ account by reading
`account_info().login` and `.server` and comparing against the paired connection —
failing closed on mismatch, per the rule at `metatrader.md:97-102` (_"the alternative to
failing is matching everything, which hands one trader another's brokers and logins"_).

---

## 5. Pairing and device identity

`.env.example:59-63` states an invariant this design must not break: _"there must never
be one — a shared key would make every trader's data reachable through one secret."_
`METAAPI_TOKEN` was the tolerated exception. **A single shared connector secret would
violate it**, so pairing mints one token per device.

Two tables, because a pairing code and a device token have different lifetimes:

- **`connector_pairings`** — short-lived, one-time. `code_hash`, `user_id`,
  `connection_id`, `expires_at`, `consumed_at`, `created_at`. Created only for an
  authenticated user. Consumed atomically; a second attempt fails.
- **`connector_devices`** — long-lived, revocable. `token_hash`, `user_id`,
  `connection_id`, `label`, `platform`, `connector_version`, `paired_at`,
  `last_seen_at`, `terminal_online`, `mt_login`, `mt_server`, `revoked_at`.

Both store **SHA-256 of the secret, never the secret**. SHA-256 rather than
bcrypt/argon2 because these are 256-bit random tokens, not passwords — there is no
dictionary to resist. Neither the code nor the token is ever logged; the pairing code is
displayed once in the UI and never re-readable.

Revocation is `revoked_at`, checked on every ingest. Disconnecting a connection revokes
its devices.

### The three UI states the brief asks for

Derived, not stored, from `connector_devices.last_seen_at` +
`connector_devices.terminal_online` + `provider_accounts.last_synced_at`:

| State                   | Condition                                                   |
| ----------------------- | ----------------------------------------------------------- |
| **Connected**           | heartbeat within the stale window and `terminal_online`     |
| **MT terminal offline** | heartbeat fresh, `terminal_online` false                    |
| **Offline**             | no heartbeat inside the window (or no device paired at all) |

No new enum value: `provider_connection_status` is a closed Postgres enum and deriving
avoids a migration on it. This also fills the gap that removing `METAAPI_TOKEN` opens —
`configured` is computed from `Deno.env` at `config.ts:55-56`, so it can only ever
answer "can this deployment offer MT5", never "is this trader's connector running".
Liveness belongs per-connection, which is where this puts it.

---

## 6. Transport: a separate Edge Function

The connector cannot call `integrations`. That function runs `identify()` before every
action and a device token is not a user JWT, so it would 401. And
`supabase/config.toml` has **no `[functions.*]` blocks at all**, so the gateway default
applies.

So: a new function, `connector`, declared with `verify_jwt = false` and doing its own
device-token auth. Keeping it separate is a security property, not just plumbing — a
device token is never presented anywhere a user JWT is expected, and vice versa.

Routes: `POST /pair` (exchange a pairing code for a device token, once),
`POST /heartbeat` (liveness + terminal state), `POST /ingest` (normalised batch).
No route returns a command. That is §3.1.

**`tests/architecture/wire-contract.test.ts` is untouched** — its 11 pinned actions all
belong to `integrations`, and nothing is being added there.

---

## 7. `RUN_JOBS_SECRET`, and the authorization hole it closes

An audit of `run-jobs` found that being merely signed in is enough to drive the whole
deployment's queue: `runJobsAction` never reads `ctx.caller.userId`, the claim function
takes no user parameter (`0008:1199-1260`, verified no `auth.uid()` predicate), and the
`revoke` meant to fence it (`0008:1262-1269`) is bypassed because the router hands every
handler a service-role client. No trade data leaks — the response is `{ran, remaining}`
— but `remaining` is a deployment-wide count, and one trader's request spends another's
provider budget.

`run-jobs` therefore accepts **either** credential, with different scope:

- **User JWT** → claims _only that user's_ jobs. Fixes the hole. Keeps the browser poll
  in `queries.ts:107-120` working, which matters because it is currently the only thing
  that advances the queue at all.
- **`RUN_JOBS_SECRET`** → claims globally. This is the unattended scheduler path the
  brief asks for, and the reason a plain cron could not previously exist.

Per the brief, no minted user JWTs for server-to-server work.

Requires migration work: both queue functions gain `p_user_id uuid default null`. Since
`create or replace function` cannot change an argument list, this is a drop-and-recreate
— and because **PostgREST resolves RPCs by argument names**, the call sites in
`sync/jobs.ts` must change in the same deploy or every claim returns `PGRST202`.

---

## 8. Provider identity and MT4

**Reuse the `metatrader5` descriptor id.** It is persisted on rows and the product
concept is unchanged; only the auth model changes. This is also the option that is safe
under both possibilities for live data, which cannot be checked from this machine (no
service-role key, no `psql`): if `provider_connections` rows exist with that id they
keep resolving to an adapter and simply report "connector not paired" — which is
already one of the three states — and if none exist, nothing happens. A _new_ id plus a
deleted old descriptor would instead orphan rows against no adapter.

`AuthKind` gains `"connector"`. `"bridge"` (`core/capabilities.ts:125-127`) is defined as
"authenticate to a third party we hold a token for", which a self-hosted connector is
not. The descriptor becomes `{ kind: "connector", fields: [], serverSecrets: [] }` —
and an empty `serverSecrets` makes `isConfigured` true by the `[].every` short-circuit,
with no env var to set.

`accounts.connect.tsx:409` branches on `oauth2` only and falls through to the generated
credential form for everything else. A connector has no fields to type, so that needs a
`connector` branch showing the pairing panel. Note the pre-existing gap alongside it:
the Continue button at `:365` and `CredentialStage` at `:394-457` never check
`configured`, so a `?provider=` URL can reach a live form for an unconfigured provider.

**MT4 is unregistered in this phase, not ported.** The `MetaTrader5` Python package has
no MT4 support, so the only honest options are the read-only MQL4 EA (the agreed
preferred path), or CSV. Since `metatrader4` today is MetaApi-backed and the brief
forbids leaving invocable dead MetaApi paths, its registration goes. CSV import already
covers MT4 in the meantime — `BROKER_PROFILES` has an MT4 column profile, and
`tradeImport.test.ts:209-210` already exercises numeric MT side codes. What FortaFlow
actually needs from MT4 gets documented before any EA is written.

---

## 9. Adapting the mappers

The connector does only mechanical translation: `snake_case` → `camelCase`, and integer
enums widened back to their **MetaQuotes names** (`type=0` → `"DEAL_TYPE_BUY"`). Those
names are MetaQuotes', not MetaApi's, so the existing lookup tables — `ORDER_SHAPES`
(`map/orders.ts:53-70`), `ORDER_STATUSES` (`:73-86`), `TRADE_TYPES` (`map/deals.ts:59`),
`COMMISSION_TYPES` (`:65-71`) — keep working verbatim. Normalisation stays server-side:
a connector that owned it would put FortaFlow's schema contract on the trader's own
machine, where every change becomes a redeploy someone else has to perform.

Four mismatches that are not renames:

1. **`0.0` replaces `""` — an inversion.** `scalars.ts:20-36` `num()` exists because
   MetaApi returns `""` for an unset stop, and `Number("") === 0` "would report a stop
   at the top of the price scale as a stop at zero". Python returns `sl=0.0`. The exact
   bug returns mirrored, and the fix is the opposite coercion: treat `0` as absent for
   SL/TP specifically. The helper needs a new rationale, not a rename.
2. **The three-profit split does not exist.** `positions_get()` returns one `profit`;
   `map/positions.ts:77-79` reads separate `unrealizedProfit`/`realizedProfit`.
   Realised-per-position must be reconstructed from `history_deals_get()` grouped by
   `position_id`, or reported as `null`. This is a data-availability loss, not a mapper
   problem — the largest single one.
3. **`mapProvisionedAccount` (`map/accounts.ts:75-98`) and `normalisePlatform`
   (`:37-46`) die outright** — no provisioning API, no `version` field.
4. **`mapPermissions` (`:234-266`) must be re-derived** from
   `account_info().trade_allowed` / `.trade_expert`, preserving the three-state
   discipline at `:245` (`trade: investor === undefined ? null : !investor`) and the
   `null is not false` rule at `security.md:62-63`. The exact semantics of
   `trade_allowed` are **unverified** and must be checked before this is called settled.

Salvage before deleting `supabase/functions/broker/metaapi.ts`: `:341-406` `toTrades`,
`:328-329` `isBalanceDeal`, `:271-285` `Deal`. That is MetaQuotes deal-pairing logic —
it switches on `DEAL_TYPE_BUY/SELL` and `DEAL_ENTRY_IN/OUT/OUT_BY`, which the Python
package exposes as integers with identical semantics. The pairing rules (entry-deal
direction wins, inverted fallback when the entry is outside the window, half-commission
on entry) are exactly what deals→trades needs.

`sync/reconcile.ts` must stay provider-agnostic: `reconcile.test.ts:1648` forbids the
literals `mt4|mt5|metatrader` in that file (verified), and requires
`canServe(adapter, "…")` for orders, executions, positions and balances. A constraint to
satisfy, not to edit.

---

## 10. Phases and dependencies

Next migration number is **`0012`** — `0011_backtest_trade_geometry.sql` landed during
this investigation. Re-check immediately before writing it; the tree is shared.

| #   | Phase                                                                                                                                                                                                 | Depends on |
| --- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------- |
| 0   | Migration `0012`: pairing + device tables with RLS; queue functions gain `p_user_id`; MT5 columns worth promoting out of `raw` (position SL/TP/swap/commission, order SL/TP, execution magic/comment) | —          |
| 1   | `connector` Edge Function: device auth, `/pair`, `/heartbeat`, `/ingest`                                                                                                                              | 0          |
| 2   | `integrations`: descriptor → `kind: "connector"`, `AuthKind` gains it, mappers re-keyed, `metatrader4` unregistered                                                                                   | —          |
| 3   | Python connector: Windows service, allowlist wrapper, platform adapter seam                                                                                                                           | 1          |
| 4   | UI: pairing panel, copy-to-clipboard (**does not exist anywhere in `src/`** — must be built), three-state health                                                                                      | 2          |
| 5   | `RUN_JOBS_SECRET` + user-scoped `run-jobs`                                                                                                                                                            | 0          |
| 6   | MetaApi removal: delete `providers/metatrader/client.ts`, cut `connect-mt`, unset env vars                                                                                                            | 2          |
| 7   | Journal import from a connected account (§2)                                                                                                                                                          | 0          |
| 8   | Tests + docs: connector read-only gate, 19 brief items labelled PASS/MOCKED/NOT RUN/BLOCKED, `metatrader.md` rewrite                                                                                  | all        |

Parallel: {1}, {2}, {5}, {7} once 0 lands; then {3}, {4}, {6}.

Sequencing note on 6: `broker/shared.ts` exports are all consumed by `ctrader.ts` or
`index.ts`, so removing `metaapi.ts` leaves no dead export. But once `METAAPI_TOKEN` is
unset, `requireEnv` throws a `BrokerError` → 400, and `action: "sync"` on any `mt4`/`mt5`
row writes that message into `broker_connections.last_error` on every retry. Cut
`connect-mt` and the MT sync branch _before_ unsetting the secret, not after.

---

## 11. What cannot be verified from here

Stated so nothing downstream reads as tested when it is not.

- **No live MT5 terminal.** Every connector test is against fixtures. No claim that a
  live connection works will be made, per the brief.
- **No service-role key, no `psql`, no Docker.** Live row contents are unknown, so
  whether any `provider_connections` row carries `metatrader5` is unknown. §8 is chosen
  to be safe either way.
- **Cross-user isolation stays unproven by test.** `mailer_autoconfirm: false` and
  `anonymous_users: false` close both throwaway-signup paths, so a second real user
  cannot be created from here. RLS is asserted against migration text
  (`tenancy.test.ts`), which is weaker than a live denial and should not be reported as
  equivalent.
- **`account_info().trade_allowed` semantics** are unconfirmed (§9.4).
