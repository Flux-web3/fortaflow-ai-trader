# FortaFlow MVP — implementation map

Written before implementing, as the master build prompt's §1 requires. Every claim
below was verified by reading the code, running the deployed function, or querying
the provider. Where something could not be verified it says so.

The map's purpose is to answer one question: **what stands between the repo as it
is today and a trader completing the §2 flow end-to-end, twice — once on BTCUSDT
and once on EURUSD — with no developer intervention?**

---

## 0. Two conflicts with the build prompt, decided up front

**§5 names Next.js. This repo is TanStack Start.** Keeping TanStack. The router,
SSR, route tree and every one of ~40 route files are built on it; a framework port
would consume the entire MVP budget and deliver nothing a trader can see. The spec's
intent — typed routes, SSR, file-based routing, server-side secret handling — is
already satisfied. Recording it as a deliberate deviation, not an oversight.

**§45 defers MT4/MT5 account connection. A second workstream is actively building
it**, along with five exchange integrations (`supabase/functions/integrations/**`,
`src/components/integrations/**`, migration `0008`). That work is out of this map's
scope and its files are not touched here. The MVP flow below does not depend on it,
which is the property that matters: the §2 flow must complete without a broker
connected.

---

## 1. Where the product actually is

The honest summary: **the backtest is real, and the way in and out of it is not.**

`src/lib/backtest/` is 2,263 lines of genuine simulation — next-bar-open fills,
pessimistic same-bar stop resolution, per-instrument costs, session filters,
daily-loss blocks, R-multiples, Sharpe/Sortino/Calmar, and a provenance panel that
tells the trader which of their rules it could not measure. It replaced a function
that called `Math.random()`. It is the strongest part of the codebase.

What surrounds it does not yet let a trader use it:

| §2 flow step | State |
|---|---|
| Sign up | Works. Supabase Auth, OTP email verification |
| Select crypto/forex → instrument → timeframe | Works |
| View historical data | **Blocked** — no price chart exists anywhere in the app |
| Build a strategy | **Blocked** — no condition builder; a textarea and a read-only tree |
| Configure risk & execution | Partial — risk yes, execution costs are display-only |
| Run a backtest | Works, on the main thread |
| See trades on the chart | **Blocked** — no chart, and the engine discards the bars |
| Equity curve / drawdown / metrics | Works |
| Review the trade list | Partial — 7 of 11 columns; 4 missing at the type level |
| Save / modify / new version / re-run | Works mechanically, **corrupts history** — see §2 |
| Compare versions | Works, run-centric; no entry point from a strategy |

Three of eleven steps are hard-blocked. One silently damages past results.

---

## 2. The one defect that must be fixed before anything else

**Editing a strategy rewrites the rules of every backtest already run against it.**

- `strategy_versions` (migration `0001:96`) stores `version`, `change_summary` and
  two metric snapshots. It stores **no strategy definition**. No migration 0002–0007
  adds one.
- `strategyService.saveVersion` (`:232`) `UPDATE`s `strategies` in place, then
  inserts a version row as metadata.
- `backtests.strategy_version` (`0001:116`) is **unconstrained text defaulting to
  `'v1.0'`** — not a foreign key to anything.

So a backtest labelled `v1.0` does not point at the rules that produced it. It
points at a string. Edit the strategy and every historical result silently
re-attributes itself to whatever the conditions are now. The comparison view — the
final step of the §2 flow, which exists and works — is therefore comparing two runs
whose stated rules may both be fiction.

This is the product's core promise inverted. A backtest exists to be trusted later.

**Fix, in order:**

1. Add `definition jsonb not null` to `strategy_versions` — a full snapshot of
   entry/exit conditions, actions and risk.
2. Add `strategy_version_id uuid references strategy_versions (id)` to `backtests`.
   Keep the text column for already-stored rows; new runs populate both.
3. Change `saveVersion` to **insert the new version row first, then repoint the
   strategy**, in one RPC. A comment at `strategyService.ts:226` already documents
   that today's two-step write is non-atomic.
4. Backfill: existing version rows get the current definition, flagged as
   reconstructed. It is a guess and must be labelled one — the provenance panel
   already has the vocabulary for "this run predates the feature".

Everything else in this map is a feature. This is a correctness fix, and it gets
harder every day more backtests are stored.

---

## 3. Data layer: one legal problem and three silent-corruption problems

### 3.1 Yahoo is not licensed for this — decision required

Every non-crypto instrument FortaFlow serves comes from
`query1.finance.yahoo.com/v8/finance/chart`, an undocumented endpoint. Yahoo's
Terms of Service state: *"you may not access or reuse the Services, or any portion
thereof, for any commercial purpose"*, prohibit automated collection *"using any
automated means, devices, programs, algorithms or methodologies"*, and prohibit use
of the data to build *"any database, archive, mobile application, data feed, widget
or any other aggregated data source that competes with or constitutes a material
substitute for the Services... or the services offered by our data providers."*

Aggravating: `yahoo.ts:96` sends a browser-shaped `User-Agent` specifically because
Yahoo 403s bare scripts. That is a deliberate step around an access control.

The build prompt anticipated exactly this at §8: *"Do not assume free API access
automatically means the data can be commercially redistributed."* It cannot.

This does not block building the MVP — it blocks **charging for it**. Yahoo stays
for development. Before a paid launch, forex needs a licensed feed. Which is
precisely why §3.2 is the next item.

### 3.2 There is no provider abstraction to swap into

§7 specifies a `MarketDataProvider` interface with `getSymbols`,
`getHistoricalCandles`, `getLatestPrice`, `getInstrumentMetadata`. None of it
exists. Dispatch is a literal branch:

```ts
if (provider === "binance") return binance.candles(...)   // index.ts:73
```

One of four methods has an analogue. Provider choice is hardcoded in a static table
with no `Deno.env` read anywhere in the function. §36 requires it be configurable.

Building the interface is what turns the licensing problem from a rewrite into a
config change. It is the highest-leverage refactor in the map, and it is cheap —
the two adapters already converge on `candles()` returning `Candle[]`.

### 3.3 Fabricated forex volume

`yahoo.ts:151` — `toNumber(quote.volume?.[i]) ?? 0`. Yahoo returns `null` volume for
FX. That `?? 0` turns *"the provider reported nothing"* into *"zero trades
occurred"*, undistinguished, unflagged, and then summed into H4 bars by `aggregate`.
Any volume-aware strategy on EURUSD is reasoning about a number the engine invented.
§13's rule is explicit: do not silently alter provider data. Volume must be
`null`-able through the stack, and a strategy that references it on an
instrument that has none must be declined, loudly.

### 3.4 Validation: two of eight checks, zero warnings surfaced

`clean()` (`shared.ts:137`) dedupes and sorts, and range-checks `close` only.
**Absent entirely:** OHLC relationship validation (`Low<=Open`, `Low<=Close`,
`High>=Open`, `High>=Close`, `Low<=High`), missing-candle accounting, gap detection.
`yahoo.ts:148` silently `continue`s past null-padded bars without counting them.
Binance truncates at `MAX_PAGES = 200` and returns short — its own comment says it
is *"letting the caller report the shortened window"*, and **no caller ever does**.

The response carries one advisory field, used only for the lookback clamp. There is
no warnings array. §41 requires these surfaced, not fixed silently — so the work is
a `warnings: DataWarning[]` on the payload, rendered in the provenance panel that
already exists for exactly this purpose.

### 3.5 No cache

Zero cache tables in any migration. `Cache-Control: public, max-age=300` sits on a
POST-only endpoint, so nothing honours it. The only dedupe is an 8-entry in-tab
`Map`. Every user, every reload, re-pulls two years of bars — which is both the
slowest step in a backtest and the fastest way to trip the rate limits that §3.1
makes legally dangerous. §27's `market_data_cache` and `market_symbols` tables do
not exist.

### 3.6 Fixed this session

Gold and silver returned **no bars at all** — `XAUUSD=X` and `XAGUSD=X` are both 404
at Yahoo. Two advertised instruments were unusable. Now mapped to COMEX futures
(`GC=F`, `SI=F`), labelled as futures, with the contango/roll caveat carried on the
payload. §3's "gold is not technically a currency pair" is respected: it is neither
crypto nor forex, and now it does not pretend to be spot either.

The lookback clamp was anchored on the requested `to` rather than on now, so every
full-lookback H1 backtest ending in the past failed with a 400 instead of returning
a shorter window.

The ATR look-ahead in position sizing was fixed — see §4.1.

---

## 4. Backtest engine

### 4.1 Fixed this session

`stopDistanceAt` read `atrSeries[fillIndex]`. ATR is inclusive of its own bar, and
trades fill at that bar's open, so every ATR- and swing-stopped trade was sized from
a range that had not happened yet. Direction of the error matters: a bar about to
run handed the trade a wider stop and a smaller position, so the engine
systematically de-risked its best trades and reported R multiples anchored to a stop
no live trade could have used. Now reads the signal bar.

`rollingHigh`/`rollingLow` were deliberately left at the fill index — they are
already exclusive of their own bar, so there they span exactly the bars that had
closed when the signal fired. Two indices, two conventions.

### 4.2 Asset-class correctness — the §4/§10/§11 requirement

The engine has `assetClass` and `pipSize` per instrument. It has **no**
`contractSize`, no trading-hours model, no session calendar, no weekend rule, and no
volume semantics. Consequences:

- **Position sizing is not currency-correct.** `units = (equity * risk%) / stopDist`
  treats stop distance as if one unit of price movement equals one unit of account
  currency. True for BTCUSD; false for EURUSD (needs pip value × contract size) and
  false for USDJPY (needs conversion into the account currency). §11 requires this.
- **Sharpe is biased low.** The equity curve pads weekends for forex, so ~2 of every
  7 observations are flat zero-return points that inflate the denominator. Estimated
  15–17% understatement — enough to change a go/no-go on a strategy.
- **No forex metrics at all.** §43 wants total pips, average pips, average stop
  distance, average target distance. `BacktestTrade` discards stop and target at
  close, so the type must change before the metrics can exist.

### 4.3 Missing metrics

Initial capital, final capital, net profit in currency, win count, loss count,
largest win, largest loss, average trade duration. Expectancy and average-R are
computed twice under different names. `ENGINE_VERSION` does not exist anywhere in
the codebase, so a stored run cannot be attributed to the build that produced it —
which is one of §42's fifteen reproducibility fields, and eight of those fifteen are
missing as columns.

### 4.4 Position size is one line from existing

`engine.ts` computes `units`, uses it for P&L, then drops it when emitting the trade.
Carrying it through unblocks four spec'd trade-table columns at once.

### 4.5 Threading

`runBacktest` is synchronous on the main thread, with no bar cap. Measured cost is
low — conditions compile once, so the steady-state loop is ~50–150ns per bar and
100k bars runs in 10–30ms. The real exposure is setup: `rollingHigh`/`rollingLow`
are naive O(n × period) scans, so a 200-period rule over 500k bars freezes the tab
for up to a second. §30 asks for a job queue. The engine is already pure and holds
no reference to Supabase or the DOM, so moving it is a packaging change, not a
rewrite. Sequence it after the flow works.

---

## 5. Strategy layer

**The condition builder does not exist.** §18/§19 specify a visual no-code builder;
the app has a textarea and a read-only logic tree. This is one of the three hard
blocks in the §2 flow and the largest net-new UI in the MVP.

**Indicators:** SMA, EMA, RSI and ATR exist. **MACD and Bollinger Bands do not** —
both are named in §18. `not_equals` is missing from the operator set.

**Schema:** conditions are flat `{subject: string, value: string}` with AND/OR as a
per-condition `join` field. §19 requires typed operands with nested
`target: {indicator, period}` and real AND/OR grouping. The string form is why
`aiService.parseStrategy` has the bug at `:160` — `/rsi[^0-9]*(\d{2})/` captures the
*period* and uses it as the *threshold*, hardcoding the period to 14. "RSI(21) above
60" becomes "RSI(14) above 21". The parser is downstream of the schema; fix the
schema first.

---

## 6. Charting

No price chart exists anywhere. `recharts` is present and correct for equity,
drawdown, R-distribution and Monte Carlo — all token-themed, all responsive, and
they should stay. §17 requires TradingView Lightweight Charts for price, which is
additive: a new `PriceChart` component plus one insertion into the result page.

**~60% of that work is upstream of the UI.** `BacktestRunResult` returns no bars and
no indicator series — the engine builds them, uses them, and discards them. Trade
markers need a bar index or exit timestamp to anchor to, and `BacktestTrade` carries
neither. Ship the engine's return-shape change first or the chart has nothing to
draw.

---

## 7. Database and security

**RLS is sound on the read side.** Every client-reachable table has RLS enabled and
scoped to `auth.uid()`. No world-readable table, no unscoped policy, no service-role
key reachable from the browser — the only two `import.meta.env` reads in the entire
client are the URL and the publishable key. `broker_credentials` is RLS-on with zero
policies, deliberately, so only the service-role function reads it. That is correct
design.

**The write side has a hole.** Every child table's `with check` validates `user_id`
and never validates that the *parent* row belongs to the caller. A signed-in user
can insert `strategy_versions` rows into someone else's strategy, or
`backtest_trades` against someone else's `backtest_id`. Because `strategy_versions`
carries `unique (strategy_id, version)`, an attacker can pre-squat version labels in
a victim's strategy and make the victim's own save fail with a unique violation — a
silent denial of service that would be very hard to diagnose. Fix with composite FKs
or `exists` checks in `with check`.

**Missing tables** (§27): `backtest_equity`, `market_symbols`, `market_data_cache`.
The equity curve is a `jsonb` blob on `backtests` with no row-count guard — not
queryable, not downsamplable, unbounded.

**Password reset does not exist.** No `resetPasswordForEmail`, no `updateUser`, no
route, no UI. Combined with `enable_confirmations = false` and
`minimum_password_length = 6`, an account can be created on an unverified address
with a six-character password and no recovery path. Not a data-exposure bug; a
guaranteed support burden and a bad first impression.

**Zero RLS tests** cover migrations 0001–0007. The existing tenancy test asserts
only on `0008`, so it will never catch a regression in the core tables.

**One missing index:** `strategy_versions` has no index leading with `user_id`, which
is its own RLS predicate — contradicting the rule stated in that migration's own
comments.

---

## 8. Result page

`RunProvenance.tsx` is the best-executed component in the app: price source, bars
replayed, window, direction, costs applied, exits, whether drawdown includes open
trades, how many signals were declined as uneconomic, the entry rules as tested, and
an explicit "assumptions the engine had to make" list. Runs predating the feature say
so rather than rendering blank. §14 and §40 are effectively already met.

Three defects around it:

- **`status` is never read.** A `failed` run renders as a finished result — and
  because metrics are persisted *before* the failure is recorded, the trader sees
  plausible numbers from a run that failed. For a product selling trustworthy
  numbers this is worse than a blank page.
- **Fetch errors render as "Backtest not found."** No route destructures `isError`,
  so a network or RLS failure is reported as a missing record.
- **`queued` is a dead union member** and `running` is never observable — it is set
  and overwritten inside the same awaited call.

Also missing: net profit in currency, best/worst trade, average duration, and a
`costs` override the engine already accepts but no UI populates, so a trader cannot
enter their broker's real spread — only be told the assumed one.

---

## 9. Build order

Dependency-ordered. Each phase leaves the app working.

**Phase 1 — trust.** Versioning integrity (§2): `definition` snapshot,
`strategy_version_id` FK, atomic insert-then-repoint RPC, labelled backfill. Plus
the FK-ownership `with check` holes and RLS tests for 0001–0007. Nothing else ships
before this; every day it waits, more backtests need reconstructing.

**Phase 2 — unblock the flow.** Three parallel tracks, no shared files:
- Strategy schema (typed operands, nested groups, MACD, Bollinger, `not_equals`) →
  then the condition builder UI.
- Engine return shape: emit bars, indicator series, `units`, stop, target, exit
  time; add `ENGINE_VERSION`.
- `MarketDataProvider` interface + env-configurable provider + `warnings[]`.

**Phase 3 — make it visible.** Lightweight Charts price panel with entry/exit/SL/TP
markers, consuming phase 2's return shape. Fix `status` handling, `isError`, and the
empty state. Wire the `costs` override into the run form.

**Phase 4 — make it correct per asset class.** Contract size, pip-value sizing, FX
conversion, trading hours, weekend rule, volume semantics, forex pip metrics,
weekend-aware Sharpe. This is where "crypto and forex are not the same market"
stops being a comment and becomes arithmetic.

**Phase 5 — make it durable.** `market_data_cache`, `market_symbols`,
`backtest_equity`, the job queue, password reset.

**Throughout — tests.** `src/lib/backtest/` has 2,263 lines and zero coverage. A
look-ahead bug lived there undetected; the regression test for it is being written
now. No phase-2 engine change lands without tests.

---

## 10. Definition of done, restated as a checklist

Per §44, the MVP is complete when a new user can, unaided, do all of this on
**BTCUSDT** and again on **EURUSD**:

- [ ] Sign up and verify their email
- [ ] Pick the asset class, instrument and timeframe
- [ ] See the historical price data as candles
- [ ] Build entry and exit rules without typing code
- [ ] Set risk and execution assumptions, including their own spread
- [ ] Run a backtest and see it complete
- [ ] See every trade marked on the price chart with its stop and target
- [ ] Read the equity curve, drawdown curve and metrics
- [ ] Review the full trade list
- [ ] Save the strategy, modify it, get a new version
- [ ] Re-run, and compare the two versions — with each run still showing the rules
      it actually used

§47: compiling is not completion. Each box is checked by doing it in a browser, on
both instruments.
