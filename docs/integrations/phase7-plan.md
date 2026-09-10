# Phase 7 — Provider Data Read Surface: implementation plan

Written before any file was modified, as the phase brief requires. The audit that
produced it is summarised in "What the audit found" below; every claim there is a
file-and-line reading of this repository, not a restatement of the earlier
architecture report.

## The headline finding, and what it does to the plan

**Today the connector stores an account row and nothing else. Every position, order
and deal is rejected at ingest.**

The Python connector emits MetaQuotes enum *name strings*. `_map` in
`connector/fortaflow_connector/adapters/mt5.py:262-265` writes
`out[_camel(attr)] = widened.name`, so a position arrives as
`type: "POSITION_TYPE_BUY"` and an order as `type: "ORDER_TYPE_BUY_LIMIT"`,
`state: "ORDER_STATE_PLACED"`. No key named `side` is ever emitted.

The server's `side()` — `supabase/functions/connector/ingest-map.ts:87-94` — accepts
only the integers `0`/`1` or the bare words buy/sell/long/short. Its own doc comment
says "`POSITION_TYPE_BUY` and `ORDER_TYPE_BUY` are both 0", which is true of
MetaQuotes' integer codes but not of what this connector sends. So:

- `positionRow` returns null at `ingest-rows.ts:52` for every row
- `orderRow` returns null at `:94` for every row — doubly, since it reads `raw["side"]`
  with no fallback to `type`, and orders never carry `side`
- `dealRow` returns null at `:141` for every row

Nothing intervenes between `index.ts:182` and `ingestAction`, and no test covers
`ingest-rows.ts` (`tests/actions/connect-connector.test.ts:263` states ingest
"happens through `connector/ingest.ts` and not here").

This is a static reading — the two constants are quoted above and there is no
transform between them — but it is not a runtime observation. **UNVERIFIED:** whether
any out-of-repo connector build or hand-rolled EA posts the shape ingest expects.

Consequence for this phase: a read surface over positions, orders and executions
would render three permanently empty tables. So Phase 7 splits in two, and 7a comes
first because 7b is meaningless without it.

The fix is entirely **server-side**, in the Deno mappers. Nothing under
`connector/fortaflow_connector/` changes: the Python side already sends `sl`, `tp`,
`swap`, `commission`, `magic`, `comment`, `marginLevel`, `tradeMode`, `state` and
`volumeInitial`. §13's "do not modify the MT5 connector" is honoured literally, and
the protocol, pairing, device auth and sync interval are untouched.

## Phase 7a — make the pipe deliver what it already carries

Reuse the existing, already-tested MetaQuotes vocabulary rather than inventing a
second one. `supabase/functions/integrations/providers/metatrader/map/orders.ts:45-76`
maps every `ORDER_TYPE_*` to `{type, side}` and every `ORDER_STATE_*` to a
`provider_order_status`; `map/positions.ts:191-192` and `map/deals.ts:199` cover
positions and deals. Cross-directory imports are already the house pattern — five
files in `connector/` import from `../integrations/core/errors.ts`.

1. **`ingest-map.ts`** — teach `side()`/`positionSide()` the MetaQuotes names,
   keeping the existing integer and bare-word branches so an out-of-repo connector
   posting either shape still works. Add a name→`provider_order_type` and a
   name→`provider_order_status` reader backed by the tables above.
2. **`ingest-rows.ts`** — `orderRow` falls back to `type` for side; reads
   `volumeInitial`/`volumeCurrent` for quantity and `volumeCurrent` for filled;
   reads `state` for status; reads `priceStoplimit` (lower-case `l`, as
   `_camel` produces and `connector/tests/test_adapter_mt5.py:176` asserts).
   `positionRow` and `orderRow` write `stop_loss`/`take_profit` from `sl`/`tp`;
   `positionRow` writes `swap`/`commission`. All are 0012 columns that exist and are
   never written.
3. **`ingest-map.ts` / `accountRow`** — write `margin_level` (0012 column, connector
   sends `marginLevel`), and derive `environment` from `tradeMode` so a demo account
   stops being recorded as `live`.
4. **Prune closed positions.** Nothing in `connector/` ever deletes; a closed MT5
   position keeps its last `quantity` and `unrealised_pnl` forever, which is a phantom
   open position. `isFinal` already exists at `ingest.ts:86` and the connector pushes
   one chunk with `final=True`, so on a final chunk that *contains* a `positions`
   array — `Array.isArray` distinguishes absent from empty — delete this account's
   position rows not in the pushed set. Guarded so a partial push can never empty the
   table.
5. **Migration 0014** — additive only: `provider_executions.commission` and `.swap`,
   nullable numeric, so §9 can show them as their own columns instead of reading them
   back out of `raw` client-side. Plus `set search_path = ''` on the two 0012
   functions, which `0012_mt5_connector.sql:333` records as "NOT DONE HERE". Write
   `magic`/`comment` in `dealRow` while there. `fee` keeps its current meaning
   (commission + swap + broker fee) so nothing downstream shifts.
6. **§16 hardening** — a payload size cap in `readBody` (`index.ts:117-118` calls
   `request.text()` unbounded) and rate limiting on the connector endpoint. Auth
   enforcement, pairing-code protection and device-token hashing were audited and are
   sound.

## Phase 7b — the read surface

Architecture, settled by audit: **direct client-side Supabase reads through RLS.**
All ten synced `provider_*` tables carry `"read own rows"`
`using ((select auth.uid()) = user_id)` (`0008_integrations.sql:1023-1090`).
`provider_credentials`, `connector_devices` and `connector_pairings` have RLS on with
*no policy* and grants revoked, so they are unreachable and must stay that way.

This is the move `integrationService.ts:392-407` and `types/index.ts:945-947` both
anticipate. It honours "do not bypass Supabase", adds no Edge action, needs no new
read policy, and satisfies §5 structurally: `auth.uid()` comes from the JWT, so no
`user_id`, `account_id` or `provider_account_id` from client input is ever trusted.

Note the seam comment claims `PROVIDER_CONNECTION_COLUMNS` and `toPublicConnection`
are "already written" in `rows.ts`. They are not — verified by grep. No *client-side*
provider reader exists and this phase builds it.

### Correction to an earlier draft of this plan: one reader already exists

A first pass of this section said the read seam was wholly unbuilt. That was too
strong, and the correction changes what gets built.

`readConnections` — `supabase/functions/integrations/actions/public.ts:306-346` —
already selects `provider_accounts`, `provider_balances` *and* `provider_positions`
under the service role and embeds them in the `PublicConnection[]` the browser
receives from `integrationService.connections()`. `AccountDataPanel.tsx` (committed
in `f6f84cf`, rendered at `accounts.connections.$connectionId.tsx:409`) already puts
equity, holdings and open positions on screen from that projection.

So the true gap is narrower and sharper than "nothing is read":

| Table | Read today | By what |
| --- | --- | --- |
| `provider_accounts` | yes | `readConnections` → `useConnections()` |
| `provider_balances` | yes | same |
| `provider_positions` | yes | same |
| `provider_orders` | **no** | nothing, anywhere |
| `provider_executions` | **no** | nothing, anywhere |

Two consequences.

**One data-access layer, not two.** The §4 method set is built as specified —
the phase brief names all eight methods explicitly — and every *new* surface reads
through it. `AccountDataPanel` is deliberately **not** rewritten onto it: it works,
it is committed, it serves the connection-detail route, and §15 puts "rewriting
working architecture" out of scope. The overlap on positions between that panel and
`getOpenPositions()` is therefore real and is recorded in `decisions.md` rather than
papered over. What is *not* done is adding a second positions reader to the same
screen.

**`AccountDataPanel` is the ingest bug made visible.** It renders "Nothing open on
this account" for every MT5-connector account and always will, because `positionRow`
rejects every row before it reaches `provider_positions`. The same panel works
correctly for exchange accounts, whose positions are written by the `integrations`
sync engine rather than by the connector. That is independent corroboration of the
7a finding from a completely different direction, and it is why 7a is not optional.

### Pruning has an existing doctrine — mirror it, do not invent one

Step 4 below must follow `pruneStale` at `supabase/functions/integrations/sync/engine.ts:220-262`,
which already settled this exact question for the sync-engine path:

- Prune `provider_positions` and `provider_balances` — they hold *current state*, and
  a provider says "this closed" by omission rather than by sending a zero.
- **Never** prune `provider_orders`: it holds history and the working set in one
  table, so deleting what a push did not contain would delete every order the trader
  ever placed. This directly contradicts any instinct to prune orders alongside
  positions.
- **Upsert first, delete second.** The reverse order leaves a window with no
  positions at all and turns a mid-way failure into data loss rather than staleness.
- Equality-only deletes, one per stale row.

Its stated reason for existing is the one this phase is trying to avoid: a closed
position left on screen forever "is not an empty card, it is a confident wrong
number."

7. **`src/lib/supabase/providerRows.ts`** (new, sibling to the 722-line `rows.ts`) —
   named column projections and row→domain mappers. Never `select("*")`, and never
   `raw` or `snapshot_raw`: `accountRow` writes the whole untouched account payload
   into `snapshot_raw`, so selecting it would ship provider internals to the browser.
   Defensive parsing rather than `rows.ts`'s cast doctrine, because provider tables
   are third-party-written — a deviation to record in `decisions.md`.
8. **`src/services/providers/`** — `getProviderAccounts`, `getProviderAccount`,
   `getOpenPositions`, `getOrders`, `getDeals`, `getRecentExecutions`,
   `getAccountSummary`, `getProviderSyncStatus`. Strongly typed, no `any`.
9. **`src/lib/analysis/providerStats.ts`** (new sibling — `analysis/index.ts` is
   peer-modified and must not be edited) — total/winning/losing trades, win rate,
   gross profit, gross loss, net P&L, average win/loss, profit factor, largest
   win/loss, average trade, trade frequency. Computed only from provider executions,
   never silently mixed with journal data.
10. **Freshness** — `sinceLabel` already exists at `src/lib/format.ts:174` and renders
    "3 minutes ago". Two independent signals exist and both are honest about being
    periodic: `provider_accounts.last_synced_at` from ingest, and device liveness with
    `DEVICE_STALE_AFTER_MS = 3 * 60 * 1000`. Nothing is labelled real-time.
11. **UI** — house vocabulary only: `Panel`/`PanelHeader`/`SectionLabel`,
    `MetricCard`/`StatRow`, `StatusPill`, the `backtests.index.tsx:99-192` table
    pattern, and `toneFor` from `format.ts:203` for sign colour (strict `>`/`<`, flat
    zero neutral). No `Card`, no `Table`, no new visual style. Dashboard gains real
    provider tiles — it currently fabricates none, so §6 is additive rather than a
    replacement. Empty state is intentional, not a zero.
12. **Journal** — reuse the existing CSV import pipeline
    (`buildImportPreview` → review → `journalService.createMany`) with a connected
    account as a second *source*. No auto-copy: 0006 records that importing into the
    journal is "a separate, deliberate act". Idempotency via the existing
    `Ticket <n>` note convention parsed by `TICKET_NOTE`.

## Testing

`grep -rln "getSupabase" tests/` returns nothing — there is no browser-Supabase
mocking harness and no client service has unit tests. So: pure-function tests
(mappers, staleness, analytics maths, import idempotency) with `bun test`, matching
the house pattern. Cross-user isolation is already asserted for all ten provider
tables plus the three locked ones in `tests/sql/rls.sql`; that will not be duplicated
at a weaker layer. New: the first tests to cover `connector/ingest-rows.ts` at all —
the name-string shapes the connector actually emits.

Baseline to beat: `npm run typecheck` clean, `bun test tests` = 1483 pass / 0 fail.
Gates: `npm run typecheck` (never `npx tsc` — decoy package), `npx eslint` scoped,
`bun test tests`, `npm run build`, `npm run check:edge`. `npm run check:tests` is
expected red at ~20 errors by design.

## §17 MetaApi — audited, no action needed

No automatic path creates billable MetaApi resources. `provisionAccount`
(`metaapi.ts:155`) is reachable only from the user-initiated `connect-mt`
(`broker/index.ts:227`), guarded by `findAccount` at `:224`. `deployAccount`
(`metaapi.ts:301`) is exported and never called — dead code. `ensureReady`
(`:381`) is a single read-only GET, and the `setInterval` at
`accounts.index.tsx:195` reaches only that. `disconnect` surfaces a MetaApi failure
as a user-visible warning rather than swallowing it. Nothing is disabled, because
nothing automatic is billable. **UNVERIFIED:** whether MetaApi's own POST `/accounts`
auto-deploys and therefore starts billing — their docs are behind a login wall.

## Out of scope, restated

No MetaApi, no cloud MT5 hosting, no MT4 support, no broker credential collection
(the MT5 branch already has no credential form — verified at
`accounts.index.tsx:494-501`; only MT4 still does, and it is left alone), no
replacement of Supabase or the connector, no dashboard redesign, no AI strategy
layer, no live execution, no new auth, no new dependencies.

## Known limitations this phase does not fix

- Hedge mode: the position conflict key is
  `(user_id, account_id, provider_symbol, side)`, so several hedged longs on one
  symbol collapse to one row. Changing it is a migration and a product decision.
- `provider_balances`, `provider_transactions` and `provider_instruments` are never
  written by the connector, so MT5 swap and deposit/withdrawal never become
  transaction rows.
- `provider_connections.status` is frozen at whatever connect/verify last set; a
  connector dead for a week still reads `connected`. Device liveness is the honest
  signal, and the UI will use that one.
- The full 30-day history window is re-read and re-pushed every 60 seconds.
- There is no server-side scheduler anywhere; a trader's sync advances while a
  connector process is running on their own machine.
