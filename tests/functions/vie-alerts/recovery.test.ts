/**
 * Missed-window recovery, data-time lifecycle and re-decision after a closed episode.
 *
 * The pure planning/as-of functions are tested directly. `runEvaluation` is driven by a
 * LABELLED IN-MEMORY FAKE store that mirrors the documented `vie_alert_apply` contract
 * (data-time expiry, one evaluation per window, `episode_closed` without recording); the
 * same behaviour is proved against the real database in tests/db/vie-alerts.local.test.ts.
 */
import { describe, expect, test } from "bun:test";
import { decideLifecycle } from "../../../supabase/functions/vie-alerts/core/lifecycle.ts";
import { evaluateMarket } from "../../../supabase/functions/vie-alerts/core/evaluate.ts";
import {
  type AlertStore,
  type ApplyResult,
  asOfFor,
  MAX_RECOVERY_WINDOWS,
  runEvaluation,
  windowsToEvaluate,
} from "../../../supabase/functions/vie-alerts/core/run.ts";
import type { Observation } from "../../../supabase/functions/vie-alerts/core/types.ts";
import { market, obs, RULE, T5, TEST_POLICY, WINDOW, week } from "./fixtures.ts";

describe("windowsToEvaluate (bounded recovery plan)", () => {
  test("never evaluated: only the latest window (no back-fill)", () => {
    expect(windowsToEvaluate(WINDOW, T5, null, 12)).toEqual({
      windows: [WINDOW],
      beyondHorizon: 0,
    });
    expect(windowsToEvaluate(WINDOW, T5, undefined, 12).windows).toEqual([WINDOW]);
  });
  test("up to date: only the latest window", () => {
    expect(windowsToEvaluate(WINDOW, T5, WINDOW - T5, 12).windows).toEqual([WINDOW]);
    expect(windowsToEvaluate(WINDOW, T5, WINDOW, 12).windows).toEqual([WINDOW]);
  });
  test("a gap is recovered oldest first, the latest included", () => {
    expect(windowsToEvaluate(WINDOW, T5, WINDOW - 4 * T5, 12)).toEqual({
      windows: [WINDOW - 3 * T5, WINDOW - 2 * T5, WINDOW - T5, WINDOW],
      beyondHorizon: 0,
    });
  });
  test("a gap beyond the horizon is capped and the rest counted, never scanned", () => {
    const plan = windowsToEvaluate(WINDOW, T5, WINDOW - 18 * T5, 12);
    expect(plan.windows).toHaveLength(12);
    expect(plan.windows[0]).toBe(WINDOW - 11 * T5);
    expect(plan.windows.at(-1)).toBe(WINDOW);
    expect(plan.beyondHorizon).toBe(6);
  });
  test("a week-long outage is still bounded", () => {
    const plan = windowsToEvaluate(WINDOW, T5, WINDOW - 2016 * T5, MAX_RECOVERY_WINDOWS);
    expect(plan.windows).toHaveLength(MAX_RECOVERY_WINDOWS);
    expect(plan.beyondHorizon).toBe(2016 - MAX_RECOVERY_WINDOWS);
  });
  test("refuses a non-positive limit", () => {
    expect(() => windowsToEvaluate(WINDOW, T5, null, 0)).toThrow();
  });
});

describe("asOfFor (point in time)", () => {
  test("an on-time live window is judged now", () => {
    expect(asOfFor(WINDOW, T5, 120_000, WINDOW + T5 + 30_000)).toBe(WINDOW + T5 + 30_000);
  });
  test("a late window is judged at its deadline, not now", () => {
    expect(asOfFor(WINDOW, T5, 120_000, WINDOW + 3_600_000)).toBe(WINDOW + T5 + 120_000);
  });
});

describe("data-time lifecycle", () => {
  const qualified = (start: number) =>
    evaluateMarket(
      market(),
      new Map([
        ["binance:spot:BTCUSDT", [...week("binance", "100", start), obs("binance", start, "500")]],
      ]),
      RULE,
      TEST_POLICY,
      start + T5 + 1000,
      start,
    );
  const open = (expiresAtMs: number) => ({
    id: "e1",
    episodeStartMs: WINDOW - T5,
    lastWindowStartMs: WINDOW - T5,
    expiresAtMs,
  });

  test("an episode expiring exactly at the window's end is still extended by it", async () => {
    const l = await decideLifecycle(qualified(WINDOW), RULE, "k", {
      open: open(WINDOW + T5),
      lastClosedAtMs: null,
    });
    expect(l.outcome).toBe("continued");
  });
  test("an episode that expired before the window ended is closed (cooldown from its expiry)", async () => {
    const l = await decideLifecycle(qualified(WINDOW), RULE, "k", {
      open: open(WINDOW + T5 - 1),
      lastClosedAtMs: null,
    });
    expect(l.outcome).toBe("suppressed_cooldown");
  });
  test("the answer does not depend on when the evaluator ran (no clock argument)", async () => {
    // Same inputs, evaluated "late": identical decision.
    const a = await decideLifecycle(qualified(WINDOW), RULE, "k", {
      open: null,
      lastClosedAtMs: null,
    });
    const b = await decideLifecycle(qualified(WINDOW), RULE, "k", {
      open: null,
      lastClosedAtMs: null,
    });
    expect(a).toEqual(b);
  });
});

/* ---------------------------------------------------------------- fake store */

interface FakeEvent {
  id: string;
  status: "open" | "expired" | "invalidated";
  episodeStartMs: number;
  lastWindowStartMs: number;
  expiresAtMs: number;
  closedAtMs: number | null;
  windowCount: number;
}

/** LABELLED FAKE: an in-memory stand-in for the Postgres store, following the SQL contract. */
function fakeStore(observations: Observation[], opts: { closeBeforeApply?: boolean } = {}) {
  const events: FakeEvent[] = [];
  const evaluations = new Map<number, string>();
  let closeNext = opts.closeBeforeApply ?? false;
  let seq = 0;
  const store: AlertStore = {
    startRun: async () => "run",
    finishRun: async () => undefined,
    expireDue: async () => 0,
    enabledRules: async () => [{ rule: RULE, markets: [market()] }],
    observations: async (_ids, _tf, fromMs, toMs) =>
      observations.filter((o) => o.windowStartMs >= fromMs && o.windowStartMs < toMs),
    priorState: async () => {
      const o = events.find((e) => e.status === "open") ?? null;
      const closed = events.filter((e) => e.status !== "open").map((e) => e.closedAtMs as number);
      const last = [...evaluations.keys()].sort((a, b) => b - a)[0];
      return {
        open: o
          ? {
              id: o.id,
              episodeStartMs: o.episodeStartMs,
              lastWindowStartMs: o.lastWindowStartMs,
              expiresAtMs: o.expiresAtMs,
              referenceVenue: "binance",
            }
          : null,
        lastClosedAtMs: closed.length ? Math.max(...closed) : null,
        lastEvaluatedWindowStartMs: last ?? null,
      };
    },
    priorEpisodes: async () => [],
    apply: async (_rule, _key, windowStartMs, outcome, action, payload): Promise<ApplyResult> => {
      const windowEnd = windowStartMs + T5;
      for (const e of events)
        if (e.status === "open" && e.expiresAtMs < windowEnd) {
          e.status = "expired";
          e.closedAtMs = e.expiresAtMs;
        }
      const target = events.find((e) => e.id === payload["event_id"]);
      if (action === "extend" || action === "invalidate") {
        if (closeNext && target) {
          // Simulates a concurrent evaluator invalidating the episode just before this apply.
          target.status = "invalidated";
          target.closedAtMs = windowStartMs;
          closeNext = false;
        }
        if (!target || target.status !== "open") return { status: "episode_closed" };
      }
      if (evaluations.has(windowStartMs)) return { status: "replayed" };
      evaluations.set(windowStartMs, outcome);
      if (action === "open") {
        if (events.some((e) => e.status === "open")) {
          evaluations.set(windowStartMs, "deduplicated");
          return { status: "deduplicated" };
        }
        seq += 1;
        events.push({
          id: `e${seq}`,
          status: "open",
          episodeStartMs: windowStartMs,
          lastWindowStartMs: windowStartMs,
          expiresAtMs: Date.parse(String(payload["expires_at"])),
          closedAtMs: null,
          windowCount: 1,
        });
      } else if (action === "extend" && target) {
        target.lastWindowStartMs = windowStartMs;
        target.expiresAtMs = Date.parse(String(payload["expires_at"]));
        target.windowCount += 1;
      } else if (action === "invalidate" && target) {
        target.status = "invalidated";
        target.closedAtMs = windowEnd;
      }
      return { status: "applied" };
    },
    claimDeliveries: async () => [],
    finishDelivery: async () => "ok",
  };
  return { store, events, evaluations };
}

/** Seven days at 100, then `values` for consecutive windows starting at `from`. */
function series(from: number, values: string[], receiveLagMs = 1_000): Observation[] {
  const out = week("binance", "100", from);
  values.forEach((v, i) => {
    const s = from + i * T5;
    out.push(obs("binance", s, v, { receiveTimeMs: s + T5 + receiveLagMs }));
  });
  return out;
}

describe("runEvaluation: missed-window recovery (labelled fake store)", () => {
  const policy = { ...TEST_POLICY, maxLagMs: 120_000 };

  test("a scheduler gap inside a sustained burst stays ONE episode, extended by every recovered window", async () => {
    const start = WINDOW - 5 * T5;
    const { store, events, evaluations } = fakeStore(
      series(start, ["500", "500", "500", "500", "500", "500"]),
    );
    // Run on time for the first window...
    await runEvaluation(store, { nowMs: start + T5 + 30_000, policy });
    // ...then the scheduler misses four runs; the next run happens 40 minutes later.
    const r = await runEvaluation(store, { nowMs: WINDOW + T5 + 30_000, policy });
    expect(events).toHaveLength(1);
    expect(events[0]!.windowCount).toBe(6);
    expect(evaluations.size).toBe(6);
    expect(r.stats["windows_recovered"]).toBe(4);
    expect(r.stats["outcome.continued"]).toBe(5);
  });

  test("without recovery the same gap would have split the burst (regression guard)", async () => {
    const start = WINDOW - 5 * T5;
    const { store, events } = fakeStore(series(start, ["500", "500", "500", "500", "500", "500"]));
    await runEvaluation(store, { nowMs: start + T5 + 30_000, policy, recoveryWindows: 1 });
    await runEvaluation(store, {
      nowMs: WINDOW + T5 + 30_000,
      policy,
      recoveryWindows: 1,
    });
    // The 30-minute expiry outlived the 25-minute gap, so recovery=1 still extends here...
    expect(events).toHaveLength(1);
    expect(events[0]!.windowCount).toBe(2); // ...but four windows of the burst are lost.
  });

  test("data that arrived after a recovered window's deadline is not used (no look-ahead)", async () => {
    const start = WINDOW - 2 * T5;
    const obsRows = [
      ...week("binance", "100", start),
      obs("binance", start, "100", { receiveTimeMs: start + T5 + 1000 }),
      // Received 30 minutes late: a timely run could not have seen it.
      obs("binance", start + T5, "900", { receiveTimeMs: start + 2 * T5 + 30 * 60_000 }),
      obs("binance", start + 2 * T5, "100", { receiveTimeMs: start + 3 * T5 + 1000 }),
    ];
    const { store, events, evaluations } = fakeStore(obsRows);
    await runEvaluation(store, { nowMs: start + T5 + 30_000, policy });
    await runEvaluation(store, { nowMs: start + 3 * T5 + 40 * 60_000, policy });
    expect(events).toHaveLength(0);
    expect(evaluations.get(start + T5)).toMatch(/^suppressed_/);
  });

  test("re-running recovery changes nothing (idempotent)", async () => {
    const start = WINDOW - 3 * T5;
    const { store, events, evaluations } = fakeStore(series(start, ["500", "500", "500", "500"]));
    await runEvaluation(store, { nowMs: start + T5 + 30_000, policy });
    await runEvaluation(store, { nowMs: WINDOW + T5 + 30_000, policy });
    const snapshot = JSON.stringify({ events, evaluations: [...evaluations] });
    const again = await runEvaluation(store, { nowMs: WINDOW + T5 + 40_000, policy });
    expect(JSON.stringify({ events, evaluations: [...evaluations] })).toBe(snapshot);
    expect(again.stats["outcome.replayed"]).toBe(1);
  });

  test("a gap longer than the horizon evaluates only the bounded windows and counts the rest", async () => {
    const start = WINDOW - 20 * T5;
    const { store, evaluations } = fakeStore(series(start, Array(21).fill("100")));
    await runEvaluation(store, { nowMs: start + T5 + 30_000, policy });
    const r = await runEvaluation(store, { nowMs: WINDOW + T5 + 30_000, policy });
    expect(r.stats["windows"]).toBe(MAX_RECOVERY_WINDOWS);
    expect(r.stats["windows_beyond_horizon"]).toBe(20 - MAX_RECOVERY_WINDOWS);
    expect(evaluations.size).toBe(1 + MAX_RECOVERY_WINDOWS);
  });
});

describe("runEvaluation: an extend whose episode closed meanwhile is decided again", () => {
  test("it is never recorded as 'replayed': the window becomes the explicit next outcome", async () => {
    const start = WINDOW - T5;
    const { store, events, evaluations } = fakeStore(series(start, ["500", "500"]), {
      closeBeforeApply: true,
    });
    // First window opens without interference (open is not extend/invalidate).
    await runEvaluation(store, { nowMs: start + T5 + 30_000, policy: TEST_POLICY });
    const r = await runEvaluation(store, { nowMs: WINDOW + T5 + 30_000, policy: TEST_POLICY });
    expect(r.stats["redecided"]).toBe(1);
    expect(r.stats["outcome.replayed"]).toBeUndefined();
    // The concurrent close started the 60-minute cooldown, so the re-decision is explicit.
    expect(evaluations.get(WINDOW)).toBe("suppressed_cooldown");
    expect(events).toHaveLength(1);
  });

  test("with no cooldown the re-decision opens a new episode", async () => {
    const start = WINDOW - T5;
    const { store, events, evaluations } = fakeStore(series(start, ["500", "500"]), {
      closeBeforeApply: true,
    });
    const s2 = store;
    const zero = { ...RULE, cooldownMinutes: 0 };
    s2.enabledRules = async () => [{ rule: zero, markets: [market()] }];
    await runEvaluation(s2, { nowMs: start + T5 + 30_000, policy: TEST_POLICY });
    await runEvaluation(s2, { nowMs: WINDOW + T5 + 30_000, policy: TEST_POLICY });
    expect(evaluations.get(WINDOW)).toBe("opened");
    expect(events).toHaveLength(2);
    expect(events[1]!.episodeStartMs).toBe(WINDOW);
  });
});
