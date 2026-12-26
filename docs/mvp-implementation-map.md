> **Historical implementation snapshot — not the current status report (last broadly refreshed: 26 August 2026).** This document contains useful implementation archaeology and product-owner decisions, but later source changes supersede several state claims below. In particular, the statements that no condition builder or price chart exists are stale: both have since been added to the repository. Do not use the old status matrix or checklist below as a current delivery verdict. For the reconciled source/environment/requirements assessment, see the [FortaFlow Full Repository & Product Documentation Reconciliation Audit — 18 November 2026](https://app.notion.com/p/41c1ae148ede81b9a138d0ada580449c) and its 19 November final-validation addendum. The current release remains not ready for public/commercial use; source presence is not acceptance evidence. Reviewed main baseline: `ce6fd36125d022d1e1c6ec2525bda1a80f0ac949`.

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

**Two further conflicts were resolved by the product owner on 2026-08-26** — the
backtesting engine's language and the AI provider. Both are cases where an earlier
spec in this repo directs a rewrite of something that already works, so both are
recorded verbatim in **section 11 of this map** rather than paraphrased here. (Read
as this document's own section 11, not the build prompt's §11, which §4.2 cites for
position sizing.) If a future reader finds a spec calling for Python/VectorBT or for
an OpenAI model ID, that section is the one that wins.

---

## 1. Where the product actually is

The honest summary: **the backtest is real, and the way in and out of it is not.**

`src/lib/backtest/` is 2,263 lines of genuine simulation — next-bar-open fills,
pessimistic same-bar stop resolution, per-instrument costs, session filters,
daily-loss blocks, R-multiples, Sharpe/Sortino/Calmar, and a provenance panel that
tells the trader which of their rules it could not measure. It replaced a function
that called `Math.random()`. It is the strongest part of the codebase.

What surrounds it does not yet let a trader use it:

| §2 flow step                                 | State                                                               |
| -------------------------------------------- | ------------------------------------------------------------------- |
| Sign up                                      | Works. Supabase Auth, OTP email verification                        |
| Select crypto/forex → instrument → timeframe | Works                                                               |
| View historical data                         | **Blocked** — no price chart exists anywhere in the app             |
| Build a strategy                             | **Blocked** — no condition builder; a textarea and a read-only tree |
| Configure risk & execution                   | Partial — risk yes, execution costs are display-only                |
| Run a backtest                               | Works, on the main thread                                           |
| See trades on the chart                      | **Blocked** — no chart, and the engine discards the bars            |
| Equity curve / drawdown / metrics            | Works                                                               |
| Review the trade list                        | Partial — 7 of 11 columns; 4 missing at the type level              |
| Save / modify / new version / re-run         | Works mechanically, **corrupts history** — see §2                   |
| Compare versions                             | Works, run-centric; no entry point from a strategy                  |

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
Terms of Service state: _"you may not access or reuse the Services, or any portion
thereof, for any commercial purpose"_, prohibit automated collection _"using any
automated means, devices, programs, algorithms or methodologies"_, and prohibit use
of the data to build _"any database, archive, mobile application, data feed, widget
or any other aggregated data source that competes with or constitutes a material
substitute for the Services... or the services offered by our data providers."_

Aggravating: `yahoo.ts:96` sends a browser-shaped `User-Agent` specifically because
Yahoo 403s bare scripts. That is a deliberate step around an access control.

The build prompt anticipated exactly this at §8: _"Do not assume free API access
automatically means the data can be commercially redistributed."_ It cannot.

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
FX. That `?? 0` turns _"the provider reported nothing"_ into _"zero trades
occurred"_, undistinguished, unflagged, and then summed into H4 bars by `aggregate`.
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
is _"letting the caller report the shortened window"_, and **no caller ever does**.

The response carries one advisory field, used only for the lookback clamp. There is
no warnings array. §41 requires these surfaced, not fixed silently — so the work is
a `warnings: DataWarning[]` on the payload, rendered in the provenance panel that
already exists for exactly this purpose.

**Update, 2026-08-26.** Half of this is now caught, but at the other end of the
pipeline: §4.7's data-quality gate performs the OHLC-relationship checks, gap
detection and duplicate/ordering checks inside `runBacktest`, refusing the run on the
fatal ones. That closes the "a backtest silently reports a number computed through a
broken bar" hole. It does **not** close this section: the checks live at the engine
boundary, so a chart or an export reading the provider directly still gets unvalidated
bars, and Binance's silent truncation at `MAX_PAGES = 200` is a shortened-window
problem the engine cannot detect from the bars it was handed. The `warnings[]` on the
payload is still the outstanding work.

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
computed twice under different names.

**Correction, 2026-08-26.** This section previously claimed `ENGINE_VERSION` does
not exist anywhere in the codebase, and concluded from that a stored run cannot be
attributed to the build that produced it. Both halves are wrong. `engine.ts:107`
exports `ENGINE_VERSION = "1.2.0"` and the run result stamps it into
`diagnostics.engineVersion`, so every stored run already carries its build.

The version is worth more than a provenance formality, and the reason is written into
its own docblock: 1.1.0 and 1.2.0 **legitimately disagree**. In 1.2.0 `rules.ts`
began taking a level's side from the operand that produced it rather than matching
`/high|low/` against the rule's text, so `sweeps` on an outer Bollinger band or a
previous-day level had previously been running the opposite test, and `breaks`
crossed in either direction under a guessed bias. A run from 1.1.0 that used either
operator can therefore differ from the same run on 1.2.0 without anything having gone
wrong. Nothing reconstructs those old runs, so the stamp is the whole mechanism by
which a trader can see _why_ stored numbers moved between runs rather than
suspecting their own strategy. The docblock also fixes the bump rule — minor when a
change to `engine.ts`, `exits.ts`, `rules.ts`, `indicators.ts`, `instrument.ts` or
`metrics.ts` could alter an existing run's numbers, patch when it provably cannot —
and refuses to derive the value from `package.json`, on the grounds that a button
colour must not invalidate every stored run's provenance.

Worth recording for the pattern as much as the fact: this needed **no migration**.
`diagnostics` is a single jsonb column, so a new reproducibility field lands by
writing it. The remaining §42 gap is narrower than this section implied — it is about
which of those fields deserve promotion to queryable columns, not about whether the
engine records them. That count was not re-verified in this pass.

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

### 4.6 Indicator coverage — verified 2026-08-26, and no longer the gap it was

An earlier audit in this map's lineage recorded ADX/+DI/−DI, Stochastic %K/%D,
session-anchored VWAP and Bollinger bandwidth/%B as **entirely absent** from the
codebase, which made them net-new build work rather than wiring work. That is now
stale in the trader's favour. Re-verified by reading `indicators.ts` and `rules.ts`
directly: all four have landed, and — the part that actually decides whether a trader
can use them — they are wired through condition resolution, not merely available as
functions.

`src/lib/backtest/indicators.ts` (652 lines) exports `sma`, `ema`, `rsi`, `atr`,
`adx` (returning `adx`/`plusDi`/`minusDi` together), `stochastic` (`%K`/`%D`),
`macd`, `bollinger`, `rollingHigh`, `rollingLow`, `previousDayLevels` and `vwap`.
`BollingerBands` carries five series, not three: `middle`, `upper`, `lower`,
`bandwidth` and `percentB`. So §18's named indicator set is computable.

The measurable-versus-skipped line has moved accordingly. `rules.ts` caches each of
the new series on `SeriesCache` — ADX and the stochastic keyed on the full parameter
tuple, because "ADX(14)" and "ADX(20)" are different series and a period-blind key
would hand back the wrong one — and its `resolveOperand` cascade now resolves the
spellings a trader or the strategy parser actually produces: `ADX(14)`, `+DI`,
`minus DI 20`, `%K`, `%D`, `VWAP`/`session VWAP`/`volume-weighted average price`,
`bandwidth`, `band width`, `%B`, `percent b`. Those subjects are measured now; they
do not reach `diagnostics.skippedConditions`.

Three deliberate refusals are worth knowing, because each one shows up as a skipped
condition rather than a wrong number, and a reader who does not know they are
intentional will file them as bugs:

- **The unsided operands decline `sweeps` and `breaks`.** ADX, ±DI, %K, %D, VWAP,
  bandwidth and %B are all registered as plain series rather than levels, so the two
  level operators refuse them and say why. The reasoning is sharpest on VWAP: it is a
  mean, not a boundary, so `low < vwap && close > vwap` is satisfied by ordinary
  trade around the average rather than by a failed break. Guessing a side would
  report a strategy that was never run.
- **`-DI` is not accepted in the reversed spelling.** "20-DI" would parse as period
  20 of DI with the hyphen eaten as punctuation, which is indistinguishable from
  "−DI at period 20" — the opposite line half the time. The ambiguous form is left
  unresolved and reported; `-DI(20)` and `minus DI 20` both say it unambiguously.
- **%B is on 0–1, not 0–100.** "%B above 1" is the idiomatic "closed outside the
  upper band" and works as typed. "%B above 80" is a trader thinking in stochastic
  units and will never fire. Rescaling to rescue the second spelling would break the
  first and far more common one, so the label names the series plainly and the
  mismatch is visible in the restated rule instead of hidden in a run that took no
  trades. Bandwidth, by contrast, is already a percentage of the basis, so a typed
  "bandwidth below 2" means 2% and is compared unscaled.

VWAP has one limitation that is a real caveat rather than a rounding difference: it
is anchored to **UTC midnight**, matching `previousDayLevels` and the engine's own
`dayOf` bucketing. A trader who anchors to the New York open gets a different line,
and the two can sit on opposite sides of price in the hours between the anchors. UTC
is chosen anyway because a broker's server midnight moves with the broker and with
daylight saving, and a UTC day is the one definition under which the same strategy
backtests identically for every user. On a feed reporting zero volume the quotient is
0/0 and the result is `NaN` rather than an unweighted mean of typical prices — a VWAP
rule on a volumeless forex feed simply never matches, which is visible in the results
rather than silently wrong in them. §4.7 is what tells the trader the feed was
volumeless.

What still lands in `skippedConditions` is unchanged in character: subjects that are
not readable off price bars at all, an instrument rule written for a different symbol
than the run, and the unsided-level refusals above.

Tests cover both halves: `tests/backtest/indicators.test.ts` (65 tests) for the maths
and `tests/backtest/rules-indicator-subjects.test.ts` (68 tests) for the subject
spellings. Both were run at commit `71f723d` and pass, inside a full suite of 1,267
tests across 43 files with none failing.

Counting them by eye gives the wrong answer, which is worth recording because the
number will be checked again: several of these tests are generated inside loops over a
table of cases, so the file contains far fewer `test(` calls than the run reports. Take
the count from `bun test <file>`, not from a grep.

### 4.7 The data-quality gate — a run is refused, not repaired

New in commit `dd17c47`, "refuse a run on malformed price data instead of reporting
one". `src/lib/backtest/dataQuality.ts` (423 lines) serves §13/§41's **"do not
silently 'fix' bad historical data"**, and it is the answer to the failure mode §3.4
describes from the provider side.

The premise is worth stating in the terms the module itself uses, because it explains
the design: the engine previously accepted any array of 50 or more candles, and the
three checks standing between a trader and a result — enough bars, positive capital,
positive risk — none of them looked at the bars. Bad price data does not present as
bad data. It presents as a _strategy finding_. A duplicated bar doubles a signal; a
bar whose high sits below its close manufactures a stop-out at a price that never
traded; an out-of-order bar makes a crossover fire backwards. Each produces a
confident number with no marking on it, and the trader's usual clue is "0 trades",
which reads as "the strategy does not work".

`inspectCandles(candles)` returns `{ fatal, advisory }` — two arrays of structured
findings, each carrying `kind`, a ready-to-render `message` that names the offending
bar, a `count`, `firstIndex` and `firstTime`. Faults are aggregated per kind, so a
series with 400 malformed bars produces one sentence naming the first rather than 400
sentences.

**Fatal** (thrown as a `BacktestError` from `runBacktest`, naming the bar):
timestamps not strictly ascending, duplicate timestamps, non-finite prices,
non-positive prices, and impossible OHLC — high below low, high below open or close,
low above open or close. The dividing line is whether the fault is local or global:
each of these makes the arithmetic downstream of it meaningless rather than merely
uncertain, and there is no honest way to report a number computed through one.

**Advisory** (pushed to `diagnostics.notes`, run continues): gaps a weekend does not
explain, runs of carried-forward bars with an identical open, high, low and close, and
a feed reporting zero volume on every bar. These are _normal_ in real market data — a
weekend is a gap, a quiet hour is a flat bar, and no retail forex feed carries true
volume — so they are reported rather than enforced.

Two details in the advisory checks are load-bearing. The bar interval is taken from
the **mode** of the gaps, not the mean and not the first: the first gap is wrong
whenever the series starts on a Friday, and the mean is wrong for every instrument
that closes at a weekend, where hourly forex bars average about 1.4 hours and a real
three-hour hole would not register. Ties break toward the shorter interval, and a gap
must exceed 1.5 intervals to count — 1.5 rather than 2 because a single missing bar in
an hourly series is a 2× gap and is exactly the case worth catching. The flat-bar
check fires on a **share of the whole series** (5%, with a floor of 3 bars so a short
series cannot hide behind the percentage) rather than on consecutive runs, because the
harm is statistical: carried-forward bars read as zero volatility, which lowers ATR,
and since position size is risk divided by an ATR-derived stop distance, a lowered ATR
_raises_ every position the strategy took. That is a metric-changing fault dressed as
quiet data.

**It repairs nothing.** No sorting, no de-duplicating, no dropping the malformed bar,
no clamping a high up to the close. Repairing is the tempting option and the one that
must not happen, because a silently repaired series produces a backtest that cannot be
reconciled against the data the trader can go and look at, and the repair is invisible
in the result. The test suite enforces this rather than trusting it: every fatal case
asserts the candle array is byte-identical afterwards, via a `JSON.stringify`
before/after comparison.

Wiring order matters and was checked. `inspectCandles` runs **after** the bar-count,
capital and risk checks in `runBacktest`, so "too few bars, try a longer date range"
still wins for a short series — the more actionable message for the more common
mistake. Advisory messages are **prepended** to `diagnostics.notes`, ahead of the
strategy notes, because a data caveat changes how everything below it should be read.

One deferral worth recording so it is not rediscovered as an oversight: a structured
`diagnostics.dataQuality` key is the better shape than prose in `notes`, and the
findings are returned structured for exactly that reason. It was deferred because it
needs a field on `BacktestDiagnostics` in `src/lib/types/index.ts`, which another
workstream is concurrently modifying. `notes` already exists, is already rendered, and
already round-trips through the jsonb column — and because `diagnostics` is a single
jsonb column, promoting the findings later needs no migration either.

Tests: `tests/backtest/dataQuality.test.ts`, **37 tests** across six groups — a sound
series is silent, fatal arithmetic faults, normal market data not mistaken for a
fault, the message handed to the trader, the engine refusing a run, and the tuple
layout the gate reads.

---

## 5. Strategy layer

> **Update 19 November 2026 (Sprint 03, local only):** strategy authoring is now dual-mode
> (guided blocks and text-first conversation) with an explicit, database-enforced
> confirmation of the exact version before any backtest (migration 0022). Design,
> acceptance matrix and evidence: [`docs/sprint-03-strategy-authoring.md`](sprint-03-strategy-authoring.md).
> Not applied to any hosted environment yet.
>
> **Update 22 November 2026 (SPR-04 / FFB-006, local only, Draft PR):** versions are written only
> through `create_strategy` / `save_strategy_version` (migration 0023): atomic create, request-id
> retries, stale edits refused with HTTP 409 (never merged), recorded lineage, and backtests that
> replay the confirmed version's stored definition rather than the live row. Design and evidence:
> [`docs/sprint-04-version-lineage.md`](sprint-04-version-lineage.md). Not applied anywhere hosted.
>
> **Update 22 November 2026 (later):** one canonical version-label rule (`1.0`; the legacy `v1.0` is
> read, never written; `vv1.1` can no longer be produced), request ids scoped to one request, and an
> owner runner for 0023 that ships it together with this app. Integrated regression of PRs #12, #14–#20:
> 129/129 browser checks, all SQL suites and checks at 0023, zero lint/type errors. Edge CORS (four
> functions, not five) is PR #20. Still local only.

**The condition builder does not exist.** §18/§19 specify a visual no-code builder;
the app has a textarea and a read-only logic tree. This is one of the three hard
blocks in the §2 flow and the largest net-new UI in the MVP.

**Indicators:** this section previously said only SMA, EMA, RSI and ATR exist, and
that **MACD and Bollinger Bands do not** — both named in §18. Corrected 2026-08-26:
MACD and Bollinger both exist now, along with ADX/±DI, the stochastic and session
VWAP, and all of them resolve as condition subjects. See §4.6 for what was verified
and for the three spellings that are deliberately declined. `not_equals` is still
missing from the operator set.

**Schema:** conditions are flat `{subject: string, value: string}` with AND/OR as a
per-condition `join` field. §19 requires typed operands with nested
`target: {indicator, period}` and real AND/OR grouping. The string form is why
`aiService.parseStrategy` has the bug at `:160` — `/rsi[^0-9]*(\d{2})/` captures the
_period_ and uses it as the _threshold_, hardcoding the period to 14. "RSI(21) above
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
and never validates that the _parent_ row belongs to the caller. A signed-in user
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
  because metrics are persisted _before_ the failure is recorded, the trader sees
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
  then the condition builder UI. The indicator half of this has since landed — see
  §4.6; `not_equals` and the nested-group schema have not.
- Engine return shape: emit bars, indicator series, `units`, stop, target, exit
  time; add `ENGINE_VERSION`. `ENGINE_VERSION` has since landed at `1.2.0` — see
  §4.3.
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

**Correction, 2026-08-26.** "Zero coverage" no longer holds. `tests/backtest/` now
carries eight suites — `chart`, `dataQuality`, `engine`, `indicators`, `metrics`,
`reproducibility`, `rules-indicator-subjects` and `rules-levels` — plus shared
`fixtures.ts`. The standing rule that no engine change lands without tests is the part
that still applies.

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

---

## 11. Two technology decisions from the product owner, 2026-08-26

Both of these resolve a conflict where an _earlier spec in this repo_ directs a
rewrite of something that already works. They are quoted rather than summarised
because a paraphrase is exactly what gets re-litigated: a future reader who finds the
superseded spec needs to see the decision in the product owner's own words and know
which document wins. This one does.

A numbering note, since this map cites the build prompt with the same `§` sign: the
build prompt has its own §11 (currency-correct position sizing, cited in §4.2 above),
and this is not it. Refer to what follows as this map's section 11.

### 11.1 The backtesting engine stays TypeScript

The product owner's decision, verbatim:

> "The **existing deterministic TypeScript backtesting engine governs for the MVP**.
> The earlier Python + VectorBT + NumPy + Numba specification should be treated as a
> **future optimization/research direction, not a mandate to replace the current
> engine**."

With these numbered directives:

1. "Do NOT replace the TypeScript backtesting engine."
2. "Do NOT introduce Python/VectorBT/NumPy/Numba merely because an earlier prompt
   mentioned them."
3. "Treat the existing TypeScript engine as the **MVP source of truth**."
4. "Audit the existing implementation against the quantitative requirements in the
   master prompt."
5. "Add missing functionality to the existing engine where necessary."
6. "Preserve all existing passing tests and add new tests for any changes."
7. "Do not reduce the existing test coverage."
8. "Do not create a parallel Python backtesting engine unless there is a clearly
   demonstrated requirement that TypeScript cannot reasonably satisfy."
9. "If you believe Python would materially improve a specific capability, first
   document the exact limitation, benchmark/evidence, proposed architecture and
   migration/interop strategy before implementing it."

The priority rule, in one line: **"Correct existing engine > unnecessary rewrite."**

And the closing rule: "extend the current engine only where gaps actually exist" and
"Do not rewrite functioning infrastructure simply to conform to an earlier technology
preference."

This is the decision this whole map was already written under, which is why §1 calls
`src/lib/backtest/` the strongest part of the codebase and why §4 is a list of gaps in
it rather than a port plan. §4.1's look-ahead fix, §4.3's version stamp, §4.6's
indicators and §4.7's data-quality gate are all instances of directive 5: the engine
was extended where a gap was real. Directive 9 is the one to remember if performance
ever becomes the argument — note that §4.5 already measured the engine at ~50–150ns
per bar, so the burden of evidence for a Python rewrite is higher than an intuition
about interpreted-language speed suggests, and the actual hot spot it identifies is a
naive O(n × period) scan that a better algorithm fixes in TypeScript.

### 11.2 Anthropic is the MVP AI provider

The product owner's decision, verbatim:

> "Use the **currently working Anthropic implementation as the MVP default**. The
> earlier reference to `gpt-5.6-luna` should **not** be treated as a required model
> ID. If you cannot verify that an OpenAI model identifier exists and is available
> through the configured API, do not use it."

The directives: preserve the existing Anthropic integration; make the existing working
Anthropic model the default provider and model; do not replace the working Copilot
implementation; do not hard-code an unverified OpenAI model ID; do not add OpenAI
simply for the sake of having multiple providers; and build the provider abstraction
around the existing working implementation.

The config shape specified is `AI_PROVIDER=anthropic` and `AI_MODEL=claude-sonnet-5`,
with the caveat that "The exact environment-variable naming should follow the
conventions already present in the repository" — so the names above are the shape, not
a literal instruction to introduce a second naming convention alongside whatever the
repo already uses.

That convention was checked, and it already matches the decision.
`supabase/functions/coach/index.ts` calls the Anthropic Messages API directly
(`api.anthropic.com/v1/messages`, `anthropic-version: 2023-06-01`) with
`DEFAULT_MODEL = "claude-sonnet-5"`, reading `ANTHROPIC_API_KEY` and overridable via
`ANTHROPIC_MODEL`. So `claude-sonnet-5` is not an aspiration to configure — it is the
model the deployed function already uses, and the existing `ANTHROPIC_*` prefix is the
convention the caveat defers to. A provider abstraction should generalise those names
rather than replace them, and the key stays server-side in the edge function for the
reason that file states: anything the browser can read is not a secret.

Three principles are recorded verbatim because each one prevents a different mistake:

- **"Provider abstraction ≠ multiple providers required for MVP."** The interface is
  worth having; a second implementation behind it is not a deliverable.
- Cost: "Keep the MVP AI architecture as inexpensive as practical. Do not make
  unnecessary AI calls. Do not send large datasets to the LLM when deterministic
  backend calculations can provide the required information."
- The division of labour that follows from the cost principle, and which is really an
  architectural boundary rather than a budget note. The **quantitative engine**
  calculates returns, drawdown, Sharpe, Sortino, win rate, profit factor, expectancy,
  stress-test results and Strategy DNA metrics. The **LLM** should primarily interpret
  results, explain strategies, convert natural language into structured strategy
  specifications, provide research assistance and generate qualitative insights.

On implementation route: "Audit the existing `/copilot coach` implementation and reuse
its working provider/service patterns. Do not break the existing Copilot
functionality."

Summarised in the product owner's own terms: **"Anthropic + existing
`claude-sonnet-5` implementation = MVP default."**

OpenAI may still be added behind the provider interface later, but "only after
verifying the actual available model ID and API compatibility." That condition is the
substance of the decision — the objection to `gpt-5.6-luna` is not a preference
between vendors, it is that an unverifiable model ID hard-coded into a provider
switch fails at runtime for a user rather than at review time for a developer.

Note for the reader who traces this into the code: the natural-language half of the
division of labour above is the same surface §5 faults for
`aiService.parseStrategy`'s `/rsi[^0-9]*(\d{2})/` bug, and §5's conclusion holds
unchanged under this decision — the parser is downstream of the strategy schema, so
the schema is fixed first. Choosing the provider does not change that ordering.
