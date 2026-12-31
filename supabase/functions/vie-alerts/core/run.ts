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
    | "episode_closed"
    | "deduplicated"
    | "nothing_open"
    | "rule_gone"
    | "rule_disabled"
    | "rule_changed"
    | "lease_lost";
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
  /** The single evaluation lease (fencing): only its holder's writes take effect. */
  acquireLease(runId: string, seconds: number): Promise<boolean>;
  renewLease(runId: string, seconds: number): Promise<boolean>;
  releaseLease(runId: string): Promise<void>;
  /** Wall-clock expiry sweep; -1 when the run no longer holds the lease. */
  expireDue(runId: string): Promise<number>;
  enabledRules(limit: number): Promise<RuleWithMarkets[]>;
  observations(
    instrumentIds: string[],
    timeframe: AlertTimeframe,
    fromMs: number,
    toMs: number,
  ): Promise<Observation[]>;
  /** The episode state for a rule x market, and the newest window already evaluated for
   *  it under this rule version (undefined/null: never evaluated under it, so no missed
   *  windows are recovered). */
  priorState(
    ruleId: string,
    marketKey: string,
    ruleVersion: number,
  ): Promise<
    PriorState & {
      open: (OpenEpisode & { referenceVenue: string | null }) | null;
      lastEvaluatedWindowStartMs?: number | null;
    }
  >;
  priorEpisodes(
    userId: string,
    marketKey: string,
    timeframe: AlertTimeframe,
    sinceMs: number,
  ): Promise<PriorEpisode[]>;
  apply(
    runId: string,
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
  /** Upper bound on window evaluations in one run (each recovered window counts). */
  maxPairs?: number;
  /** Most windows evaluated per rule x market in one run, the latest included. */
  recoveryWindows?: number;
  /** Evaluation lease length; renewed before every rule x market. */
  leaseSeconds?: number;
}

/** Long enough for a bounded run; a crashed run's lease frees itself within this. */
export const LEASE_SECONDS = 120;

class LeaseLost extends Error {
  constructor() {
    super("evaluation lease lost: another run holds it; stopped without further writes");
  }
}

/**
 * Missed-window recovery bound (NFR-003 NAC-003.2/003.4, AC-VIE-08). A run evaluates, per
 * rule x market, the windows after the newest one already evaluated, oldest first, up to
 * this many (the latest closed window included). Older missed windows are never scanned:
 * they are counted as `windows_beyond_horizon` in the run log. A rule never evaluated
 * before starts at the latest window (no back-fill).
 */
export const MAX_RECOVERY_WINDOWS = 12;

export function windowsToEvaluate(
  latestStartMs: number,
  timeframeMs: number,
  lastEvaluatedStartMs: number | null | undefined,
  limit: number,
): { windows: number[]; beyondHorizon: number } {
  if (!Number.isInteger(limit) || limit < 1) throw new Error("recovery limit must be >= 1");
  if (lastEvaluatedStartMs == null || lastEvaluatedStartMs >= latestStartMs) {
    return { windows: [latestStartMs], beyondHorizon: 0 };
  }
  const missed = Math.floor((latestStartMs - lastEvaluatedStartMs) / timeframeMs);
  const n = Math.min(Math.max(missed, 1), limit);
  const windows = Array.from({ length: n }, (_, i) => latestStartMs - (n - 1 - i) * timeframeMs);
  return { windows, beyondHorizon: Math.max(missed - n, 0) };
}

/**
 * Point-in-time view: a window is judged at its own deadline (its end plus the freshness
 * limit) or now, whichever is earlier, on only the observations received by then. A live
 * window evaluated on time sees exactly what it always did; a recovered window sees what a
 * timely run would have seen, never data that arrived later (no look-ahead).
 */
export function asOfFor(
  windowStartMs: number,
  timeframeMs: number,
  maxLagMs: number,
  nowMs: number,
) {
  return Math.min(nowMs, windowStartMs + timeframeMs + maxLagMs);
}

function pointInTime(
  byInstrument: Map<string, Observation[]>,
  market: Market,
  asOfMs: number,
): Map<string, Observation[]> {
  const out = new Map<string, Observation[]>();
  for (const { instrumentId } of market.instruments) {
    const rows = byInstrument.get(instrumentId);
    if (rows)
      out.set(
        instrumentId,
        rows.filter((o) => o.receiveTimeMs <= asOfMs),
      );
  }
  return out;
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
  asOfMs: number = nowMs,
  recovered = false,
): Record<string, unknown> {
  const evidence = buildEvidence(decision, rule, market, policy, nowMs, asOfMs, recovered);
  const detail = {
    asOfMs,
    recovered,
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
  const maxEvaluations = opts.maxPairs ?? 2000;
  const recoveryWindows = opts.recoveryWindows ?? MAX_RECOVERY_WINDOWS;
  const stats: Record<string, number> = {};
  const errors: string[] = [];
  const leaseSeconds = opts.leaseSeconds ?? LEASE_SECONDS;
  const runId = await store.startRun();
  // One evaluator at a time: a run that cannot take the lease writes nothing and is logged
  // as refused (another run is in progress, e.g. a slow run or an overlapping catch-up).
  if (!(await store.acquireLease(runId, leaseSeconds))) {
    const refused = { lease_held: 1 };
    await store.finishRun(runId, "refused", refused, []);
    return { runId, status: "refused", stats: refused, errors: [] };
  }
  let status: RunStatus = "succeeded";
  try {
    const rules = await store.enabledRules(opts.maxRules ?? 5000);
    bump(stats, "rules", rules.length);

    // One bounded observation read per timeframe: seven days before the oldest window a
    // run may recover, through the latest closed window.
    const byTimeframe = new Map<AlertTimeframe, Set<string>>();
    for (const { rule, markets } of rules) {
      const set = byTimeframe.get(rule.timeframe) ?? new Set<string>();
      for (const m of markets) for (const i of m.instruments) set.add(i.instrumentId);
      byTimeframe.set(rule.timeframe, set);
    }
    const observed = new Map<AlertTimeframe, Map<string, Observation[]>>();
    for (const [tf, ids] of byTimeframe) {
      const tfMs = TIMEFRAMES[tf];
      const latest = latestClosedWindowStart(nowMs, tfMs);
      const oldest = latest - (recoveryWindows - 1) * tfMs;
      const list = ids.size
        ? await store.observations([...ids], tf, oldest - 7 * DAY_MS, latest + tfMs)
        : [];
      const map = new Map<string, Observation[]>();
      for (const o of list)
        (map.get(o.instrumentId) ?? map.set(o.instrumentId, []).get(o.instrumentId)!).push(o);
      observed.set(tf, map);
      bump(stats, "observations", list.length);
    }

    let evaluations = 0;
    let pairs = 0;
    for (const { rule, markets } of rules) {
      const tfMs = TIMEFRAMES[rule.timeframe];
      const latest = latestClosedWindowStart(nowMs, tfMs);
      for (const market of markets) {
        if (evaluations >= maxEvaluations) {
          bump(stats, "deferred");
          continue;
        }
        pairs += 1;
        if (!(await store.renewLease(runId, leaseSeconds))) throw new LeaseLost();
        try {
          let prior = await store.priorState(rule.id, market.key, rule.version);
          const plan = windowsToEvaluate(
            latest,
            tfMs,
            prior.lastEvaluatedWindowStartMs,
            recoveryWindows,
          );
          if (plan.beyondHorizon) bump(stats, "windows_beyond_horizon", plan.beyondHorizon);
          for (const [i, windowStart] of plan.windows.entries()) {
            if (evaluations >= maxEvaluations) {
              bump(stats, "deferred");
              break;
            }
            evaluations += 1;
            if (windowStart < latest) bump(stats, "windows_recovered");
            const asOf = asOfFor(windowStart, tfMs, policy.maxLagMs, nowMs);
            // Judged at a past instant (a recovered window, or the latest window when the
            // run itself is past that window's deadline): flagged in the evidence.
            const recovered = asOf < nowMs;
            const all = observed.get(rule.timeframe) ?? new Map<string, Observation[]>();
            const decision = evaluateMarket(
              market,
              asOf < nowMs ? pointInTime(all, market, asOf) : all,
              rule,
              policy,
              asOf,
              windowStart,
            );
            if (i > 0) prior = await store.priorState(rule.id, market.key, rule.version);
            // At most one re-decision: an extend/invalidate whose episode closed in the
            // meantime is refused by the database without recording the window, and is
            // decided again on the true state (a new episode, cooldown, or nothing).
            let label = "";
            for (let attempt = 0; attempt < 2; attempt += 1) {
              const lifecycle = await decideLifecycle(decision, rule, market.key, prior);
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
                asOf,
                recovered,
              );
              const result = await store.apply(
                runId,
                rule,
                market.key,
                decision.windowStartMs,
                lifecycle.outcome,
                lifecycle.action.kind,
                payload,
              );
              if (result.status === "lease_lost") throw new LeaseLost();
              label = result.status === "applied" ? lifecycle.outcome : result.status;
              if (result.status !== "episode_closed") break;
              bump(stats, "redecided");
              prior = await store.priorState(rule.id, market.key, rule.version);
            }
            bump(stats, `outcome.${label}`);
          }
        } catch (e) {
          if (e instanceof LeaseLost) throw e;
          status = "partial";
          bump(stats, "errors");
          errors.push(`rule ${rule.id} market ${market.key}: ${describe(e)}`);
        }
      }
    }
    bump(stats, "pairs", pairs);
    bump(stats, "windows", evaluations);
    // Wall-clock expiry runs AFTER the windows are applied, so an episode the latest (or a
    // recovered) window extends is never closed first and re-raised as a duplicate.
    const expired = await store.expireDue(runId);
    if (expired < 0) throw new LeaseLost();
    bump(stats, "expired", expired);
  } catch (e) {
    // Losing the lease stops the run with nothing half-applied: every write it made was
    // fenced and complete; the remaining windows are left for the lease holder.
    status = e instanceof LeaseLost ? "partial" : "failed";
    if (e instanceof LeaseLost) bump(stats, "lease_lost");
    errors.push(describe(e));
  } finally {
    await store.releaseLease(runId).catch(() => undefined);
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
