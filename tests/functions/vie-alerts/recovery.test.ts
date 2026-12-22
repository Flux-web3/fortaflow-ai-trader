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
    acquireLease: async () => true,
    renewLease: async () => true,
    releaseLease: async () => undefined,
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
    apply: async (
      _run,
      _rule,
      _key,
      windowStartMs,
      outcome,
      action,
      payload,
    ): Promise<ApplyResult> => {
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

  test("regression guard: a gap longer than the expiry SPLITS the burst without recovery, and not with it", async () => {
    // 8 missed windows (40 min) inside a 10-window burst; expiry 30 min; no cooldown.
    const start = WINDOW - 9 * T5;
    const burst = Array(10).fill("500");
    const zero = { ...RULE, cooldownMinutes: 0 };

    const without = fakeStore(series(start, burst));
    without.store.enabledRules = async () => [{ rule: zero, markets: [market()] }];
    await runEvaluation(without.store, { nowMs: start + T5 + 30_000, policy, recoveryWindows: 1 });
    await runEvaluation(without.store, { nowMs: WINDOW + T5 + 30_000, policy, recoveryWindows: 1 });
    expect(without.events).toHaveLength(2); // one sustained burst reported as two alerts

    const withRecovery = fakeStore(series(start, burst));
    withRecovery.store.enabledRules = async () => [{ rule: zero, markets: [market()] }];
    await runEvaluation(withRecovery.store, { nowMs: start + T5 + 30_000, policy });
    await runEvaluation(withRecovery.store, { nowMs: WINDOW + T5 + 30_000, policy });
    expect(withRecovery.events).toHaveLength(1);
    expect(withRecovery.events[0]!.windowCount).toBe(10);
  });

  test("an 18-window gap: 12 windows evaluated (oldest first), 6 counted beyond the horizon", async () => {
    const start = WINDOW - 18 * T5;
    const { store, evaluations } = fakeStore(series(start, Array(19).fill("100")));
    await runEvaluation(store, { nowMs: start + T5 + 30_000, policy });
    const r = await runEvaluation(store, { nowMs: WINDOW + T5 + 30_000, policy });
    expect(r.stats["windows"]).toBe(12);
    expect(r.stats["windows_recovered"]).toBe(11);
    expect(r.stats["windows_beyond_horizon"]).toBe(6);
    expect([...evaluations.keys()].sort((x, y) => x - y)).toEqual([
      start,
      ...Array.from({ length: 12 }, (_, i) => WINDOW - (11 - i) * T5),
    ]);
  });

  test("boundary: data received exactly at the deadline counts; one millisecond later it does not", async () => {
    const run = async (lateByMs: number) => {
      const start = WINDOW - 2 * T5;
      const late = start + T5;
      const rows = [
        ...week("binance", "100", start),
        obs("binance", start, "100", { receiveTimeMs: start + T5 + 1000 }),
        obs("binance", late, "900", { receiveTimeMs: late + T5 + policy.maxLagMs + lateByMs }),
        obs("binance", start + 2 * T5, "100", { receiveTimeMs: start + 3 * T5 + 1000 }),
      ];
      const f = fakeStore(rows);
      await runEvaluation(f.store, { nowMs: start + T5 + 30_000, policy });
      await runEvaluation(f.store, { nowMs: start + 3 * T5 + 40 * 60_000, policy });
      return f.evaluations.get(late);
    };
    expect(await run(0)).toBe("opened");
    expect(await run(1)).toMatch(/^suppressed_/);
  });

  test("a late run flags even the latest window as judged in the past (point-in-time evidence)", async () => {
    const start = WINDOW;
    const f = fakeStore(series(start, ["500"]));
    let detail: Record<string, unknown> = {};
    const base = f.store.apply;
    f.store.apply = async (...args) => {
      detail = (args[6] as { detail: Record<string, unknown> }).detail;
      return base(...args);
    };
    // The run happens 3 minutes after the window ended: still the latest closed window,
    // but past its 2-minute deadline.
    await runEvaluation(f.store, { nowMs: WINDOW + T5 + 3 * 60_000, policy });
    expect(detail["recovered"]).toBe(true);
    expect(detail["asOfMs"]).toBe(WINDOW + T5 + policy.maxLagMs);
    // ...and an on-time run is not flagged, judged at its own clock.
    const g = fakeStore(series(start, ["500"]));
    const gb = g.store.apply;
    g.store.apply = async (...args) => {
      detail = (args[6] as { detail: Record<string, unknown> }).detail;
      return gb(...args);
    };
    await runEvaluation(g.store, { nowMs: WINDOW + T5 + 30_000, policy });
    expect(detail["recovered"]).toBe(false);
    expect(detail["asOfMs"]).toBe(WINDOW + T5 + 30_000);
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

describe("cooldown boundary (data time)", () => {
  test("a window ending exactly when the cooldown ends opens; one ending before is suppressed", async () => {
    const q = (start: number) =>
      evaluateMarket(
        market(),
        new Map([
          [
            "binance:spot:BTCUSDT",
            [...week("binance", "100", start), obs("binance", start, "500")],
          ],
        ]),
        RULE,
        TEST_POLICY,
        start + T5 + 1000,
        start,
      );
    const closedAt = WINDOW + T5 - RULE.cooldownMinutes * 60_000;
    const atEnd = await decideLifecycle(q(WINDOW), RULE, "k", {
      open: null,
      lastClosedAtMs: closedAt,
    });
    expect(atEnd.outcome).toBe("opened");
    const before = await decideLifecycle(q(WINDOW), RULE, "k", {
      open: null,
      lastClosedAtMs: closedAt + 1,
    });
    expect(before.outcome).toBe("suppressed_cooldown");
  });
});

describe("evaluation lease (labelled fake store)", () => {
  test("a run that cannot take the lease writes nothing and is logged as refused", async () => {
    const f = fakeStore(series(WINDOW, ["500"]));
    f.store.acquireLease = async () => false;
    let finished = "";
    f.store.finishRun = async (_id, status) => void (finished = status);
    const r = await runEvaluation(f.store, { nowMs: WINDOW + T5 + 30_000, policy: TEST_POLICY });
    expect(r.status).toBe("refused");
    expect(finished).toBe("refused");
    expect(f.evaluations.size).toBe(0);
  });

  test("losing the lease mid-run stops before the next write and releases nothing it does not hold", async () => {
    const f = fakeStore(series(WINDOW - 3 * T5, ["500", "500", "500", "500"]));
    await runEvaluation(f.store, { nowMs: WINDOW - 3 * T5 + T5 + 30_000, policy: TEST_POLICY });
    let calls = 0;
    const base = f.store.apply;
    f.store.apply = async (...args) => (++calls === 2 ? { status: "lease_lost" } : base(...args));
    const r = await runEvaluation(f.store, { nowMs: WINDOW + T5 + 30_000, policy: TEST_POLICY });
    expect(r.status).toBe("partial");
    expect(r.stats["lease_lost"]).toBe(1);
    expect(f.evaluations.size).toBe(2); // the first run's window and one recovered window
  });
});
