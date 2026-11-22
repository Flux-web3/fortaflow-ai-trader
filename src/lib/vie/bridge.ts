/**
 * The one door between VIE contract data and the existing Quant Engine (`runBacktest`).
 *
 * The engine keeps its `Candle` tuple, `[openTimeMs, o, h, l, c, volume]`, unchanged
 * (FFB-092 §1). This bridge is the only place a contract decimal becomes a float, and it
 * admits a bar only when all three hold:
 *   1. the entitlement registry allows `backtest` for every provider in the series, for
 *      this user, profile and environment (deny by default; the decision is returned);
 *   2. the bar is final and its quality is usable (`ok`); flagged bars are excluded and
 *      counted, never repaired;
 *   3. the series is one instrument at one interval.
 * Volume is passed through only when it is traded volume; otherwise it is 0, with
 * `volumeIsTraded: false` reported so a volume-reading strategy can be refused upstream.
 */
import type { Candle } from "../marketData/types";
import { toEngineNumber } from "./decimal";
import type { Decision, EntitlementRegistry, Environment, Profile } from "./entitlements";
import { EntitlementDenied } from "./entitlements";
import type { CandleEvent } from "./events";
import { isUsable } from "./quality";
import { assessCandleSeries } from "./series";

export interface BridgeRequest {
  registry: EntitlementRegistry;
  dataset: string;
  profile: Profile;
  environment: Environment;
  userId?: string;
  at: Date;
}

export interface BridgeResult {
  candles: Candle[];
  instrumentId: string;
  intervalMs: number;
  decisions: Decision[];
  excluded: { notFinal: number; flagged: number };
  gaps: number[];
  volumeIsTraded: boolean;
  /** Attribution lines the registry requires to accompany any display of this run. */
  attribution: string[];
}

export class BridgeError extends Error {
  override name = "BridgeError";
}

export function toEngineCandles(events: readonly CandleEvent[], req: BridgeRequest): BridgeResult {
  const first = events[0];
  if (!first) throw new BridgeError("no candles");
  for (const e of events) {
    if (e.instrumentId !== first.instrumentId || e.intervalMs !== first.intervalMs) {
      throw new BridgeError("a backtest series must be one instrument at one interval");
    }
  }

  const providers = [...new Set(events.map((e) => e.provenance.provider))].sort();
  const venue = first.provenance.venue;
  const decisions = providers.map((provider) =>
    req.registry.authorise({
      provider,
      dataset: req.dataset,
      operation: "backtest",
      profile: req.profile,
      environment: req.environment,
      ...(req.userId !== undefined ? { userId: req.userId } : {}),
      ...(venue === "binance" || venue === "bybit" || venue === "okx" ? { venue } : {}),
      at: req.at,
    }),
  );
  const denied = decisions.find((d) => !d.allowed);
  if (denied) throw new EntitlementDenied(denied);

  const report = assessCandleSeries([...events].sort((a, b) => a.openTimeMs - b.openTimeMs));
  let notFinal = 0;
  let flagged = 0;
  const candles: Candle[] = [];
  let volumeIsTraded = true;
  for (const e of report.events) {
    if (!e.final) {
      notFinal += 1;
      continue;
    }
    if (!isUsable(e.quality)) {
      flagged += 1;
      continue;
    }
    const traded = e.volumeSemantics === "traded" && e.baseVolume !== null;
    if (!traded) volumeIsTraded = false;
    candles.push([
      e.openTimeMs,
      toEngineNumber(e.open),
      toEngineNumber(e.high),
      toEngineNumber(e.low),
      toEngineNumber(e.close),
      traded && e.baseVolume !== null ? toEngineNumber(e.baseVolume) : 0,
    ]);
  }

  const attribution = [
    ...new Set(
      decisions
        .map((d) => req.registry.entitlements.find((x) => x.id === d.entitlementId)?.attribution)
        .filter((a): a is string => typeof a === "string"),
    ),
  ];

  return {
    candles,
    instrumentId: first.instrumentId,
    intervalMs: first.intervalMs,
    decisions,
    excluded: { notFinal, flagged },
    gaps: report.gaps,
    volumeIsTraded,
    attribution,
  };
}
