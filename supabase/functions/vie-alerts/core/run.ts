/**
 * One evaluation pass and one delivery pass, over an injected store. No Deno, no
 * supabase-js: the same code runs in the Edge Function and in bun tests (against an
 * in-memory store and against the real local database through `repo.ts`).
 *
 * Bounded work per run: at most `maxPairs` rule x market evaluations and `deliveryBatch`
 * deliveries; anything beyond is left for the next run and counted in the run stats.
 * A failure on one rule x market is recorded and the pass continues (status "partial").
 */
import { backoffMs, deliveryVerdict } from "./delivery.ts";
import { evaluateMarket, latestClosedWindowStart, type MarketDecision } from "./evaluate.ts";
import {
  alertMessage,
  buildEvidence,
  decideLifecycle,
  type LifecycleDecision,
  type OpenEpisode,
  type PriorState,
} from "./lifecycle.ts";
import { recurrenceOf, type PriorEpisode } from "./recurrence.ts";
import {
  DAY_MS,
  type Market,
  type Observation,
  SIGNAL_RULE,
  type SignalPolicy,
  type AlertTimeframe,
  TIMEFRAMES,
  type UserRule,
} from "./types.ts";

export interface RuleWithMarkets {
  rule: UserRule;
  markets: Market[];
}

export interface ClaimedDelivery {
  deliveryId: string;
  attempt: number;
  eventId: string;
  eventStatus: "open" | "expired" | "invalidated";
  expiresAtMs: number;
  ruleEnabled: boolean;
  quietStartMinute: number | null;
  quietEndMinute: number | null;
}

export interface ApplyResult {
  status:
    | "applied"
    | "replayed"
    | "deduplicated"
    | "nothing_open"
    | "rule_gone"
    | "rule_disabled"
    | "rule_changed";
  eventId?: string | null;
}

/** Everything the passes need from persistence. `repo.ts` implements it over Postgres. */
export interface AlertStore {
  startRun(): Promise<string>;
  finishRun(
    id: string,
    status: RunStatus,
    stats: Record<string, number>,
    errors: string[],
  ): Promise<void>;
  expireDue(): Promise<number>;
  enabledRules(limit: number): Promise<RuleWithMarkets[]>;
  observations(
    instrumentIds: string[],
    timeframe: AlertTimeframe,
    fromMs: number,
    toMs: number,
  ): Promise<Observation[]>;
  priorState(
    ruleId: string,
    marketKey: string,
  ): Promise<PriorState & { open: (OpenEpisode & { referenceVenue: string | null }) | null }>;
  priorEpisodes(
    userId: string,
    marketKey: string,
    timeframe: AlertTimeframe,
    sinceMs: number,
  ): Promise<PriorEpisode[]>;
  apply(
    rule: UserRule,
    marketKey: string,
    windowStartMs: number,
    outcome: string,
    action: "open" | "extend" | "invalidate" | "none",
    payload: Record<string, unknown>,
  ): Promise<ApplyResult>;
  claimDeliveries(limit: number, leaseSeconds: number): Promise<ClaimedDelivery[]>;
  finishDelivery(
    id: string,
    attempt: number,
    result: "delivered" | "failed" | "suppressed",
    error: string | null,
    reason: string | null,
    retryAfterSeconds: number | null,
  ): Promise<"ok" | "stale">;
}

export type RunStatus = "succeeded" | "partial" | "failed" | "refused";

export interface RunOptions {
  nowMs: number;
  policy: SignalPolicy;
  maxRules?: number;
  maxPairs?: number;
}

export interface EvaluationReport {
  runId: string;
  status: RunStatus;
  stats: Record<string, number>;
  errors: string[];
}

const bump = (stats: Record<string, number>, key: string, by = 1) =>
  (stats[key] = (stats[key] ?? 0) + by);

/** Errors are reported by kind and identifiers only: never values, keys or user data. */
const describe = (e: unknown) => (e instanceof Error ? e.message : String(e)).slice(0, 200);

function bestVenue(decision: MarketDecision) {
  return decision.venues
    .filter((v) => v.state === "qualified" && v.multiple !== null)
    .sort((a, b) => (b.multiple as number) - (a.multiple as number))[0];
}

export function buildPayload(
  decision: MarketDecision,
  lifecycle: LifecycleDecision,
  rule: UserRule,
  market: Market,
  policy: SignalPolicy,
  nowMs: number,
  recurrence: ReturnType<typeof recurrenceOf> | null,
  referenceVenue: string | null,
): Record<string, unknown> {
  const evidence = buildEvidence(decision, rule, market, policy, nowMs);
  const detail = {
    outcome: decision.outcome,
    suppression: decision.reason,
    qualifyingVenues: decision.qualifyingVenues,
    blockedVenues: decision.blockedVenues,
    venues: decision.venues.map((v) => ({
      venue: v.venue,
      state: v.state,
      multiple: v.multiple,
      sampleCount: v.sampleCount,
      failedGate: v.gates.find((g) => !g.passed) ?? null,
    })),
  };
  const best = bestVenue(decision);
  const action = lifecycle.action;
  const ref = referenceVenue ?? best?.venue ?? null;
  const refClose = decision.venues.find((v) => v.venue === ref)?.closePrice ?? null;
  const base = { detail };
  switch (action.kind) {
    case "open": {
      const msg = alertMessage(evidence);
      return {
        ...base,
        signal_rule_id: SIGNAL_RULE.id,
        signal_rule_version: SIGNAL_RULE.version,
        product_type: market.productType,
        base_asset: market.baseAsset,
        quote_asset: market.quoteAsset,
        dedupe_key: action.dedupeKey,
        expires_at: new Date(action.expiresAtMs).toISOString(),
        peak_multiple: best?.multiple ?? null,
        severity: evidence.severity,
        synthetic: decision.synthetic,
        reference_venue: ref,
        first_close: refClose,
        title: msg.title,
        body: msg.body,
        evidence,
        recurrence: recurrence ?? {},
      };
    }
    case "extend":
      return {
        ...base,
        event_id: action.eventId,
        expires_at: new Date(action.expiresAtMs).toISOString(),
        peak_multiple: best?.multiple ?? null,
        last_close: refClose,
        evidence,
      };
    case "invalidate":
      return { ...base, event_id: action.eventId, reason: action.reason };
    default:
      return base;
  }
}

export async function runEvaluation(
  store: AlertStore,
  opts: RunOptions,
): Promise<EvaluationReport> {
  const { nowMs, policy } = opts;
  const maxPairs = opts.maxPairs ?? 2000;
  const stats: Record<string, number> = {};
  const errors: string[] = [];
  const runId = await store.startRun();
  let status: RunStatus = "succeeded";
  try {
    bump(stats, "expired", await store.expireDue());
    const rules = await store.enabledRules(opts.maxRules ?? 5000);
    bump(stats, "rules", rules.length);

    // One observation read per timeframe, covering every instrument any rule needs.
    const byTimeframe = new Map<AlertTimeframe, Set<string>>();
    for (const { rule, markets } of rules) {
      const set = byTimeframe.get(rule.timeframe) ?? new Set<string>();
      for (const m of markets) for (const i of m.instruments) set.add(i.instrumentId);
      byTimeframe.set(rule.timeframe, set);
    }
    const observed = new Map<AlertTimeframe, Map<string, Observation[]>>();
    for (const [tf, ids] of byTimeframe) {
      const window = latestClosedWindowStart(nowMs, TIMEFRAMES[tf]);
      const list = ids.size
        ? await store.observations([...ids], tf, window - 7 * DAY_MS, window + TIMEFRAMES[tf])
        : [];
      const map = new Map<string, Observation[]>();
      for (const o of list)
        (map.get(o.instrumentId) ?? map.set(o.instrumentId, []).get(o.instrumentId)!).push(o);
      observed.set(tf, map);
      bump(stats, "observations", list.length);
    }

    let pairs = 0;
    for (const { rule, markets } of rules) {
      for (const market of markets) {
        if (pairs >= maxPairs) {
          bump(stats, "deferred");
          continue;
        }
        pairs += 1;
        try {
          const decision = evaluateMarket(
            market,
            observed.get(rule.timeframe) ?? new Map(),
            rule,
            policy,
            nowMs,
          );
          const prior = await store.priorState(rule.id, market.key);
          const lifecycle = await decideLifecycle(decision, rule, market.key, prior, nowMs);
          const recurrence =
            lifecycle.action.kind === "open"
              ? recurrenceOf(
                  decision.windowStartMs,
                  await store.priorEpisodes(
                    rule.userId,
                    market.key,
                    rule.timeframe,
                    decision.windowStartMs - 30 * DAY_MS,
                  ),
                )
              : null;
          const payload = buildPayload(
            decision,
            lifecycle,
            rule,
            market,
            policy,
            nowMs,
            recurrence,
            prior.open?.referenceVenue ?? null,
          );
          const result = await store.apply(
            rule,
            market.key,
            decision.windowStartMs,
            lifecycle.outcome,
            lifecycle.action.kind,
            payload,
          );
          bump(stats, `outcome.${result.status === "applied" ? lifecycle.outcome : result.status}`);
        } catch (e) {
          status = "partial";
          bump(stats, "errors");
          errors.push(`rule ${rule.id} market ${market.key}: ${describe(e)}`);
        }
      }
    }
    bump(stats, "pairs", pairs);
  } catch (e) {
    status = "failed";
    errors.push(describe(e));
  }
  await store.finishRun(runId, status, stats, errors.slice(0, 50));
  return { runId, status, stats, errors };
}

/**
 * In-app delivery: marking the alert delivered is what makes it appear in the user's alert
 * inbox. The only way it can fail is the database write itself, which is retried with
 * bounded backoff; after five attempts the row stays `failed` with its last error.
 */
export async function runDelivery(
  store: AlertStore,
  nowMs: number,
  batch = 100,
): Promise<{ stats: Record<string, number>; errors: string[] }> {
  const stats: Record<string, number> = {};
  const errors: string[] = [];
  const claimed = await store.claimDeliveries(batch, 60);
  for (const d of claimed) {
    const verdict = deliveryVerdict({
      nowMs,
      eventStatus: d.eventStatus,
      expiresAtMs: d.expiresAtMs,
      ruleEnabled: d.ruleEnabled,
      quietStartMinute: d.quietStartMinute,
      quietEndMinute: d.quietEndMinute,
    });
    try {
      // Suppressed (quiet window, expired, closed, rule disabled) means "not pushed to the
      // inbox"; the alert itself stays in the user's history with the reason shown.
      const r =
        verdict.kind === "deliver"
          ? await store.finishDelivery(d.deliveryId, d.attempt, "delivered", null, null, null)
          : await store.finishDelivery(
              d.deliveryId,
              d.attempt,
              "suppressed",
              null,
              verdict.reason,
              null,
            );
      bump(
        stats,
        r === "stale"
          ? "stale"
          : verdict.kind === "deliver"
            ? "delivered"
            : `suppressed.${verdict.reason}`,
      );
    } catch (e) {
      bump(stats, "failed");
      errors.push(`delivery ${d.deliveryId}: ${describe(e)}`);
      try {
        await store.finishDelivery(
          d.deliveryId,
          d.attempt,
          "failed",
          describe(e),
          null,
          Math.round(backoffMs(d.attempt) / 1000),
        );
      } catch {
        // The lease expires and the attempt (already counted) is retried by a later run.
      }
    }
  }
  bump(stats, "claimed", claimed.length);
  return { stats, errors };
}
