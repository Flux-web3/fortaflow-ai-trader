# Decision brief: when a bar hits both the stop and the target (18 Dec 2026)

**Status: awaiting the owner's decision.** Nothing in the engine was changed. Fill model fm-1
still assumes **stop-first** and records such exits as `stop-same-bar-as-target`.

## The question

An OHLC bar records the high and the low, but not which came first. When one bar's range
reaches both the stop and the target, the backtest cannot know which one filled.

- **Where the rule lives:** `src/lib/backtest/engine.ts` (exit management; exit reason
  `stop-same-bar-as-target`). It is documented in `docs/quant/costs-and-fill-model.md` and
  marked "pending the owner's approval" in `packages/engine/README.md`.
- **What the specification already says:** Notion FFB-011 (FFR-009) requires that
  "same-candle stop/target ambiguity uses documented conservative rule". SPATIUM's
  specification asks for the same. Target-first would contradict that acceptance criterion.
  The open question is therefore not the default. It is:
  1. confirming stop-first formally, and
  2. whether to add lower-timeframe resolution or a disclosure on top of it.

## Evidence

**Method.** The study is `scripts/research/same-bar-study.ts`, run on 18 Dec 2026.

1. The four shipped starter templates were run through the **unchanged** engine
   (`replayRules`, fm-1).
2. Bars were built from one year (2024) of public Binance Vision 1-minute spot klines for
   BTCUSDT and ETHUSDT.
3. Every `stop-same-bar-as-target` trade was then re-scored four ways:
   - **stop-first** — the current rule;
   - **target-first**;
   - **LTF-resolved** — the 1-minute bars inside that bar decide which level was touched
     first; a minute that touches both stays unresolved and falls back to stop-first;
   - **excluded** — the trade is dropped from the statistics.

**Why this is exact.** Both levels are on the same bar, so every later entry is identical
under all four policies. To keep it exact, the study switched off the two features that
could couple trades together:

- trading costs (spread, slippage and commission were set to 0);
- the daily loss cap.

Instrument conditions were also removed, so the FX and gold templates could run on crypto
bars. This tests bar mechanics only.

**Data.** 24 monthly files, verified against Binance's published SHA-256 checksums. They
are used for internal analysis only: they were not committed and are not shown to users.
The FX and metals results are **not covered**, because the repository has no licensed FX or
metals 1-minute source.

### 1. The shipped templates: no exposure

| Template (timeframe)                | Exits as shipped                  | BTCUSDT trades / same-bar | ETHUSDT trades / same-bar |
| ----------------------------------- | --------------------------------- | ------------------------- | ------------------------- |
| London Liquidity Sweep (M15)        | 1.5×ATR stop, 2R target           | 133 / **0**               | 180 / **0**               |
| New York Breakout (M5)              | 1.5×ATR stop, 3R target, trailing | 880 / **0**               | 852 / **0**               |
| Gold Session Reversal (M30)         | as template                       | 14 / **0**                | 14 / **0**                |
| BTC Previous-Day-High Momentum (H1) | 1.5×ATR stop, 3R target           | 127 / **0**               | 131 / **0**               |

None of the 2,331 trades was ambiguous, so every metric is identical under all four
policies. At a 1.5×ATR stop, a single bar has to span about 4.5–6 ATR to reach both levels.

### 2. Sensitivity: tighter stops and targets

The study then replaced each template's stop and target. These settings are not a
recommendation; they show where ambiguity starts.

| Variant (all 8 runs pooled) | Trades | Same-bar | %     | On the entry bar | 1-min resolved: stop / target / unresolved |
| --------------------------- | ------ | -------- | ----- | ---------------- | ------------------------------------------ |
| As shipped                  | 2,331  | 0        | 0.0%  | 0                | 0 / 0 / 0                                  |
| 1.0×ATR stop, 1R target     | 3,008  | 60       | 2.0%  | 44               | 22 / 35 / 3                                |
| 0.5×ATR stop, 1R target     | 3,161  | 473      | 15.0% | 445              | 167 / 277 / 29                             |
| 0.5×ATR stop, 0.5R target   | 3,186  | 861      | 27.0% | 848              | 199 / 575 / 87                             |

What the table shows:

- **Ambiguity grows quickly as levels tighten.** Most of it happens on the **entry bar**: 73%, 94% and 98% of the ambiguous trades in the
  three rows.
- **When the 1-minute data can decide, the target came first about 2 times in 3**
  (277 of 444, and 575 of 774). Stop-first is therefore materially pessimistic for tight
  set-ups.
- **Target-first overstates far more than stop-first understates**, because it scores every
  ambiguous trade as a winner.
- **1-minute data does not resolve everything:** 5–10% of ambiguous trades remain
  unresolved when pooled, and up to 14% in a single run.

### 3. Metric impact, selected rows

Costs are zero in all rows. **ret** is the compounded return at the template's risk per
trade.

| Run                                                    | Policy       | Win % | Expectancy (R) | Profit factor | Max DD (R) | ret %      |
| ------------------------------------------------------ | ------------ | ----- | -------------- | ------------- | ---------- | ---------- |
| BTC NY Breakout M5, 0.5×ATR/1R (205 of 1,261 same-bar) | stop-first   | 38.6  | −0.228         | 0.63          | −293       | −94.7      |
|                                                        | target-first | 54.9  | +0.098         | 1.22          | −21        | **+221.2** |
|                                                        | LTF-resolved | —     | −0.042         | 0.92          | −89        | −44.7      |
|                                                        | excluded     | —     | −0.078         | —             | —          | −58.2      |
| BTC PDH Momentum H1, 0.5×ATR/1R (17 of 144)            | stop-first   | 41.7  | −0.167         | 0.71          | −28        | −21.9      |
|                                                        | target-first | 53.5  | +0.069         | 1.15          | −9         | +9.7       |
|                                                        | LTF-resolved | —     | −0.014         | 0.97          | −11        | −2.7       |
|                                                        | excluded     | —     | −0.055         | —             | —          | −7.4       |
| ETH London Sweep M15, 0.5×ATR/0.5R (60 of 256)         | stop-first   | 50.4  | −0.242         | 0.51          | −62.4      | −37.4      |
|                                                        | target-first | 73.8  | +0.110         | 1.42          | −4         | +23.1      |
|                                                        | LTF-resolved | —     | −0.002         | 1.00          | −14        | −0.7       |
| BTC London Sweep M15, 1.0×ATR/1R (2 of 148)            | stop-first   | 52.7  | 0.126          | 1.32          | −8.7       | 14.6       |
|                                                        | target-first | 54.1  | 0.153          | 1.40          | −8.7       | 18.1       |
|                                                        | LTF-resolved | —     | 0.140          | 1.35          | −8.7       | 16.4       |

The full output is in the study's JSON (all 32 runs, every policy).

**Effect on other modules.** Stress, Monte Carlo and Strategy DNA all read the backtest's
R-multiples. They inherit whatever this rule produces: the drawdown and ruin figures move
exactly as the Max DD column does. Live signals and alerts are **not** affected, because
they report entries only. The future planned-versus-actual comparison will be: comparing a
backtest that overstates against real fills would create a false "gap". Exclusion is not a
neutral option either. It removes the trades with the tightest exits, which biases win rate
and expectancy and breaks the trade count that sizing and Monte Carlo rely on.

## Options

| Option                                   | Accuracy                                                               | Bias                                                             | Data and cost                                                                                                                | Engine change                                                                        |
| ---------------------------------------- | ---------------------------------------------------------------------- | ---------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| **A. Stop-first** (current)              | Deterministic. Wrong about 2 times in 3 when LTF can decide.           | Pessimistic, never optimistic. Matches FFB-011's "conservative". | None                                                                                                                         | None (confirm only)                                                                  |
| **B. Target-first**                      | Wrong about 1 time in 3 where LTF decides, plus all unresolved trades. | Optimistic; can flip a −95% run to +221%. Violates FFB-011.      | None                                                                                                                         | Rule change and engine version bump                                                  |
| **C. LTF resolution, falling back to A** | Best available; 5–10% stay unresolved (pooled).                        | Small pessimism remains on the unresolved trades.                | Needs licensed lower-timeframe data for every instrument and window, and more compute. Server runs do not retain bars today. | New fill-model version (fm-2), an engine bump, and the resolution recorded per trade |
| **D. Exclude**                           | Biased.                                                                | Survivorship-style bias; trade count changes.                    | None                                                                                                                         | Rule change                                                                          |
| **E. A plus disclosure**                 | Same as A.                                                             | Same as A, made visible.                                         | None                                                                                                                         | Additive: report the count and the target-first bound. Calculation unchanged.        |

## Recommendation

1. **Approve A as the rule.** It is already shipped and already satisfies FFB-011. On the
   shipped templates it affects 0 of 2,331 trades.
2. **Add E (disclosure).** Each run would report its same-bar count and percentage, how many
   were on the entry bar, and the target-first bound on expectancy and net R. It would warn
   when more than 5% of trades are ambiguous. This changes no calculation, so it does not
   need a new engine version. It needs a new run-report field.
3. **Defer C** until licensed lower-timeframe data exists (Priority 4), then ship it as fm-2
   with A as the fallback.
4. **Reject B and D.**

**Does this block other work?** Not today. It must be settled, and E shipped, before
planned-versus-actual reports any backtest-to-live gap.

## The decision needed

Which rule should fm-1 use for same-bar ambiguity, and should the run report disclose it
(E)? Nothing changes until the owner decides.

## Decision and implementation (A + E, owner-approved 19 Dec 2026)

**Decision.** Keep stop-first (fill model fm-1 and the engine are unchanged, so every stored run still reproduces exactly). Disclose the affected trades wherever results are read. Lower-timeframe resolution is deferred.

**Implemented** on `claude/friendly-thompson-t08dom` (PR #35). This is not merged or deployed.

| Surface         | What it shows                                                                                                                                                                                |
| --------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Backtest report | An info callout when any trade is affected; otherwise a one-line statement. It gives "N of M trades (p%)", the rule, the fill model version, and says the alternative ordering is not shown. |
| Stress test     | A per-scenario **Same-bar stops** column with change against the baseline, and a baseline sentence above the matrix.                                                                         |
| Monte Carlo     | A sentence inside the sample-size callout. Every path inherits the assumption.                                                                                                               |
| Strategy DNA    | A pooled count across the runs the profile pools.                                                                                                                                            |

The source of the count is the engine's recorded `exitReason` (`diagnostics.tradeDetails`). A run saved without per-trade exit reasons, or with a list that does not cover every trade, is reported as **not recorded**, never as zero.

Tests are in `tests/backtest/same-bar-disclosure.test.ts` (8). A mutation of the exit-reason constant fails 3 of them.
