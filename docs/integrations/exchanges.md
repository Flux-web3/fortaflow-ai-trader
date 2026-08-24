# Exchange integrations

The five centralised exchanges, in the priority order the specification sets: Binance, Bybit,
OKX, Coinbase Advanced Trade, Kraken Spot. Per provider: the authentication scheme, what a
read-only key actually needs in the exchange's own words, which segments one key reaches, the
rate-limit model, the pagination style, the history horizon, and the limitations worth knowing
before a number goes missing from a dashboard.

MetaTrader is documented separately in `metatrader.md`. The cross-cutting read-only argument is
`decisions.md` §2 and is not restated here.

Every figure below was either read off the provider's own documentation or observed in a live
public response while the adapter was being written. Where neither happened, the line says
**unverified** rather than carrying a plausible number: an invented rate limit produces a ban
and an invented history horizon produces a backfill that reports success with a hole in it.

## 1. Status, honestly

All seven registrations — MT5, MT4, Binance, Bybit, OKX, Coinbase Advanced Trade and Kraken Spot —
are written, exported as a `ProviderModule`, listed in `providers/index.ts` and type-clean under
`check:edge`. The registration gap this section used to record is closed. What is still absent is
everything that would show the code behaves against a real account, which is why the section is
still here. The rest of this document is the design of record for the five exchanges and describes
what is built, not what has been proven against a live venue.

| Provider | Descriptor | `ProviderModule` | In `providers/index.ts` | Notes |
|---|---|---|---|---|
| Binance  | yes (`descriptor.ts`) | `binanceModule` | yes | spot and USD-M futures behind one connection |
| Bybit    | yes (declared inline in `adapter.ts`) | `bybitModule` | yes | one entry for spot, linear and inverse |
| OKX      | yes (`descriptor.ts`) | `okxModule` | yes | unified account; `instType` selects the segment |
| Coinbase | yes (`descriptor.ts`) | `coinbaseModule` | yes | the typecheck errors recorded here previously are fixed |
| Kraken   | yes (`descriptor.ts`) | `krakenModule` | yes | spot and spot-margin only; Kraken Futures is out of reach by design |

Nothing in this table is a capability claim. Being listed in `providers/index.ts` means only that
the sync engine can select the provider; it says nothing about whether the venue has ever answered.
Three things have not happened, and the table above closes none of them:

- **No provider has been exercised against a live venue account from this deployment.** Every figure
  and mapping below was read off provider documentation, observed in a live *public* response, or
  recorded as a fixture. A read-only key has not been handed to any of the five exchanges here.
- **Migration `0008_integrations.sql` has not been applied to the live database.** The local
  migration list carries 0008 and the remote list carries nothing, so there is no
  `provider_credentials` row or sync state to read or write. Until it is applied, no end-to-end run
  against real infrastructure is possible however complete an adapter is.
- **MetaTrader depends on MetaApi**, an external hosted bridge, which needs an account and a token
  this deployment does not provision automatically. See `metatrader.md`.

Test coverage is uneven and worth stating rather than implying. Unit tests cover MetaTrader's deal,
order and position mapping and Binance's mappers and symbol parsing, the latter over recorded
`exchangeInfo` responses, and the sync engine is tested against fake adapters rather than the real
seven. The Bybit, OKX, Coinbase and Kraken adapters are registered and type-clean but have no tests
of their own yet, so their mapping is currently supported by review rather than by execution.

## 2. Where the five genuinely differ

The single most useful table in this document, because the tempting assumption — that five
crypto exchanges with REST APIs are five spellings of the same integration — is wrong in every
column.

| | Binance | Bybit | OKX | Coinbase Advanced | Kraken Spot |
|---|---|---|---|---|---|
| Auth | HMAC-SHA256 **hex** over the query string | HMAC-SHA256 hex over `timestamp+key+recvWindow+payload` | HMAC-SHA256 **base64** over `ts+METHOD+path+body` | **JWT** (ES256/EdDSA) per request, CDP key | HMAC-**SHA512** base64 over `path ++ SHA256(nonce ++ body)` |
| Third secret | no | no | **passphrase** | no (private key is the second) | no |
| Timestamp form | epoch ms | epoch ms | **ISO-8601 with milliseconds** | JWT `nbf`/`exp` seconds | **nonce**, not a clock |
| Private reads | GET | GET | GET | GET | **POST only** — no authenticated GET exists |
| Hosts per connection | **three** | one | one | one | one |
| Rate-limit unit | **weight per minute** | requests per second, per endpoint | requests per 2s, per endpoint | requests per hour, per key | **decaying counter**, per key tier |
| Usage feedback | `X-MBX-USED-WEIGHT-1M` | `x-bapi-limit-status` | none published | none published | none published |
| Pagination | `fromId` / time window | opaque `nextPageCursor` | `after` on the last id | opaque `cursor` | numeric `ofs` offset |
| History horizon | unverified (see §3) | 730 days | 90 days | 730 days (budget, not a limit) | see §7 |
| Instrument id | `BTCUSDT`, no delimiter | `BTCUSDT` + a `category` | `BTC-USD-SWAP`, composed | `BTC-USD` product id | `XXBTZUSD`, X/Z-prefixed |

## 3. Binance

**Files:** `providers/binance/{sign,symbols,payloads,map,client,descriptor,adapter,index}.ts`.
**Status:** complete and registered as `binanceModule`. `map.ts` and `symbols.ts` have unit tests,
the latter over recorded `exchangeInfo` responses; not yet run against a live account.

### Authentication

HMAC-SHA256, lower-case hex, over the query string exactly as sent, with the digest appended as
a final `signature` parameter. The key travels in an `X-MBX-APIKEY` header and is never part of
the hash. Every signed request also carries `timestamp` and, optionally, `recvWindow` — capped
at 60000 ms, which the documentation states outright and `sign.ts` clamps to.

The reason `sign.ts` builds the canonical string itself and hands it over inside `url` rather
than through the transport's `query` bag is that Binance verifies the literal bytes it received.
A transport that re-encoded or reordered the bag would produce a request that does not match the
signature, and Binance's answer to that (`-1022`) reads like a broken HMAC.

### What a read-only key needs

In Binance's own wording, from the API Management page:

- **Enable Reading** — required. Without it there is nothing to read.
- **Enable Futures** — required *only* to read USD-M or COIN-M. This is the awkward one:
  Binance publishes no read-only futures permission, and the same tick that allows a futures
  read also allows placing futures orders. A key without it is refused with `-2015` on every
  `/fapi` and `/dapi` call. So a trader who wants futures P&L in FortaFlow must grant a
  permission FortaFlow will never use, and the connect UI says so in those terms rather than
  advising them to remove it and breaking their sync.
- **Enable Withdrawals** — never needed. `verify()` warns loudly on a key that has it.
- **Permits Universal Transfer** — never needed.

Permissions are introspected from `GET /sapi/v1/account/apiRestrictions`, which reports the
flags for the *key*: `enableReading`, `enableSpotAndMarginTrading`, `enableMargin`,
`enableFutures`, `enableVanillaOptions`, `enablePortfolioMarginTrading`, `enableFixApiTrade`,
`enableWithdrawals`, `enableInternalTransfer`, `permitsUniversalTransfer`, `ipRestrict`.

Two traps, both handled in `map.ts`:

- `GET /api/v3/account` also returns `canTrade` and `canWithdraw`. Those describe the
  **account**, not the key, and are true for most funded Binance accounts. Reading them as key
  permissions raises a withdrawal warning on a correctly scoped read-only key, which teaches the
  trader to ignore the warning that matters.
- `/sapi/v1` does not exist on the spot testnet, so introspection degrades to
  `introspected: false` there rather than failing the connection.

An `ipRestrict` key is also warned about: syncs run from Supabase's edge network, whose egress
addresses vary, so an IP allow-list breaks the sync in a way that looks like an auth failure.

### Segments — one key, three hosts

| Segment | Host | Paths | Account `externalId` |
|---|---|---|---|
| Spot + wallet | `api.binance.com` | `/api/v3`, `/sapi/v1` | `spot` |
| USD-M futures | `fapi.binance.com` | `/fapi/v1`, `/fapi/v3` | `usdm` |
| COIN-M futures | `dapi.binance.com` | `/dapi/v1` | `coinm` |

One credential reads all three, so a Binance connection is one credential and three accounts.
The external ids are synthesised constants and must never change: they are half of the key the
account row is upserted on. Testnet is supported and uses three different hosts —
`testnet.binance.vision` for spot, `testnet.binancefuture.com` for both futures surfaces, all
three confirmed answering `/time` on 2026-08-22.

### Rate limits

Weight per minute, not requests per minute, and the budget differs per host. Read from the live
`rateLimits` array of each host's `exchangeInfo` rather than from memory:

| Host | `REQUEST_WEIGHT` | Window |
|---|---|---|
| `api.binance.com` | 6000 | 1 minute |
| `fapi.binance.com` | 2400 | 1 minute |
| `dapi.binance.com` | 2400 | 1 minute |

Endpoints cost between 1 and 40 weight, and the same endpoint can cost differently depending on
its parameters — `myTrades` is documented at **20 without `orderId` and 5 with it**. Counting
requests instead of weight is therefore either needlessly slow or a ban: `descriptor.rateLimit`
uses the `"weight"` style for exactly this reason.

Feedback is available and is used. Every response carries
`X-MBX-USED-WEIGHT-(intervalNum)(intervalLetter)` — `x-mbx-used-weight-1m` in practice — which is
Binance's own running total for the IP across all limiters. Feeding it back to the limiter is
what stops a second concurrent job on the same key from being invisible to us.

Three failure statuses, which mean different things:

- **429** — the limit was breached. Back off.
- **418** — the IP is already banned for repeatedly ignoring a 429. Bans scale from two minutes
  upwards, so the retry floor is much higher than for a 429.
- **403** — the Web Application Firewall, *not* a permission problem. Binance's own
  documentation says so, and it also warns that SQL-like keywords in a request can trigger it.
  Mapping 403 to a permission error would send the trader to edit key settings that were never
  the cause, so `client.ts` maps it to a rate-limit wait instead.

### Endpoints read

Every path below was confirmed to exist by an unauthenticated GET before any code was written
against it: a path that exists answers `-2014` (bad key format) or `-1102` (missing parameter)
because the router reached its handler, and a path that does not answers `404`. Re-confirmed on
2026-08-23. No mutating endpoint was probed, called or implemented.

| Purpose | Method | Path | Weight |
|---|---|---|---|
| Server clock | GET | `/api/v3/time`, `/fapi/v1/time`, `/dapi/v1/time` | 1 |
| Instruments | GET | `/api/v3/exchangeInfo` | 20 |
| Instruments | GET | `/fapi/v1/exchangeInfo`, `/dapi/v1/exchangeInfo` | 1 |
| Key permissions | GET | `/sapi/v1/account/apiRestrictions` | unverified |
| Spot balances | GET | `/api/v3/account` | 20 |
| Spot fills | GET | `/api/v3/myTrades` | 20; 5 with `orderId` |
| Spot order history | GET | `/api/v3/allOrders` | 20 |
| Spot working orders | GET | `/api/v3/openOrders` | 6 per symbol; 80 for all |
| Deposits | GET | `/sapi/v1/capital/deposit/hisrec` | unverified |
| Withdrawals | GET | `/sapi/v1/capital/withdraw/history` | unverified |
| USD-M account | GET | `/fapi/v3/account` | 5 |
| USD-M balances | GET | `/fapi/v3/balance` | 5 |
| USD-M positions | GET | `/fapi/v3/positionRisk` | 5 |
| Leverage & margin mode | GET | `/fapi/v1/symbolConfig` | 5 |
| USD-M fills | GET | `/fapi/v1/userTrades` | 5 |
| USD-M order history | GET | `/fapi/v1/allOrders` | 5 |
| USD-M working orders | GET | `/fapi/v1/openOrders` | 1 per symbol; 40 for all |
| USD-M income ledger | GET | `/fapi/v1/income` | 30 |
| COIN-M account | GET | `/dapi/v1/account` | 5 |
| COIN-M balances | GET | `/dapi/v1/balance` | 1 |
| COIN-M positions | GET | `/dapi/v1/positionRisk` | 1 |
| COIN-M fills | GET | `/dapi/v1/userTrades` | 20 per symbol; 40 per pair |
| COIN-M order history | GET | `/dapi/v1/allOrders` | 20 per symbol; 40 per pair |
| COIN-M income ledger | GET | `/dapi/v1/income` | 20 |

Spot weights are quoted from `binance/binance-spot-api-docs/rest-api.md`; futures weights from
the docstrings of Binance's own generated SDK (`binance/binance-connector-python`, produced from
their OpenAPI specs), which is the machine-readable substitute for a documentation site that
returns an empty body to anything without a JavaScript engine.

Note how little the two futures surfaces agree, despite looking identical: COIN-M prices
`balance` and `positionRisk` at **1** where USD-M charges **5**, and prices a fill page at **20
per symbol or 40 per pair** where USD-M charges a flat **5**. The SDK also records that COIN-M
moves to a flat 5 "after CM migration", so these figures are worth re-reading rather than
trusting indefinitely. Assuming one weight table for both hosts would over-spend a COIN-M budget
that is already the smaller of the two.

**Unverified:** the weights of `/sapi/v1/account/apiRestrictions` and `/sapi/v1/capital/*`, and
the weight of `/dapi/v1/openOrders` — the SDK records `null` for the last of these, meaning
Binance does not publish it. The limiter prices all four conservatively rather than guessing.

### Pagination

`idAfter`, with a time window as the outer loop. Both halves matter, and they cannot be combined
freely:

- **Spot fills** — `fromId` returns trades with `id >= fromId`; `limit` defaults to 500 and caps
  at 1000. `symbol` is **mandatory**: an omitted symbol answers `-1102`, confirmed live. So spot
  history is walked per symbol, and the symbol list comes from the instrument table.
- **Spot order history** — `orderId` plays the same role as `fromId`.
- **Time-bounded spot reads** — `startTime`/`endTime` on both `/api/v3/myTrades` and
  `/api/v3/allOrders` may span **at most 24 hours**. A backfill that assumed a month per request
  would be refused on every call.
- **Futures fills** — `fromId` again, but `fromId` **cannot be sent together with** `startTime`
  or `endTime`, and a time-bounded request may span **at most 7 days**. The two pagination modes
  are mutually exclusive, which is why the cursor carries a window as well as an id.
- **Futures income** — no id cursor at all. It pages on `page` + `limit` within a window of at
  most 7 days.

### History horizon

There is no single figure, which is the point. Binance's retention differs per surface and per
entity, and every one of these is quoted from its own documentation:

| Read | Window per request | Retention |
|---|---|---|
| Spot fills, spot orders | 24 hours | not documented — **unverified** |
| USD-M fills | 7 days | "Only support querying trade in the past 6 months" |
| USD-M / COIN-M orders | 7 days | 90 days; and cancelled or expired orders with no fill disappear after **3 days** |
| USD-M income ledger | 7 days | "Income history only contains data for the last three months" |
| COIN-M fills | 7 days | not documented — **unverified** |
| COIN-M income ledger | 7 days | not documented — **unverified** |
| Deposits, withdrawals | **unverified** | **unverified** |

The 3-day rule on unfilled cancelled orders is the one that surprises people: a trader's
cancelled-order history is genuinely unrecoverable after three days, so a first sync is the only
chance to capture it and no later backfill can repair the gap.

`descriptor.historyHorizonDays` is therefore **not yet set**. The defensible value is 90 — the
tightest documented retention among the reads a complete P&L needs — and it should be written
down as that with the per-entity table above as its justification, not as 730 because another
exchange offers 730.

### Quirks that made the mapping non-obvious

Each of these was found by reading a live payload, and each one would have produced a wrong
number rather than an error.

**Symbols.** `BTCUSDT` exists on spot *and* on USD-M and does not mean the same thing. A symbol
table keyed by symbol alone silently overwrote the spot pair with the perpetual, which would have
filed every spot BTC fill as a perp with a settle asset it does not have. The table is keyed
`${segment}:${symbol}` and `parse()` requires the segment with no default, so a caller that does
not know cannot get a wrong answer. A test asserting the table's size is what exposed it.

**Precision.** Spot precision must come from the `PRICE_FILTER.tickSize` and `LOT_SIZE.stepSize`
filters, not from `quotePrecision`/`baseAssetPrecision` — the latter are 8 on BTCUSDT while the
real tick is 0.01. USD-M gives `pricePrecision`/`quantityPrecision` directly. COIN-M reports
`contractStatus` where the other two report `status`, and is the only surface with a meaningful
`contractSize`.

**A perpetual is dated 2100.** Perpetuals carry `deliveryDate: 4133404800000`. Treated as an
expiry it renders as a contract expiring in 2100; treated as absent it is correct.

**Fills.** Spot fills have no `side` field at all — only `isBuyer` — and carry no realised P&L.
Futures fills spell the maker flag `maker`; spot spells it `isMaker`. `cummulativeQuoteQty`
(Binance's own typo, on the wire) can come back negative, which means "not available" rather than
a negative notional.

**Positions.** `/fapi/v3/positionRisk` no longer returns `leverage` or `marginType`; they moved
to `/fapi/v1/symbolConfig`, so USD-M positions need a second call. `/dapi/v1/positionRisk` still
carries both inline. Absent leverage is mapped to `null`, never to `1` — a fabricated 1 would
understate the risk on a 20x position, and that is a number a trader would act on. The margin
mode arrives as `CROSSED` from `symbolConfig` and `cross` from COIN-M, so the comparison is
case-insensitive against both. In one-way mode `positionSide` is `BOTH` and the direction exists
only in the sign of `positionAmt`.

**Signs.** `commission` is unsigned and must be negated to become a cost. `income` is *already*
signed. Applying the same negation to both is how every funding payment in a ledger ends up
backwards while the total still looks plausible.

**Ledger identity.** `tranId` is documented as unique only *within* an income type, so the
`COMMISSION` and `REALIZED_PNL` rows of one fill can share it. The external id is
`${incomeType}-${tranId}`. `DELIVERED_SETTELMENT` is spelled exactly that way on the wire and
correcting the typo would mean the case never matches.

**COIN-M has no account totals.** `/dapi/v1/account` publishes no `total*` fields at all, because
BTC and ETH cannot be added. USD-M can and does, since everything on it is valued in USD. So
`fetchAccountSnapshot` is meaningful for USD-M only; spot and COIN-M report balances per asset
and no snapshot, rather than a snapshot full of nulls or an invented base currency.

**Timestamps.** Deposit `insertTime` is epoch milliseconds. Withdrawal `applyTime` and
`completeTime` are strings shaped `2019-10-12 11:12:02` with no timezone marker, which V8 parses
as *local* time — an hour or more of silent drift depending on where the function runs. They are
rewritten to `…T…Z` before parsing.

**Withdrawal fees are extra.** `transactionFee` is charged on top of `amount`, so the balance
moved by the sum of the two; recording only `amount` leaves the ledger permanently short.

## 4. Bybit

**Files:** `providers/bybit/{sign,symbols,client,map,adapter}.ts`. **Status:** complete and
registered as `bybitModule`; the descriptor is declared inline in `adapter.ts` rather than in a
`descriptor.ts` of its own. No tests of its own yet, and not run against a live account. Facts below
are as its owner declared and verified them.

### Authentication

HMAC-SHA256, lower-case hex, over `timestamp + apiKey + recvWindow + queryString` for a GET (and
the JSON body in place of the query string for a POST). Four `X-BAPI-*` headers carry it:
`X-BAPI-API-KEY`, `X-BAPI-TIMESTAMP`, `X-BAPI-RECV-WINDOW`, `X-BAPI-SIGN`. The secret itself is
never a header value.

The timestamp rule is asymmetric and worth knowing: Bybit accepts
`server_time - recv_window <= timestamp < server_time + 1000`. `recvWindow` buys tolerance only
for a request that arrives *late* — a timestamp more than one second in Bybit's future is rejected
whatever the window says.

### What a read-only key needs

Bybit groups permissions, and its own `/v5/user/query-api` reports the group names back, so the
connect help text and the introspection agree by construction. The declared
`auth.requiredScopes` are **Read-only**, **ContractTrade**, **Spot** and **Wallet**. `Withdraw`
lives inside the Wallet group, is never needed, and a key that carries it is refused by
`verify()` rather than merely warned about.

### One connection, four accounts

Unlike Binance, everything is one host. The split is in the *account list*: a `unified` wallet
account carrying the balance, ledger, funding and permission capabilities, plus one account per
V5 `category` — **spot**, **linear** and **inverse** — carrying the instrument, order and fill
capabilities. Per-account `capabilities` is what keeps that honest: the wallet account does not
claim executions and the category accounts do not claim balances.

`category` is a request parameter rather than a hostname, and the three payloads it returns are
genuinely different shapes — the quantity-step field is named differently per category, and
`contractSize` is published for none of them.

### Rate limits, pagination, horizon

Requests per second per UID, priced per endpoint: **50/s** for executions, orders, positions and
wallet balance, **25/s** for the transaction log. The descriptor declares the tighter 25/s because
`LimiterLike` is one budget. A separate **600 requests per 5 seconds per IP** limit exists and
answers with HTTP 403 rather than a `retCode`. Usage feedback is available in
`x-bapi-limit-status`.

Pagination is an opaque `nextPageCursor`, wrapped in a composite cursor (`windowEndMs|pageCursor`)
because each request may span at most **7 days** while the history reaches **730 days** — so a
backfill of an old account walks backwards in weekly steps across several runs.

### Declared absent

Options (`instId`-style option symbols need their own parser and were not confirmed), deposits and
withdrawals (reading them needs the Wallet group that also contains Withdraw — a worse trade than
not having the list), margin as a separate account, and realtime. Positions carry no margin mode
because Bybit no longer reports one. Fills come from the execution history and deliberately not
from the wallet ledger, which reports the same trades a second time.

## 5. OKX

**Files:** `providers/okx/{sign,symbols,payloads,endpoints,errors,client,descriptor,adapter,index}.ts`
and `map/`.
**Status:** complete and registered as `okxModule`. No tests of its own yet, and not run against a
live account.

### Authentication

HMAC-SHA256 over `timestamp + METHOD + requestPath + body`, **base64** — not hex — carried in
`OK-ACCESS-KEY`, `OK-ACCESS-SIGN`, `OK-ACCESS-TIMESTAMP` and `OK-ACCESS-PASSPHRASE`. Three
differences from Binance, each of which fails silently rather than loudly:

- The digest is base64. A hex digest type-checks and is rejected with `50113 Invalid Sign`.
- There is a **third credential**. The passphrase is chosen by the trader when the key is created,
  is not derivable from the key or secret, is a secret in its own right, and travels as a plain
  header rather than inside the hash. Omitting it yields `50105`, which reads like a signing bug.
- The timestamp is an **ISO-8601 instant with milliseconds** (`2020-12-08T09:08:57.715Z`), not
  epoch milliseconds. Sending epoch ms fails the 30-second window on every request, forever.

The query string is part of the signed `requestPath` — OKX's documentation is explicit that "GET
request parameters are counted as requestpath, not body" — so `sign.ts` returns a URL with the
query already appended, for the same reason Binance's does.

### What a read-only key needs

OKX attaches one permission level to a key: **Read**, **Trade** or **Withdraw**. Only Read is
needed. `GET /api/v5/account/config` reports the key's own `perm` string (`read_only`, `trade`,
`withdraw`, comma-separated), so introspection is exact rather than inferred.

### One account, identified by `uid`

`externalId` is OKX's `uid` and must stay that way. `acctLv` describes the trading mode, and
`acctLv: "1"` (Simple mode) has no positions at all — which the account mapper surfaces as a
limitation rather than letting `fetchPositions` return an empty list that looks like "flat".

### Instrument ids are composed, and the obvious read is wrong

`BTC-USDT` is hyphen-delimited, so it looks splittable without a lookup. That is the trap.
Confirmed against the live public instruments endpoint:

| `instType` | `instId` | `baseCcy` | `quoteCcy` | `settleCcy` |
|---|---|---|---|---|
| SPOT | `BTC-AUD` | `BTC` | `AUD` | `""` |
| MARGIN | `BTC-USDT` | `BTC` | `USDT` | `""` |
| SWAP | `BTC-USD-SWAP` | `""` | `""` | `BTC` |
| FUTURES | `BTC-USD-260828` | `""` | `""` | `BTC` |

On SWAP and FUTURES both `baseCcy` and `quoteCcy` are **empty strings**; the pair lives in `uly`
and `instFamily`. An adapter that trusted `baseCcy` would file every derivative under a nameless
market. `ctType` (`inverse` vs `linear`) is real money rather than a label: `BTC-USD-SWAP` is
inverse, one contract is worth 100 *USD* and it settles in BTC.

### Rate limits, pagination, horizon

Per endpoint, per 2 seconds — not one account-wide budget. `orders-pending` allows 60 per 2s while
`bills-archive` allows 5, so the endpoint table prices everything relative to the tightest
endpoint a backfill leans on (10 per 2s: balance, positions, `fills-history`) as
`cost = ceil(10 / itsOwn2sLimit)`. There is **no usage header** — the V5 REST documentation
publishes neither `X-RateLimit-Remaining` nor `Retry-After` — so `usageHeader` is `null` as a
confirmed fact, and back-off is driven by error code `50011` instead.

Pagination is `after`, carrying the last id seen (`billId` on fills and bills, `ordId` on orders),
with a page limit of 100. The history horizon is **90 days**: `fills-history` is documented as the
last 3 months and is the binding constraint, since an order without its fills cannot produce a P&L.

Endpoints confirmed to exist by an unauthenticated probe (`50103` where the handler was reached,
router `404` where it was not): `/api/v5/public/time`, `/api/v5/public/instruments`,
`/api/v5/account/config`, `/api/v5/account/balance`, `/api/v5/account/positions`,
`/api/v5/trade/orders-pending`, `/api/v5/trade/orders-history-archive`,
`/api/v5/trade/fills-history`, `/api/v5/account/bills-archive`, `/api/v5/asset/deposit-history`,
`/api/v5/asset/withdrawal-history`. Options are declared absent: an option `instId`
(`BTC-USD-260828-100000-C`) carries a strike and a leg that `SymbolParts` has no field for, and
mapping them would lose information rather than normalise it.

## 6. Coinbase Advanced Trade

**Files:** `providers/coinbase/{jwt,client,descriptor,adapter,index,payloads,scalars,symbols}.ts` and `map/`.
**Status:** complete and registered as `coinbaseModule`; the typecheck errors recorded here
previously are fixed and `check:edge` is clean. No tests of its own yet, and not run against a live
account.

### Authentication — the only non-HMAC exchange of the five

A **JWT per request**, signed with a CDP (Coinbase Developer Platform) key, not an HMAC over the
request. The trader supplies two fields: a key id (a plain UUID, or the longer
`organizations/…/apiKeys/…` form) and a private key. The private key arrives in one of three
shapes and the algorithm follows from the shape rather than from a setting:

- PEM armour (`-----BEGIN EC PRIVATE KEY-----`, SEC1) → ECDSA P-256, JWS `ES256`
- base64, 64 bytes → Ed25519 seed and public key, JWS `EdDSA`
- base64, 32 bytes → Ed25519 seed alone, wrapped as PKCS#8

Coinbase now recommends Ed25519 and older keys were issued as ECDSA P-256, so both must work
indefinitely. The most common connect failure is pasting only the middle of a PEM without the
BEGIN and END lines, which is why the field help says so explicitly.

### What a read-only key needs

**View** permission only. Coinbase reports the key's scopes from
`GET /api/v3/brokerage/key_permissions`, so this is introspected rather than assumed.

### Portfolios, not a flat account

A CDP key is **scoped to the portfolio it was created under**. A trader with several portfolios
may therefore need one connection per portfolio, and each portfolio the key can see is synced as
its own account. This is the structural difference from Binance: there, one key reaches three
product surfaces; here, one key may not even reach all of the trader's own balances.

### Rate limits, pagination, horizon

**10,000 requests per hour per API key**, which is what Coinbase documents. The descriptor encodes
it as 166 per minute — the same sustained rate with a bounded burst, because the limiter is a
token bucket whose capacity is its window and `10000/hour` would authorise an opening burst of ten
thousand requests. Coinbase also applies an undocumented per-second throttle that such a burst
would trip. **No usage header is published**, so a local count plus `penalise()` on a 429 is all
there is.

Pagination is an opaque `cursor`. The horizon is 730 days, and it is a *budget rather than a
boundary*: Coinbase documents no retention limit on `/orders/historical/fills` and its window
parameters accept any range, so this is how much history a first backfill is worth spending, not
what the API allows. The cursor is durable, so a trader who needs more can be given more without
a schema change.

Endpoints used: `/api/v3/brokerage/time`, `/key_permissions`, `/portfolios`, `/accounts`,
`/orders/historical/batch`, `/orders/historical/fills`, `/market/products`.

### Declared absent

- **Transactions entirely** — deposits, withdrawals and transfers are not in the Advanced Trade
  API at all; they live in the separate Coinbase App v2 API. So a Coinbase balance will not always
  reconcile against fills alone, and that is stated as a limitation rather than hidden.
- **Funding payments** on perpetuals are not exposed as a readable ledger, so funding cost is
  missing from perpetual realised P&L.
- **No sandbox** exists for Advanced Trade. Every connection is against live data, which is
  acceptable here only because every call is a read.
- Coinbase is moving its international derivatives (INTX) product to a Deribit-powered gateway
  during 2026 and has marked the existing INTX endpoints deprecated, so perpetual positions are
  read from the portfolio breakdown instead and futures coverage is best-effort.

## 7. Kraken Spot

**Files:** `providers/kraken/{sign,symbols,scalars,errors,client,descriptor,adapter,index}.ts` and
`map/`. **Status:** complete and registered as `krakenModule`, so the engine can select it. No tests
of its own yet, and not run against a live account.

### Authentication

HMAC-**SHA512**, base64, over `uriPath ++ SHA256(nonce ++ postBody)`. Four traps, each producing
the same opaque `EAPI:Invalid key`:

- The secret is base64 and must be **decoded to bytes** before it keys the HMAC. Its ASCII form
  produces a wrong-but-well-formed signature.
- `uriPath` is the part starting at `/0/private`, not the whole URL.
- The nonce takes the place of a timestamp: it must never repeat and must increase.
- The body is hashed as sent, so the form must be signed byte for byte.

### The one that looks like a violation and is not

Kraken has **no authenticated GET**. Every private endpoint is declared `post:` in Kraken's own
OpenAPI document (`docs.kraken.com/openapi/spot-rest.yaml`, servers `https://api.kraken.com/0`),
including the purely informational ones: Balance, BalanceEx, TradeBalance, OpenOrders,
ClosedOrders, TradesHistory, Ledgers, OpenPositions. The verb is Kraken's transport requirement —
the nonce and the filters travel in the body, and the nonce is what makes the signature
replay-proof. None of those calls changes state.

So a reviewer grepping this provider for the mutating verb will find it, and that is correct. The
full argument, and why the architecture test's line-level check is still the right check, is
`decisions.md` §2. What is deliberately absent and must stay absent is the set of endpoints that
*do* change state: AddOrder, AddOrderBatch, AmendOrder, EditOrder, CancelOrder, CancelAll,
CancelAllOrdersAfter, Withdraw, WithdrawCancel, WalletTransfer, Earn/Allocate, Earn/Deallocate and
the subaccount transfer endpoints.

### What a read-only key needs

Exactly four query permissions, in Kraken's own words: **Query Funds**, **Query Open Orders &
Trades**, **Query Closed Orders & Trades**, **Query Ledger Entries**. Never "Create & modify
orders", never "Cancel/close orders", never "Withdraw funds", never "Deposit funds". Kraken exposes
no endpoint that reports a key's permissions, so this cannot be introspected — the key's rights are
discovered only by a call failing, which is a real gap and not a shortcut.

### Rate limits — a decaying counter, not a window

Kraken does not meter by requests per window. It keeps a **decaying counter per API key**: each
call adds its cost, the counter drains continuously, and a call that would push it past the tier
maximum is refused with `EAPI:Rate limit exceeded`. The documented tiers are **Starter 15 max /
−0.33 per second**, **Intermediate 20 / −0.5**, **Pro 20 / −1**, and costs are not uniform —
"Ledger/trade history calls increase the counter by 2. All other API calls increase this counter
by 1."

Nothing in the API reports which tier a key belongs to: there is no endpoint for it and no header
carrying it. The limiter is therefore pinned to **Starter**, the slowest tier, because a limiter
configured for Pro against a Starter key breaches continuously. The descriptor expresses the
counter as `limit: 15` over `windowMs: 45_000`, which is the same sustained rate as −0.33/s, and
`usageHeader` is `null` as a confirmed absence.

### Pagination, horizon, symbols

Pagination is a numeric **offset** (`ofs`) — the only one of the five that is neither a cursor nor
an id. `historyHorizonDays` is **3650**, and that is explicitly a practical bound rather than a
quoted one: Kraken publishes no cut-off for trade or ledger history, `TradesHistory` and `Ledgers`
page backwards through everything an account holds, and a number too small would silently truncate
a long-lived account.

Assets carry Kraken's legacy internal codes — `XXBT`, `ZUSD`, pairs as `XXBTZUSD` — where the `X`
and `Z` prefixes follow the ISO 4217 convention for non-country codes. The prefixed assets have to
be enumerated, because Kraken also issues assets that simply begin with `X` or `Z` and carry no
prefix at all (`XAUT`), and it is still applying the convention to new fiat.

## 8. Capabilities, and what is deliberately absent

An absent capability is a feature; an invented one is a sync that reports success and writes
nothing. Every column below is now read off a descriptor that exists, Binance and OKX included; a
declared capability still means the descriptor claims it, not that a live account has answered.

| Capability | Binance | Bybit | OKX | Coinbase | Kraken |
|---|---|---|---|---|---|
| `spot` | yes | yes | yes | yes | yes |
| `margin` | no | no | yes | no | yes (leveraged spot) |
| `futures` | yes | yes | yes | yes (best-effort) | **no** |
| `options` | no | no | no | no | no |
| `orders`, `openOrders`, `executions` | yes | yes | yes | yes | yes |
| `positions` | yes | yes | yes | yes | yes |
| `balances` | yes | yes | yes | yes | yes |
| `transactions` | yes | yes | yes | **no** | yes |
| `deposits`, `withdrawals` | yes | **no** | yes | **no** | yes (no network or txid) |
| `fundingPayments` | yes | yes | yes | **no** | no |
| `instruments` | yes | yes | yes | yes | yes |
| `serverTime` | yes | yes | yes | yes | yes |
| `permissionIntrospection` | yes | yes | yes | yes | **no** |
| `realtime` | no | no | no | no | no |

The five most consequential absences, each for a different reason:

- **Coinbase has no transaction history at all** in the Advanced Trade API. It is in a different
  product's API, so a Coinbase balance may not reconcile against fills alone.
- **Bybit's deposits and withdrawals are refused on purpose.** Reading them needs the Wallet
  permission group, which also contains Withdraw. Asking a trader to grant that in order to display
  a deposit list is a worse trade than not having the list.
- **Kraken cannot introspect a key.** Every other exchange here can be asked whether a key may
  trade or withdraw, and FortaFlow refuses the dangerous ones. On Kraken it cannot prove the key
  could not — so the connect text asks for the four query permissions by name instead.
- **Kraken Futures is a different exchange** with its own keys. A Spot key cannot read it, so
  futures positions and fills do not appear at all; only leveraged spot does, as margin positions.
- **Nobody does options**, and each declined for the same honest reason: an option symbol carries a
  strike and a call/put leg that `SymbolParts` has no field for, so mapping it would lose
  information rather than normalise it.

## 9. Unverified, and what closes each gap

Everything below is marked unverified above and is listed here so it is not mistaken for a
finished figure:

| Gap | How to close it |
|---|---|
| Binance spot fill and order **retention** | Not stated in `binance-spot-api-docs/rest-api.md`; only the 24-hour window cap is. Needs the wallet/spot documentation site or a live read against a long-lived account. |
| Binance COIN-M fill and income retention | Absent from the COIN-M SDK docstrings where USD-M states 6 months and 3 months. |
| Binance deposit/withdrawal window and retention | `developers.binance.com` returns an empty body to a non-JavaScript client and `WebFetch` to it is now blocked from this environment, so the commonly cited 90-day window could not be re-confirmed and is not written down. |
| Weights of `/sapi/v1/*`, `/dapi/v1/openOrders` | The SDK records `null` for the COIN-M one, meaning Binance publishes none. |
| Coinbase per-second throttle | Documented nowhere; inferred from the 10,000/hour figure and encoded as a 166/minute bucket. |
| Kraken tier | No endpoint or header reports it. Pinned to Starter, which is the safe direction. |

## 10. Before any of this is reachable

Every provider here now has the three things it needs: a `ProviderDescriptor`, a `ProviderModule`
(`{ descriptor, create }`), and an entry in `providers/index.ts`. The sync engine can select all
five exchanges, and MT4 and MT5 alongside them.

Two things still stand between that and a trader seeing a number. Migration
`0008_integrations.sql` has not been applied to the live database — the local migration list carries
it and the remote carries nothing — so there is nowhere to store a credential or a sync cursor. And
no key for any of these venues has been handed to this deployment, so no adapter here has had a live
account answer it. Registration makes a provider selectable; it does not make it proven.








