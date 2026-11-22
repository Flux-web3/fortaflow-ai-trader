/**
 * Personal, local backtest on a downloaded Binance Vision kline CSV (VIE P1 entitlement).
 *
 *   bun scripts/vie-personal-backtest.ts --file BTCUSDT-1h-2025-01.csv --symbol BTCUSDT \
 *     --base BTC --quote USDT --interval 1h --strategy strategy.json
 *
 * Makes no network request and writes nothing. Results are for your own research only
 * (Binance Vision Dataset Terms §4.1–4.2): no live execution, no signals to others.
 */
import { readFileSync } from "node:fs";
import { LOCAL_OWNER_SCOPE_ID, runPersonalVisionBacktest } from "../src/lib/vie/personal";

const args = new Map<string, string>();
for (let i = 2; i < process.argv.length; i += 2) {
  args.set(String(process.argv[i]).replace(/^--/, ""), String(process.argv[i + 1]));
}
const need = (k: string) => {
  const v = args.get(k);
  if (!v) throw new Error(`--${k} is required`);
  return v;
};
const out = runPersonalVisionBacktest({
  ownerUserId: LOCAL_OWNER_SCOPE_ID,
  userId: LOCAL_OWNER_SCOPE_ID,
  csvText: readFileSync(need("file"), "utf8"),
  symbol: need("symbol"),
  baseAsset: need("base"),
  quoteAsset: need("quote"),
  interval: need("interval"),
  strategy: JSON.parse(readFileSync(need("strategy"), "utf8")),
  initialCapital: Number(args.get("capital") ?? 10_000),
  riskPerTradePct: Number(args.get("risk") ?? 1),
});
console.log(
  JSON.stringify(
    {
      bars: out.bridge.candles.length,
      rejectedRows: out.rejectedRows,
      excluded: out.bridge.excluded,
      gaps: out.bridge.gaps.length,
      attribution: out.bridge.attribution,
      trades: out.result.trades.length,
      metrics: out.result.metrics,
    },
    null,
    2,
  ),
);
