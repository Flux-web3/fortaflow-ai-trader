# MetaTrader — MT5 through a connector the trader runs

Every other provider in this layer is an exchange with a documented HTTP API and a key the
trader creates themselves. MetaTrader is neither, and almost every decision here follows from
one fact: there is no API to call.

FortaFlow used to close that gap by paying a hosted bridge, MetaApi, a monthly fee per
connected account. It no longer does. The gap is now closed by a small Python program —
the **FortaFlow MT5 Connector** — that the trader installs beside their own MetaTrader 5
terminal, which reads that terminal read-only and pushes what it finds to a Supabase Edge
Function. Nobody bills per account, no third party is handed a broker password, and the
trade-execution capability is not merely unused but absent.

Companions: [`architecture.md`](./architecture.md) for the adapter seam,
[`security.md`](./security.md) §1 for how credentials are sealed at rest,
[`decisions.md`](./decisions.md) §2 for how read-only is enforced rather than promised,
[`mt5-connector-plan.md`](./mt5-connector-plan.md) for the plan this build implements, and
`connector/README.md` for the trader-facing instructions.

## There is no MetaTrader API

MetaQuotes publishes no retail HTTP API for MT4 or MT5. Both are Windows desktop terminals
speaking a proprietary binary protocol to the broker's own server, and the two sanctioned ways
into that protocol are a library loaded beside a running terminal and MetaQuotes' Manager API,
which brokers licence and individuals do not get. There is no URL a browser or an Edge
Function can call to read a trader's account.

So reading an MT account requires a process that speaks the terminal protocol, running
somewhere, for that account. The only question is whose process it is.

| Option                      | What it means                                                                                                                                                    | Verdict                                                                                                                                 |
| --------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| **Trader-hosted connector** | A program we ship, running on the trader's own Windows PC or VPS, attached to the terminal they already log into                                                 | **Chosen.** No vendor fee, no third party holding a broker password, and the terminal is one the trader keeps working anyway            |
| Self-built bridge fleet     | We operate the Windows machines: terminal installs per broker server, process supervision, session recovery, a protocol that moves when MetaQuotes ships a build | Months of infrastructure before the first trade is read, and the failure mode is a silently stopped terminal rather than an HTTP status |
| Hosted bridge (MetaApi)     | A third party runs the terminals and puts REST in front of them                                                                                                  | Per-account monthly cost, and the trader's broker password goes to a third party                                                        |
| Manual statement import     | The trader uploads an exported statement                                                                                                                         | Free, and not synced — which is the one thing the product is                                                                            |

The trader-hosted option was previously rejected on operations grounds: a thousand connected
traders would be a thousand terminals for _us_ to install, restart and upgrade. That argument
only holds if we run the machines. We do not. The trader already runs a terminal, already keeps
it logged in, and — if they trade from a VPS, as most serious MT5 traders do — already keeps it
switched on. What we ship is a 1,600-line Python package that attaches to it, not a fleet.

What is genuinely given up is stated plainly in the descriptor's own limitations
(`providers/metatrader/descriptor.ts:173-175`): history updates only while that machine is
awake, and FortaFlow catches up from where it left off when the connector next reports in.

## The architecture

```
User's MT5 terminal            their own Windows PC or VPS, they log in themselves
        │                      read via the official MetaTrader5 Python package
        ▼
FortaFlow MT5 Connector        connector/fortaflow_connector/ — Python, local, read-only
        │                      HTTPS POST, outbound only
        ▼
Edge Function `connector`      supabase/functions/connector/ — verify_jwt = false
        │                      three actions: pair, heartbeat, ingest
        ▼
Supabase Postgres              provider_accounts / _positions / _orders / _executions
        │                      plus connector_devices, connector_pairings
        ▼
Analytics, journalling, strategy engine
```

The connector endpoint is a **separate Edge Function** from `integrations`, and
`connector/index.ts:47-54` gives the reason: `integrations` runs with `verify_jwt = true` and
is pinned by `tests/architecture/wire-contract.test.ts` to exactly eleven actions. A connector
holds a device token rather than a user JWT, so it needs `verify_jwt = false`, which is a
per-function setting. Adding a connector action to `integrations` would mean either disabling
JWT verification across the trader's whole integration surface or teaching that router a second
identity model.

## Read-only, structurally

**FortaFlow cannot place, modify or cancel a trade. It cannot withdraw or transfer funds,
cannot change an account setting, and cannot run a strategy.** Not hidden, not policy —
unavailable. Three independent mechanisms make that true, and none of them is a code review.

### 1. One module may touch the terminal, and it is an allowlist

`connector/fortaflow_connector/mt5_readonly.py` holds the only permitted
`import MetaTrader5` in the tree (`:61`). It resolves exactly eighteen names off the package
through `_bind()`, and `ALLOWLIST` (`:99-120`) is the complete set:

| Group      | Allowlisted                                                                              |
| ---------- | ---------------------------------------------------------------------------------------- |
| Session    | `initialize`, `shutdown`, `version`, `last_error`, `terminal_info`                       |
| Account    | `account_info`                                                                           |
| Open state | `positions_get`, `positions_total`, `orders_get`, `orders_total`                         |
| History    | `history_deals_get`, `history_deals_total`, `history_orders_get`, `history_orders_total` |
| Symbols    | `symbol_info`, `symbol_info_tick`, `symbols_get`, `symbols_total`                        |

Anything absent is unreachable: `__getattr__` (`:159-165`) raises `ReadOnlyViolation` rather
than falling through to the package, so the module is not a passthrough and a function
MetaQuotes adds in a future release is denied by default. A name that is allowlisted but
missing from the installed package raises `TerminalApiMismatch` at import — the connector will
not run against an API it cannot verify.

`order_send` is the single mutating function in the MetaTrader5 package and it is not on the
list. Neither are `order_check`, `order_calc_margin` or `order_calc_profit`, and the docstring
(`:17-29`) is explicit that this is not because they are dangerous — they are evaluation-only —
but because an allowlist that admits trading-adjacent calls on somebody's judgement has stopped
being an allowlist. The line is drawn where it can be checked mechanically: no `order_`-prefixed
name except `orders_get` / `orders_total`, and nothing that writes. `symbol_select`,
`market_book_add`, `market_book_release` and `market_book_get` are excluded too, as terminal-local
mutations rather than trading ones, and the `copy_rates_*` / `copy_ticks_*` family is out of
scope until a requirement justifies it.

`login` is excluded for a different reason — see the credential model below.

### 2. A build gate that reads the source as text

`connector/tests/test_readonly.py` is a build gate, not a unit test. It walks every `*.py`
file under `connector/` (`:42-47`) and fails if `MetaTrader5` is imported anywhere except
`mt5_readonly.py`, or if any of the strings in `FORBIDDEN` (`:33-39`) — `order_send`,
`order_check`, `order_calc_margin`, `order_calc_profit`, `.login(` — appears in code.
Comments are blanked before the scan and the allowlist module's own exclusion docstring is
exempt, so the rule can be _explained_ in prose without tripping itself. The forbidden
strings are deliberately spelled as adjacent literals (`"order" "_send"`) so the test file
contains no forbidden substring and needs no exemption of its own; do not tidy them.

This is the Python half of a guard that already existed for TypeScript:
`tests/architecture/testability.test.ts` walks only `supabase/functions/integrations/` and
therefore cannot see Python.

### 3. There is no inbound command channel

The strongest of the three, and the easiest to erode. `client.py:1-21` states it: the
connector only ever POSTs. It never polls for instructions, never opens a socket the server
can write to, never subscribes, and never acts on anything in a response body. Cadence comes
from `config.py` and the trader's own command line.

Three responses exist, and every one is destructured into a frozen dataclass with named
fields. `KNOWN_RESPONSE_FIELDS` (`client.py:155-159`) is the whole vocabulary:

| Action      | Fields the connector will read                                   |
| ----------- | ---------------------------------------------------------------- |
| `pair`      | `deviceToken`, `connectionId`, `expectedLogin`, `expectedServer` |
| `heartbeat` | `ok`                                                             |
| `ingest`    | `ok`, `runId`, `accepted`                                        |

Anything else is logged **by name only, never by value** (`_report_unexpected`, `:192-205`)
and discarded, which is how an attempt to grow a command channel becomes visible instead of
silent. The server side holds the same line from the other direction: `connector/index.ts:10-27`
declares that no route ever returns a command, `heartbeat.ts` returns the constant `{ ok: true }`
and says why it will stay that way, and `ingest.ts:12-18` returns counts because a count is an
answer and never an instruction. Even the run id is the connector's own: `service.py:222-229`
deliberately keeps the locally minted uuid rather than `receipt.run_id`.

The consequence, stated as both files state it: **a completely compromised FortaFlow server —
attacker holding the service-role key, the database and the source — still cannot make the
connector place a trade.** Not because the request would be refused, but because no message
exists that would express it. There is no verb and there is no listener. Both docstrings
carry a section arguing against the first "just one small remote-config field", because
`syncIntervalSeconds`, `pauseUntil` and `requestFullResync` are each harmless alone and that
is precisely the problem.

### What this guarantee is _not_

The terminal the connector attaches to is a session the trader authenticated themselves, and
that session is fully trade-capable. There is no broker-side refusal underneath any of this.
The old MetaApi design asked for an investor password so the broker's own server would reject
writes; that layer is gone with the bridge. What is left is **our code policing our code** —
an allowlist plus a test on every commit, and no channel for an instruction to arrive on. That
is genuinely weaker than a refusal from the trading server, and it is the honest name for it.
`descriptor.ts:176-187` says exactly that to the trader in as many words: what stops FortaFlow
is code you can read, not something your broker enforces. The doc must not claim more than
that, and neither does the product.

This paragraph is quoted by name from `providers/metatrader/descriptor.ts:180`,
`providers/metatrader/map/accounts.ts:246` and `mt5-connector-plan.md:126-128`, all three of
which cite it by line number. Those numbers moved when this file was rewritten for the
connector; the phrase is what to grep for.

## The credential model

There are two credentials in this design and neither of them is an MT5 password.

**The one that does not exist.** The trader never gives FortaFlow their MT5 login, master
password or investor password. `Mt5Adapter.attach()` calls `terminal.initialize()` with no
arguments (`adapters/mt5.py:291`) and attaches to whatever session is already open, then
_reads_ `account_info().login` to check it is the right account. `login` is absent from the
allowlist for exactly this reason (`mt5_readonly.py:31-37`): a connector that could call it
would need somewhere to keep a password, and the point is that there is nowhere. `config.py:15-23`
carries the matching instruction — there is no setting that could carry one, and do not add
a field for it.

**The device token.** A per-device bearer credential minted at pairing, stored as
`%LOCALAPPDATA%\FortaFlow\connector\device.json` (`config.py:25-28` — per-user, and outside
the source tree, because a token in the working tree is a token in somebody's next `git add -A`).
Only its SHA-256 reaches the database, in `connector_devices.token_hash`. `DeviceRegistration`
overrides `__repr__`/`__str__` to render `***redacted***`, so an f-string or a `%r` in a
traceback frame cannot spill it, and `redacted_headers()` (`client.py:184-189`) is the only
function permitted to hand headers to a logger.

Per-device tokens rather than one deployment secret is the answer `.env.example:59-63` already
gives for the ingest direction, restated for this credential at `0012:90-96`: a shared key makes
every trader's data reachable through one secret, and revocation would mean nothing. A trader who
reinstalls Windows kills one device without disconnecting the account.

The descriptor reflects all of this. `AuthKind` in `core/capabilities.ts:141` no longer has a
`bridge` value; MetaTrader is `kind: "connector"` with `fields: []`, `serverSecrets: []`,
`requiredScopes: []` and `createKeyUrl: null` (`descriptor.ts:54-59`). An empty
`serverSecrets` makes `isConfigured` true by vacuous truth — there is no environment variable
to set for MetaTrader any more — and the empty `FIELDS` is a named constant precisely so that a
field reappearing there shows up in a diff as "the connector has started needing something from
the browser".

## Pairing, end to end

Pairing is the only moment the two halves meet, and the code is the whole security boundary.

1. **The trader clicks Connect**, in a browser already holding their JWT. That calls the
   `connector-pair` action (`integrations/actions/connections.ts:834-850`), which resolves the
   `connectionId` through `loadConnection` — scoped to `ctx.caller.userId`, with RLS comparing
   the same column independently — so a `connectionId` belonging to somebody else fails as
   "that connection does not exist" rather than confirming it exists.
2. **A code is minted.** `mintPairing` (`repo/connector.ts:204-217`) invalidates any unclaimed
   pairing for that connection, then writes a row to `connector_pairings` holding
   `code_hash` and `expires_at` and nothing else. Twelve symbols from a 32-character
   ambiguity-free alphabet — `CODE_ALPHABET` at `:62`, `CODE_LENGTH` at `:95` — which is
   `PAIRING_CODE_BITS = 60` bits, uniform because 256 is an exact multiple of 32. TTL is
   `PAIRING_CODE_TTL_MS = 10 * 60 * 1000` (`:109`). There is no `code` column and no log line:
   after the response, the plaintext exists only in the browser that asked for it.
3. **The trader pastes it into the connector**: `python -m fortaflow_connector pair --code …`.
   `__main__.py` passes it straight to the client and never echoes it; request bodies are never
   logged.
4. **The Edge Function claims it.** `pair.ts` is the only route with no `Authorization` header,
   because the code _is_ the credential. It hashes the code and calls
   `claim_connector_pairing(...)` (`0012:481-493`), which does all four checks — hash matches,
   not expired, not already claimed, and wins the race — inside the `where` clause of one
   statement, and writes the `connector_devices` row in the same statement via a second
   data-modifying CTE. `0012:433-475` explains why it cannot be two PostgREST calls: the
   non-deferred foreign key from `connector_pairings.claimed_device_id` makes claim-then-insert
   fail always, and insert-then-claim hands a live token hash to a connector that then loses the
   race. Wrong, expired and already-used are deliberately indistinguishable from outside — one
   `badCode()` message — so a guesser cannot learn that a code was real but spent.
5. **The response is a token and two facts.** `deviceToken`, `connectionId`, and
   `expectedLogin` / `expectedServer` from `expectedIdentity()`. Those last two are facts the
   connector compares the terminal against, not instructions to change anything.
6. **Tenancy is fixed from that moment.** `claim_connector_pairing` _returns_ `user_id` and
   `connection_id` because the Edge Function has no user id at that point and must not take one
   from a request body. Every later write is stamped from the device row — `connector/index.ts:30-36`
   states the invariant, and a `user_id` in a body is ignored rather than validated.

Revocation is the `connector-revoke` action, idempotent, and sets `revoked_at` rather than
deleting the row so a token can never be re-issued by collision. A trigger keeps it set
(migration 0031).

### Disconnecting

`connector-revoke` retires one computer. `disconnect` ends the connection: in one transaction
it revokes every device, expires unused codes, cancels open jobs and marks the connection
`disconnected`, which is final. From that commit the database itself refuses any write for the
connection (SQLSTATE `ZD001`), so a push that was already being processed stores nothing more,
and no code minted earlier can pair a computer. A push that had not finished keeps what it had
already stored.

FortaFlow has no channel to the connector, so it cannot close the program or delete
`device.json`. It records two kinds of evidence instead: `connector_devices.refused_at` (the
device called after losing access and got a 401, on which the connector exits) and
`unpaired_at` (`python -m fortaflow_connector unpair` deleted the local token and said so).
With neither, the UI says "Not confirmed yet". The `unpair` action accepts a revoked token,
stores only that timestamp, and answers `{ ok: true }`.

Operations, release order and account deletion: `docs/operations/connection-disconnect-runbook.md`.

### The two tables

`connector_pairings` (`0012:58-74`) and `connector_devices` (`0012:123-155`) both have **RLS
enabled with no policy at all**, and privileges revoked from `anon` and `authenticated`
(`0012:265-281`). That is the `provider_credentials` pattern and it is deliberate: both tables
hold a hash, RLS is row-level, and any policy letting a browser read its own device row would
hand it the hash too. Revoking the privilege as well as omitting the policy is the second door —
a future migration that adds a policy by accident still unlocks nothing underneath it. The UI
never queries these tables; liveness arrives as part of the connections payload, the same path
the balances already take. Coverage for both is in `tests/sql/rls.sql`.

## What is synced

`Mt5Adapter.read()` (`adapters/mt5.py:340-366`) issues five terminal reads per pass —
`account_info`, `positions_get`, `orders_get`, `history_orders_get`, `history_deals_get` —
over a window of `window_to - history_days`, where `DEFAULT_HISTORY_DAYS` is 30. Field groups
are declared as specs and the wire names are `_camel()` translations of the terminal's
attribute names:

| Group         | Spec                     | Fields emitted                                                                                                                                                                                                                                                                                                                                                                                          |
| ------------- | ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Account       | `_ACCOUNT` (`:198-206`)  | `login`, `tradeMode`, `leverage`, `limitOrders`, `marginSoMode`, `marginMode`, `currencyDigits`, `tradeAllowed`, `tradeExpert`, `fifoClose`, `balance`, `credit`, `profit`, `equity`, `margin`, `marginFree`, `marginLevel`, `marginSoCall`, `marginSoSo`, `marginInitial`, `marginMaintenance`, `assets`, `liabilities`, `commissionBlocked`, `name`, `server`, `currency`, `company`, plus `platform` |
| Positions     | `_POSITION` (`:208-217`) | `ticket`, `identifier`, `time`, `timeUpdate`, `timeMsc`, `timeUpdateMsc`, `magic`, `reason`, `volume`, `priceOpen`, `priceCurrent`, `swap`, `profit`, `sl`, `tp`, `symbol`, `comment`, `externalId`, `type`                                                                                                                                                                                             |
| Orders        | `_ORDER` (`:219-228`)    | `ticket`, `positionId`, `positionById`, `timeSetup`, `timeDone`, `timeExpiration`, `timeSetupMsc`, `timeDoneMsc`, `magic`, `reason`, `typeTime`, `typeFilling`, `volumeInitial`, `volumeCurrent`, `priceOpen`, `priceCurrent`, `sl`, `tp`, `priceStoplimit`, `symbol`, `comment`, `externalId`, `type`, `state`                                                                                         |
| Deals (fills) | `_DEAL` (`:230-238`)     | `ticket`, `order`, `positionId`, `time`, `timeMsc`, `magic`, `reason`, `volume`, `price`, `commission`, `swap`, `profit`, `fee`, `symbol`, `comment`, `externalId`, `type`, `entry`                                                                                                                                                                                                                     |

Orders are the concatenation of the open book and the history window in one collection.

Four coercions in that module are load-bearing and look like details, and the module docstring
argues each one:

- **`sl` / `tp` of `0.0` means _not set_.** The terminal has no null, so an untouched stop
  arrives as zero, and emitting it verbatim would report an unset stop as a stop at zero — which,
  shown to a trader, claims their downside is unprotected in the wrong direction. The `level`
  coercion maps it to `None`. Same for ticket-shaped integers: `position_by_id == 0` means _no
  attached position_.
- **`profit` on a position is the unrealised figure only.** Realised-per-position is _absent_,
  not zero and not a copy; it can only be rebuilt by grouping history deals on `positionId`,
  which needs more history than the window holds, so it is left to the server.
  `POSITION_PROFIT_NOTE` says so on every batch containing a position.
- **Tickets are emitted as strings**, so nothing at the far end can round one through a float.
- **`time_msc` keeps its milliseconds** by integer arithmetic rather than `/1000`.

Five enum families are widened to MetaQuotes names (`POSITION_TYPE`, `ORDER_TYPE`,
`ORDER_STATE`, `DEAL_TYPE`, `DEAL_ENTRY`). Six enum-valued fields outside those tables —
`reason`, `typeTime`, `typeFilling`, `tradeMode`, `marginMode`, `marginSoMode` — are forwarded
as raw integers, and `RAW_ENUM_NOTE` announces that on any batch containing one. A visible gap
is the cheaper failure. The adapter deliberately does **not** normalise: FortaFlow's ~600 lines
of enum-keyed mappers stay server-side, because a connector owning the schema contract would put
that contract on the trader's machine where every change becomes a redeploy somebody else has to
perform.

`_rows()` (`:375`) treats the package's `None` error return as distinct from an empty
collection and adds a note naming the call and `last_error()`, because "read as empty for this
window" may hide data rather than mean none.

On the server, `ingest.ts` writes the account first (the other three carry `account_id` as a
foreign key), upserts positions on `(user_id, account_id, provider_symbol, side)` and orders and
deals on `(user_id, account_id, external_id)`, and writes a `provider_sync_jobs` row for the run
so a connector sync renders in `SyncJobList.tsx` with no change to it. Its response is
`{ ok, runId, accepted: { account, positions, orders, deals } }`.

Declared capabilities are `forex`, `cfd`, `orders`, `openOrders`, `executions`, `positions`,
`balances`, `transactions`, `deposits`, `withdrawals`, `fundingPayments`, `instruments`,
`historicalBackfill`, `incrementalSync`, `serverTime`, plus `futures` on MT5
(`descriptor.ts:129-145`). Four absences are decisions rather than gaps: `realtime` (an Edge
Function is request-scoped and cannot hold the subscription half of the round trip), `margin`
(MetaTrader margins the account, not a second wallet), `options` (MT5 has the symbols, no retail
forex broker offers them) and `permissionIntrospection` (there is no longer a credential to
introspect — we hold no vendor token and no password). `HORIZON_DAYS` is 3650, a termination
condition for backfill loops rather than a claim about any broker.

## The three connection states

`isConfigured` is computed from the deployment's environment, so it can only say "this
deployment can offer MT5" — never "this trader's connector is running". The connection card has
to answer the second question, and `deriveDeviceStatus` (`repo/connector.ts:298-310`) answers it
from two columns:

| State                   | Condition                                                                               | What it means to the trader                                                                        |
| ----------------------- | --------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| **Connected**           | heartbeat within `DEVICE_STALE_AFTER_MS` (3 minutes) **and** `terminal_online === true` | Connector running, terminal reachable, data current                                                |
| **MT Terminal Offline** | heartbeat fresh, `terminal_online` false or null                                        | The machine is alive and reporting; MetaTrader is closed or signed out                             |
| **Offline**             | `last_seen_at` stale, null, or unparseable                                              | The connector is not reporting in at all — the PC or VPS is off, asleep, or the program was closed |

The distinction between the last two is the whole reason the connector heartbeats before it
syncs. `service.py:1-10` puts it directly: a trader whose VPS died and a trader who closed MT5
need different instructions, and only the connector can tell those two apart. So
`run_once()` (`:148-197`) attaches first, catches `TerminalUnavailable` as a _state to report_,
sends the heartbeat with `terminal_online=False`, and returns without syncing. A terminal-offline
pass is a successful pass.

Three details worth knowing:

- The status is **derived at read time and never stored.** A stored status would have to be
  written by something at the moment a machine sleeps or loses power, and a machine in that
  state writes nothing. The absence of a heartbeat is the signal, and only a read can notice
  absence. This is also why none of it touches `provider_connection_status`: that enum is about
  the connection, and "the trader shut their laptop" is not a state of a connection.
- **Null is not false.** `connector_devices.terminal_online` is nullable and null means no
  heartbeat has said either way. It resolves to `terminal_offline`, not `connected`, because
  requiring `=== true` fails in the safe direction: the card never claims a terminal is feeding
  data on the strength of a column that was never set. `heartbeat.ts:42` applies the same rule
  at the door — only a literal `true` counts.
- **The window boundary is inclusive.** At exactly `DEVICE_STALE_AFTER_MS` the device is still
  fresh; one millisecond later it is offline.

### Fatal versus retried

`run_forever()` (`service.py:114-146`) has exactly one _revocation_ exit: `DeviceRevoked`,
raised on HTTP 401, returns exit code 2 and stops — retrying would hammer the endpoint forever
with a credential that will never work again. Beyond that, `client.py` sets
`retryable = status >= 500 or status == 429`, so every other 4xx is a non-retryable
`ConnectorError` and also stops the loop, with exit code 1. Retryable failures back off
exponentially from `BACKOFF_BASE_SECONDS = 5.0` to `BACKOFF_CAP_SECONDS = 300.0` with **full**
jitter across the interval — not politeness, but because FortaFlow's own outage is the event
most likely to knock the whole fleet offline at once, and un-jittered backoff would bring it all
back in lockstep. Because 4xx is terminal for a connector, `connector/index.ts:68-80` maps every
transient condition to 5xx or 429 instead: `timeout` 504, `network` 503, `providerDown` 503,
`rateLimit` 429.

`AccountMismatch` is neither: not retried, because retrying cannot fix it, and not fatal,
because the trader may simply be logged into their other account. The heartbeat that already
went out reported the login FortaFlow can show them. `verify()` fails closed — no paired login,
no readable account, a different login, or a different server all refuse the sync, because the
alternative to failing is matching everything, which hands one trader another's data.

## Installing and running it

The trader-facing version of this is `connector/README.md`, written for somebody in a Command
Prompt. In summary:

| Step                     | Command                                               |
| ------------------------ | ----------------------------------------------------- |
| Install                  | `pip install .` from the `connector` folder           |
| Pair (once per computer) | `python -m fortaflow_connector pair --code YOUR-CODE` |
| Run                      | `python -m fortaflow_connector run`                   |
| Check pairing            | `python -m fortaflow_connector run --once`            |

Requirements are a Windows machine that stays on, MT5 installed on that same machine and logged
in, and Python 3.10+ on `PATH`. Optional flags: `--api-url` (defaults to `DEFAULT_API_URL`) and
`--log-level {debug,info,warning,error}` globally; `--label`, `--platform` and `--force` on
`pair`; `--once` on `run`. `--force` is required to re-pair a computer, because the new token
replaces the stored one. `__main__.py:1-6` notes that these names are a published interface to
somebody following printed instructions, so renaming one is a breaking change even though
nothing imports it.

Defaults live in `config.py`: `DEFAULT_SYNC_SECONDS = 60`, `DEFAULT_HEARTBEAT_SECONDS = 60`,
`DEFAULT_HISTORY_DAYS = 30`. All three are local, and none of them can be changed from the
server.

Startup: a `shell:startup` shortcut or a Task Scheduler task set to **"Run only when user is
logged on"**. MT5 needs a logged-in desktop session, so "Run whether user is logged on or not"
would never sync anything.

Uninstalling means revoking the device in the web app, deleting `device.json`, and
`pip uninstall fortaflow-connector`.

## Cost

**There is no per-account fee, and cost no longer scales with connected accounts.** This is
the economic point of the whole rewrite. Under the hosted bridge, an account was a terminal
running in a datacentre and it billed every month whether or not anybody read it — so an account
connected in January and never looked at again cost the same as one synced hourly, abandoned
connections were pure loss, and free-tier users were the expensive ones. Cost was a function of
_accounts_, which is the one axis a growing product cannot afford to pay on.

The connector moves that cost to the trader's own machine, which they were already running.
What remains on FortaFlow's side is Edge Function invocations and database writes — a function
of _activity_, exactly like every exchange provider in this layer.

There is also no quota to model. `RATE_LIMIT` in `descriptor.ts:87-97` declares
`limit: 120, windowMs: 60_000` with `usageHeader: null` and a note saying in as many words that
this is **not** a published quota: the adapter makes no outbound call to a vendor, so there is no
metered budget, no per-call cost and no usage header. The figures exist only because
`ProviderDescriptor` requires a bucket and `budgetsFor()` in `runtime.ts` would stall a limiter on
a zero. No code should read them as a limit. The practical pacing constraint is how often the
connector chooses to read the terminal, which is on the other side of the push and cannot be
scheduled from here.

## `RUN_JOBS_SECRET`

Scheduled, unattended sync ticks authenticate with a **shared secret**, not with a minted user
JWT. The header is `RUN_JOBS_SECRET_HEADER = "x-run-jobs-secret"`
(`integrations/actions/sync.ts:336`) and the value is compared against the `RUN_JOBS_SECRET`
environment variable, read at `integrations/index.ts:164`.

`identifyCaller` (`:184-219`) decides all four cases in one place, before `identify()` is
reached:

| Presented                             | Outcome                                                                                                                                   |
| ------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| A verified secret on `run-jobs`       | The scheduler. Claims jobs **globally**, across tenants                                                                                   |
| A verified secret on any other action | Refused, naming the actions that accept it, so the credential cannot become a general-purpose service-role bypass                         |
| A secret that does not verify         | Refused outright, and never falls through to the user path — that fallback is the vulnerability this shape exists to make unrepresentable |
| No secret                             | `identify()`, which demands a user JWT and claims only that user's jobs                                                                   |

`UNATTENDED_ACTIONS` is `new Set(["run-jobs"])` (`:138`). A rejected credential is refused with
the same message whether or not `RUN_JOBS_SECRET` is set; the unset case is _logged_ by variable
name so an unconfigured deployment is diagnosable without the response becoming an oracle. The
scheduler identity owns no trader and carries an empty user id deliberately, so a future handler
reaching for `caller.userId` resolves to no rows rather than to somebody else's.

There are deliberately **no minted user JWTs for server-to-server work.** Coverage is
`tests/sync/run-jobs-authorization.test.ts`, which also asserts the header is not in the
CORS allow-list and that `RUN_JOBS_SECRET` is read only server-side.

## MT4 is not supported

**Today, FortaFlow syncs MetaTrader 5 only.** The official `MetaTrader5` Python package has no
MT4 support, so there is nothing behind an MT4 pairing:

- `pair.ts:77-83` **rejects** any platform except `mt5` outright, rather than accepting and
  storing it. The reasoning is in the comment: a device row saying `mt4` would authenticate,
  heartbeat and never sync, with nothing in the product able to tell the trader why. The error
  points at CSV import in the meantime.
- The connector's own `SUPPORTED_PLATFORMS` is `("mt5",)` (`connector/fortaflow_connector/adapters/__init__.py:38`),
  and it is the `choices` list for `--platform` (`__main__.py:76`), so nothing FortaFlow ships can
  send anything else.
- `toDeviceRow` narrows `platform` to the literal `"mt5"` rather than reading the column. The
  column is `text` and not an enum on purpose, so adding a platform later is a connector release
  rather than a migration.
- `mt4Module` is **absent from `MODULES`** in `providers/index.ts:57-88` — `mt5Module` at `:70`
  is the only MetaTrader entry — so `providers.get("metatrader4")` answers `notSupported`.
  Registration is that array and nothing else: no decorator, no side-effecting `register()`, no
  directory scan, so "which providers exist" is reviewable in a diff.
- `MT4_DESCRIPTOR` still exists in `descriptor.ts` because the adapter constructs against it and
  the directory's `index.ts` re-exports it. It is a declaration with nothing behind it, and the
  platform differences it records are the specification MT4 support will be rebuilt from.

MT4 returns as a **separate future integration behind the same provider abstraction**. The
preferred approach is a read-only MQL4 expert advisor feeding the same wire format through the
same tables, with statement/CSV import as the fallback. MetaApi stays available as an optional
premium cloud connector for the MT4 case — see the note below.

## Note for readers who remember MetaApi

MetaApi is no longer the mechanism. It is not deleted from the roadmap, though:

**MetaApi remains a possible OPTIONAL future cloud connector.** The case for it is the trader
who will not keep a Windows machine on — a hosted terminal is the only way to sync that account
at all — and the MT4 trader, since MetaApi serves both platforms. If it comes back it comes back
as one provider option among several behind the same abstraction, priced into a premium tier
because the per-account fee is real, and never as the default path. It would not reintroduce
forwarding a broker password for connector-backed accounts, because those accounts never send
one.

State of the tree at the time of writing, so nobody is surprised: `providers/metatrader/` is fully
converted — descriptor, payloads, mappers, `scalars.ts` and `symbols.ts` speak the connector wire
shape, `client.ts` has been deleted outright, and `adapter.ts` is now a push-only adapter that
holds a descriptor, verifies without a credential, and refuses every pull with a sentence saying
the connector already delivered the data. `trades.ts` is salvaged round-turn pairing logic that
nothing calls yet. MT4 is constructible but unregistered.

What is left of MetaApi is outside this directory: `supabase/functions/broker/metaapi.ts` and the
legacy `broker` function still exist, `src/lib/services/brokerService.ts` still reaches for them,
and `.env.example` still documents `METAAPI_TOKEN` and `METAAPI_REGION` while documenting no
`RUN_JOBS_SECRET` at all. Those come out in the removal phase, deliberately in that order — code
first and the secret last, because unsetting the token while a code path can still call MetaApi
would write infrastructure errors into `broker_connections.last_error` on every retry and could
orphan a still-billed hosted account behind a failing delete. Note that `broker/shared.ts` and
`broker/ctrader.ts` are not MetaApi and must survive: cTrader runs through them.

The live ingest path goes through none of it — the connector Edge Function writes `provider_*`
rows directly.

## Failure modes a trader will actually hit

| What happened                                                  | Where it surfaces                                                                  | What FortaFlow says and does                                                                                                                                                      |
| -------------------------------------------------------------- | ---------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| MT5 closed, or open but signed out                             | `attach()` raises `TerminalUnavailable`; heartbeat carries `terminalOnline: false` | Card reads **MT Terminal Offline**. The connector logs "MetaTrader is not available right now", keeps heartbeating and picks up on its own. Not an error and not a retry          |
| The whole machine is off, asleep or the program was closed     | No heartbeat; `last_seen_at` goes stale                                            | Card reads **Offline**. History stays visible and the next sync catches up from where it left off                                                                                 |
| The terminal is signed in to a different account               | `verify()` raises `AccountMismatch`                                                | Refuses to sync and says which login was paired and which was found. Not retried, not fatal — the heartbeat already recorded the login, so the mismatch is visible after the fact |
| Device retired, or the connection disconnected, in the web app | HTTP 401 → `DeviceRevoked`                                                         | The only revocation exit: the loop stops with exit code 2 and tells the trader to pair again                                                                                      |
| Any other 4xx from the endpoint                                | Non-retryable `ConnectorError`                                                     | The loop stops with exit code 1, having logged the server's message. This is why the server maps every transient condition to 5xx or 429                                          |
| FortaFlow down, network out, 500, 429                          | Retryable                                                                          | Exponential backoff, 5s to 300s, fully jittered so the fleet does not return in lockstep                                                                                          |
| Pairing code wrong, expired, already used, or lost the race    | `pair`                                                                             | One indistinguishable message: codes are single-use and expire shortly, generate a new one. Nothing tells a guesser which case they hit                                           |
| Re-pairing a computer that already has a token                 | `pair` without `--force`                                                           | Refused, because the new token would replace the stored one                                                                                                                       |
| A terminal read returns the package's `None`                   | `_rows()`                                                                          | Read as empty for that window **and** a batch note naming the call and `last_error()`, because empty-because-error and empty-because-nothing look identical otherwise             |
| Enum integer the connector does not have a table for           | Any batch containing one                                                           | Forwarded raw with `RAW_ENUM_NOTE` on the batch, rather than silently mislabelled                                                                                                 |
| `python` not recognised                                        | Install                                                                            | Python was installed without "Add Python to PATH"; reinstall with the box ticked                                                                                                  |

## Where things live

| Path                                                                        | Owns                                                                                                          |
| --------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| `connector/fortaflow_connector/mt5_readonly.py`                             | The only permitted `import MetaTrader5`; the 18-name allowlist and its deny-by-default `__getattr__`          |
| `connector/tests/test_readonly.py`                                          | The build gate that greps the whole connector tree for the terminal package and the forbidden trading symbols |
| `connector/fortaflow_connector/client.py`                                   | The outbound-only transport, `KNOWN_RESPONSE_FIELDS`, header redaction, status-to-exception mapping           |
| `connector/fortaflow_connector/service.py`                                  | The loop: heartbeat-then-sync, the three states, jittered backoff, exit codes                                 |
| `connector/fortaflow_connector/adapters/mt5.py`                             | The translator: terminal attributes to wire fields, enum widening, unset-stop handling                        |
| `connector/fortaflow_connector/config.py`, `pairing.py`                     | Non-secret settings versus the device token, and the `device.json` store                                      |
| `connector/fortaflow_connector/__main__.py`                                 | The `pair` / `run` CLI, which is a published interface                                                        |
| `supabase/functions/connector/index.ts`                                     | The three actions and the three invariants; no route returns a command                                        |
| `supabase/functions/connector/pair.ts`                                      | Code-to-token exchange, the four checks, the single `badCode()` message                                       |
| `supabase/functions/connector/heartbeat.ts`                                 | Liveness onto the device row; the constant `{ ok: true }`                                                     |
| `supabase/functions/connector/ingest.ts`, `ingest-map.ts`, `ingest-rows.ts` | Batch to `provider_*` rows, conflict keys, the `provider_sync_jobs` row for the run                           |
| `supabase/functions/integrations/repo/connector.ts`                         | Pairing code generation and TTL, `deriveDeviceStatus`, the device projection that never carries `token_hash`  |
| `supabase/functions/integrations/actions/connections.ts`                    | `connector-pair`, `connector-revoke` and `disconnect`                                                         |
| `supabase/migrations/0012_mt5_connector.sql`                                | `connector_pairings`, `connector_devices`, the promoted MetaTrader columns, RLS, `claim_connector_pairing`    |
| `providers/metatrader/descriptor.ts`                                        | The two descriptors, `kind: "connector"`, capabilities, the trader-facing limitations                         |
| `tests/sql/rls.sql`                                                         | The RLS boundary run, including deny-all on both connector tables                                             |

## Unverified, and stated rather than guessed

Two things in this document are not verifiable from the source and are called out rather than
smoothed over.

- **The pairing panel does not exist yet, though the call to it now does.** `connector/README.md`
  tells the trader to open Settings → Connections → "Connect MetaTrader 5", and `pair.ts` refers
  to the Integrations page. The server actions (`connector-pair`, `connector-revoke`), the
  liveness projection, and the client methods that send them —
  `integrationService.connectorPair()` and `.connectorRevoke()` — are all built and are pinned by
  `tests/architecture/wire-contract.test.ts`. What is missing is the component: no route or panel
  under `src/` calls either method yet, so the location and the wording the connector's own
  documentation promises are still unbuilt. Until that lands, a MetaTrader connection can be
  created but not paired from the web app.
- **The promoted columns are not yet populated.** `0012` §3 adds `stop_loss`, `take_profit`,
  `swap` and `commission` to `provider_positions`, `stop_loss` and `take_profit` to
  `provider_orders`, `magic` and `comment` to `provider_executions`, and `margin_level` to
  `provider_accounts`, and its comment says every one of them "is already synced … and it lands
  in the `raw` jsonb". That is true of `raw`, and the connector does send all of them. But
  `ingest-rows.ts` writes none of those columns: it stores `commission + swap + fee` summed into
  `provider_executions.fee` and leaves the rest inside `raw`. The columns are ready and nothing
  fills them, so a query against them today returns null for every connector-synced row. All
  are nullable with no default, so this is a gap rather than a break.
