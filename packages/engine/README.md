# @fortaflow/engine 1.6.0

FortaFlow's quant engine, strategy spec, plain-language strategy capture and live signal
evaluation, packaged so SPATIUM (VIE-MAVI) and FortaFlow run the same calculations. The
source of truth stays in this repo's `src/lib`; this package is its stable public surface.
FortaFlow's spec forbids a second calculation engine, so SPATIUM should consume this
package rather than copy the code.

## Build and install

```bash
# in fortaflow-ai-trader
cd packages/engine
bun run build          # dist/index.js (ESM bundle) + dist/types (declarations)
npm pack               # fortaflow-engine-1.6.0.tgz

# in the consumer (Node >= 20, ESM; works with "moduleResolution": "NodeNext" or "Bundler")
npm install ./fortaflow-engine-1.6.0.tgz
```

The only runtime dependency is `@noble/hashes`. No Supabase, React, network or Deno code
is bundled; `interpret` makes its one HTTP call through the `fetch` you pass in.

## The flow SPATIUM needs

1. **Plain language to a draft.** `interpret(apiKey, model, asInterpretInput({ description }), fetch)`
   sends the user's own words to the model with FortaFlow's prompt and tool schema and returns
   a validated draft plus the questions the model could not answer.
2. **Fill the gaps.** `fromParsed(result.draft, emptyDraft("text"), "model", model)` gives a
   `StrategyDraft`. `startInterview(draft)` → `openQuestions(state)` → `applyAnswer(state, q, a)`
   until `readyForReview(state)`. Nothing the user did not say is presented as theirs:
   assumptions are listed for them to accept.
3. **Engine-ready rules.** `toStrategyInput(state.draft)` returns the `StrategyRules` shape the
   engine reads. For structured, multi-timeframe authoring (D1 context, H4 setup, M15
   trigger), build a `StrategySpec` (`emptySpec`, contexts, staged workflow) and
   `compileSpec(spec).definition`; `validateSpec` reports what still needs fixing.
4. **Backtest gate.** `runBacktest({ strategy, candles, instrument, initialCapital, riskPerTradePct, periodStart, periodEnd, timeframes })`.
5. **Live signals.** On each closed execution bar:

```ts
const closed = closedBarsOnly(candles, executionMs, Date.now());
const { signals, skipped, notes } = evaluateSignals({
  strategy,
  candles: closed,
  instrument: "BTC/USDT",
  timeframes: { executionMs, calendar: "crypto-utc" },
  reportFrom: closed.at(-1)![0], // only the bar that just closed
});
```

`signals[i]` = `{ direction, source, rules, barOpenTime, decidedAt }`: the user's own rules
held on that close. It is not buy/sell advice and places no order.

## Guarantees (tested)

- **No look-ahead.** Higher-timeframe bars are aggregated from the execution bars and used
  only once closed (the latest higher-timeframe bar closed at or before the decision bar's
  close). A signal on bar i never changes when later bars arrive (`tests/signals`).
- **Agrees with the backtest.** Every backtest entry is decided on a bar `evaluateSignals`
  reports. The only differences: no position is held (a rule that fires during an open
  trade is still reported) and the daily loss cap is not applied.
- **Refuses rather than guesses.** Malformed bars, unsupported bar lengths and rules the
  engine cannot measure are refused or listed in `skipped`; they never fire.
- **Same bar hits stop and target:** the engine takes the stop. This is pending the owner's
  approval in the quant spec; it affects backtests only, not signals.

## Calendars and data

`crypto-utc` (D1 at 00:00 UTC, W1 Monday) and `fx-newyork` (D1 rolls 17:00 New York,
DST-aware, weekend closure). Candles are `[openTimeMs, open, high, low, close, volume]`,
strictly increasing, closed bars only.

## Planned versus actual (`pva-1`)

`plannedVsActual(definition, trade)` compares one journalled trade with the stored
definition of the exact confirmed version it is attributed to: instrument, direction,
session, risk per trade (an exact target, not a maximum), stop distance (pips or percent,
on the instrument's quote grid) and flat-by-UTC-day-end. Each check is `matched`,
`deviated`, `not-evaluable` (with the reason) or `not-applicable`; no tolerance is applied.
`PVA_NOT_CHECKED` lists the plan fields it deliberately does not compare. Store
`PVA_VERSION` with any persisted result.

## Versioning

`ENGINE_VERSION` (calculations), `SIGNALS_VERSION` (signal evaluation) and
`INSTRUMENT_REGISTRY_VERSION` and `PVA_VERSION` are exported. Store them with every alert so a result can be
reproduced. Bump the package version with any change to the exported surface.
