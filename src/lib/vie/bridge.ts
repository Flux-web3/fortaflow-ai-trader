/**
 * The one door between VIE contract data and the existing Quant Engine (`runBacktest`).
 *
 * The engine keeps its `Candle` tuple unchanged. This bridge validates canonical instrument
 * identity and provenance, authorises every provider × venue × product × channel scope, assesses
 * source order before sorting, and admits only final bars with usable quality.
 */
import type { Candle } from "../marketData/types";
import { toEngineNumber } from "./decimal";
import type { Decision, EntitlementRegistry, Environment, Profile } from "./entitlements";
import { EntitlementDenied } from "./entitlements";
import type { CandleEvent } from "./events";
import { parseInstrumentId } from "./instrument";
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
  attribution: string[];
}

export class BridgeError extends Error {
  override name = "BridgeError";
}

export function toEngineCandles(events: readonly CandleEvent[], req: BridgeRequest): BridgeResult {
  const first = events[0];
  if (!first) throw new BridgeError("no candles");
  const identity = parseInstrumentId(first.instrumentId);
  if (!identity) throw new BridgeError("instrument identity is not canonical");

  for (const event of events) {
    if (event.instrumentId !== first.instrumentId || event.intervalMs !== first.intervalMs) {
      throw new BridgeError("a backtest series must be one instrument at one interval");
    }
    if (event.provenance.venue !== identity.venue) {
      throw new BridgeError("event provenance venue does not match instrument identity");
    }
    if (!event.provenance.provider.trim() || !event.provenance.channel.trim()) {
      throw new BridgeError("provider and channel provenance are required");
    }
    if (!event.provenance.sourceSchemaVersion.trim()) {
      throw new BridgeError("source schema version is required");
    }
  }

  const scopes = new Map<string, { provider: string; channel: string }>();
  for (const event of events) {
    const key = JSON.stringify([
      event.provenance.provider,
      identity.venue,
      identity.productType,
      event.provenance.channel,
    ]);
    scopes.set(key, {
      provider: event.provenance.provider,
      channel: event.provenance.channel,
    });
  }

  const decisions: Decision[] = [...scopes.values()].map(({ provider, channel }) =>
    req.registry.authorise({
      provider,
      dataset: req.dataset,
      operation: "backtest",
      profile: req.profile,
      environment: req.environment,
      venue: identity.venue,
      productType: identity.productType,
      channel,
      ...(req.userId !== undefined ? { userId: req.userId } : {}),
      at: req.at,
    }),
  );
  const denied = decisions.find((decision) => !decision.allowed);
  if (denied) throw new EntitlementDenied(denied);

  // Assess the original source order first. Sorting before this point would erase evidence.
  const report = assessCandleSeries(events);
  const orderedEvents = [...report.events].sort((a, b) => a.openTimeMs - b.openTimeMs);
  let notFinal = 0;
  let flagged = 0;
  const candles: Candle[] = [];
  let volumeIsTraded = true;

  for (const event of orderedEvents) {
    if (!event.final) {
      notFinal += 1;
      continue;
    }
    if (!isUsable(event.quality)) {
      flagged += 1;
      continue;
    }
    const traded = event.volumeSemantics === "traded" && event.baseVolume !== null;
    if (!traded) volumeIsTraded = false;
    candles.push([
      event.openTimeMs,
      toEngineNumber(event.open),
      toEngineNumber(event.high),
      toEngineNumber(event.low),
      toEngineNumber(event.close),
      traded && event.baseVolume !== null ? toEngineNumber(event.baseVolume) : 0,
    ]);
  }

  const attribution = [
    ...new Set(
      decisions
        .map(
          (decision) =>
            req.registry.entitlements.find(
              (entitlement) => entitlement.id === decision.entitlementId,
            )?.attribution,
        )
        .filter((value): value is string => typeof value === "string"),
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
