/**
 * Pine Script import corpus. Every script here was written for these tests from the Pine
 * language as documented; none is copied from a published TradingView script. Each entry
 * names the conversion status it must produce.
 */
export interface CorpusEntry {
  name: string;
  source: string;
  status:
    | "fully-mapped"
    | "mapped-with-warnings"
    | "needs-clarification"
    | "needs-manual-editing"
    | "unsupported"
    | "rejected";
}

const lines = (...l: string[]) => l.join("\n");

export const CORPUS: CorpusEntry[] = [
  {
    name: "ema-cross-with-percent-exits",
    status: "fully-mapped",
    source: lines(
      "//@version=5",
      'strategy("EMA cross", overlay=true)',
      'fastLen = input.int(9, "Fast")',
      'slowLen = input.int(21, "Slow")',
      "fast = ta.ema(close, fastLen)",
      "slow = ta.ema(close, slowLen)",
      "if ta.crossover(fast, slow)",
      '    strategy.entry("L", strategy.long)',
      'strategy.exit("X", "L", stop=strategy.position_avg_price * (1 - 0.01), limit=strategy.position_avg_price * (1 + 0.02))',
      "if ta.crossunder(fast, slow)",
      '    strategy.close("L")',
      "plot(fast)",
    ),
  },
  {
    name: "rsi-reversion-no-stop",
    status: "needs-clarification",
    source: lines(
      "//@version=6",
      'strategy("RSI reversion")',
      "r = ta.rsi(close, 14)",
      'strategy.entry("L", strategy.long, when = r < 30)',
      'strategy.close("L", when = r > 70)',
    ),
  },
  {
    name: "breakout-swing-high",
    status: "needs-clarification",
    source: lines(
      "//@version=5",
      'strategy("Breakout")',
      "if close > ta.highest(high, 20)[1]",
      '    strategy.entry("L", strategy.long)',
    ),
  },
  {
    name: "breakout-including-current-bar",
    status: "needs-manual-editing",
    source: lines(
      "//@version=5",
      'strategy("Breakout, current bar")',
      "if close > ta.highest(high, 20)",
      '    strategy.entry("L", strategy.long)',
    ),
  },
  {
    name: "or-equal-comparison",
    status: "needs-clarification",
    source: lines(
      "//@version=5",
      'strategy("RSI >=")',
      "if ta.rsi(close, 14) >= 55",
      '    strategy.entry("L", strategy.long)',
    ),
  },
  {
    name: "mtf-lookahead-on-with-offset",
    status: "fully-mapped",
    source: lines(
      "//@version=5",
      'strategy("Daily trend, H1 entries")',
      'dailyUp = request.security(syminfo.tickerid, "D", (close > ta.sma(close, 9))[1], lookahead = barmerge.lookahead_on)',
      "if dailyUp",
      '    strategy.entry("L", strategy.long)',
      'strategy.exit("X", "L", stop=strategy.position_avg_price * (1 - 0.005), limit=strategy.position_avg_price * (1 + 0.01))',
    ),
  },
  {
    name: "mtf-default-lookahead",
    status: "mapped-with-warnings",
    source: lines(
      "//@version=5",
      'strategy("Daily trend, default lookahead")',
      'dailyUp = request.security(syminfo.tickerid, "D", close > ta.sma(close, 9))',
      "if dailyUp",
      '    strategy.entry("L", strategy.long)',
      'strategy.exit("X", "L", stop=strategy.position_avg_price * (1 - 0.005), limit=strategy.position_avg_price * (1 + 0.01))',
    ),
  },
  {
    name: "mtf-lookahead-off-with-offset",
    status: "fully-mapped",
    source: lines(
      "//@version=5",
      'strategy("Daily trend, one bar back")',
      'dailyUp = request.security(syminfo.tickerid, "D", (close > ta.sma(close, 9))[1], lookahead = barmerge.lookahead_off)',
      "if dailyUp",
      '    strategy.entry("L", strategy.long)',
      'strategy.exit("X", "L", stop=strategy.position_avg_price * (1 - 0.005), limit=strategy.position_avg_price * (1 + 0.01))',
    ),
  },
  {
    name: "mtf-lookahead-on-future-leak",
    status: "needs-manual-editing",
    source: lines(
      "//@version=5",
      'strategy("Leaky daily")',
      'dailyUp = request.security(syminfo.tickerid, "D", close > ta.sma(close, 9), lookahead = barmerge.lookahead_on)',
      "if dailyUp",
      '    strategy.entry("L", strategy.long)',
    ),
  },
  {
    name: "mtf-mixed-timeframe-compare",
    status: "needs-manual-editing",
    source: lines(
      "//@version=5",
      'strategy("Mixed")',
      'dailyEma = request.security(syminfo.tickerid, "D", ta.ema(close, 50))',
      "if close > dailyEma",
      '    strategy.entry("L", strategy.long)',
    ),
  },
  {
    name: "mtf-and-across-timeframes",
    status: "mapped-with-warnings",
    source: lines(
      "//@version=5",
      'strategy("Daily filter and H1 trigger")',
      'dailyUp = request.security(syminfo.tickerid, "D", close > ta.sma(close, 20))',
      "if dailyUp and ta.crossover(close, ta.ema(close, 20))",
      '    strategy.entry("L", strategy.long)',
      'strategy.exit("X", "L", stop=strategy.position_avg_price * (1 - 0.01), limit=strategy.position_avg_price * (1 + 0.02))',
    ),
  },
  {
    name: "other-symbol",
    status: "needs-manual-editing",
    source: lines(
      "//@version=5",
      'strategy("Correlation")',
      'spx = request.security("SP:SPX", "D", close > ta.sma(close, 50))',
      "if spx",
      '    strategy.entry("L", strategy.long)',
    ),
  },
  {
    name: "gaps-on",
    status: "needs-manual-editing",
    source: lines(
      "//@version=5",
      'strategy("Gaps")',
      'd = request.security(syminfo.tickerid, "D", close > ta.sma(close, 20), gaps = barmerge.gaps_on)',
      "if d",
      '    strategy.entry("L", strategy.long)',
    ),
  },
  {
    name: "lower-timeframe-request",
    status: "needs-manual-editing",
    source: lines(
      "//@version=5",
      'strategy("Intrabar")',
      'ltf = request.security_lower_tf(syminfo.tickerid, "1", close)',
      "if ta.crossover(close, ta.ema(close, 20))",
      '    strategy.entry("L", strategy.long)',
    ),
  },
  {
    name: "stateful-setup-machine",
    status: "needs-manual-editing",
    source: lines(
      "//@version=5",
      'strategy("Stateful setup")',
      "var bool setup = false",
      "if ta.crossover(close, ta.ema(close, 50))",
      "    setup := true",
      "if setup and ta.rsi(close, 14) < 40",
      '    strategy.entry("L", strategy.long)',
      "    setup := false",
    ),
  },
  {
    name: "both-directions",
    status: "needs-manual-editing",
    source: lines(
      "//@version=5",
      'strategy("Both")',
      "if ta.crossover(close, ta.ema(close, 20))",
      '    strategy.entry("L", strategy.long)',
      "if ta.crossunder(close, ta.ema(close, 20))",
      '    strategy.entry("S", strategy.short)',
    ),
  },
  {
    name: "process-orders-on-close",
    status: "needs-manual-editing",
    source: lines(
      "//@version=5",
      'strategy("On close", process_orders_on_close = true, pyramiding = 3)',
      "if ta.crossover(close, ta.ema(close, 20))",
      '    strategy.entry("L", strategy.long)',
    ),
  },
  {
    name: "limit-entry",
    status: "unsupported",
    source: lines(
      "//@version=5",
      'strategy("Limit")',
      "if ta.crossover(close, ta.ema(close, 20))",
      '    strategy.entry("L", strategy.long, limit = close * 0.99)',
    ),
  },
  {
    name: "realtime-state",
    status: "needs-manual-editing",
    source: lines(
      "//@version=5",
      'strategy("Realtime")',
      "if barstate.isrealtime and ta.crossover(close, ta.ema(close, 20))",
      '    strategy.entry("L", strategy.long)',
    ),
  },
  {
    name: "indicator-only",
    status: "needs-clarification",
    source: lines(
      "//@version=5",
      'indicator("Signals")',
      "bull = ta.crossover(ta.ema(close, 9), ta.ema(close, 21))",
      'plotshape(bull, "Bull")',
      'alertcondition(bull, "Bull cross")',
    ),
  },
  {
    name: "library",
    status: "rejected",
    source: lines("//@version=5", 'library("Utils")', "export f(x) => x * 2"),
  },
  {
    name: "pine-v4",
    status: "unsupported",
    source: lines(
      "//@version=4",
      'strategy("Old")',
      "if crossover(ema(close, 9), ema(close, 21))",
      '    strategy.entry("L", strategy.long)',
    ),
  },
  {
    name: "no-version",
    status: "unsupported",
    source: lines('strategy("Unversioned")', 'strategy.entry("L", strategy.long)'),
  },
  {
    name: "unterminated-string",
    status: "rejected",
    source: lines("//@version=5", 'strategy("Broken)', 'strategy.entry("L", strategy.long)'),
  },
  {
    name: "loops-and-functions",
    status: "needs-manual-editing",
    source: lines(
      "//@version=5",
      'strategy("Loops")',
      "f(x) => x + 1",
      "for i = 0 to 10",
      "    x = i",
      "if ta.crossover(close, ta.ema(close, 20))",
      '    strategy.entry("L", strategy.long)',
    ),
  },
  {
    name: "bullish-candle-pattern",
    status: "needs-clarification",
    source: lines(
      "//@version=5",
      'strategy("Candle")',
      "if close > open and ta.rsi(close, 14) > 50",
      '    strategy.entry("L", strategy.long)',
    ),
  },
  {
    name: "hostile-looking-text-is-only-data",
    status: "needs-manual-editing",
    source: lines(
      "//@version=5",
      'strategy("x")',
      'eval("process.exit(1)")',
      "title = \"require('fs').rmSync('/')\"",
      "if ta.crossover(close, ta.ema(close, 20))",
      '    strategy.entry("L", strategy.long)',
    ),
  },
];
