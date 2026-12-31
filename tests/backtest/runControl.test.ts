/** FFB-023: the limits, deadline, cancellation and failure words of one backtest attempt. */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import {
  ATTEMPT_REASONS,
  assertNotCutShort,
  assertWindowWithinLimit,
  MAX_REQUEST_BARS,
  reasonOf,
  requestedBars,
  RunFailure,
  throwIfCancelled,
  withDeadline,
} from "../../src/lib/backtest/runControl.ts";

const reason = (run: () => unknown) => {
  try {
    run();
  } catch (error) {
    return (error as RunFailure).reason;
  }
  return null;
};

describe("window limit", () => {
  test("is the ceiling the provider reader really has", () => {
    const reader = readFileSync("supabase/functions/market-data/binance.ts", "utf8");
    const pages = Number(/MAX_PAGES = (\d+)/.exec(reader)?.[1]);
    const limit = Number(/LIMIT = (\d+)/.exec(reader)?.[1]);
    expect(pages * limit).toBe(MAX_REQUEST_BARS);
  });

  test("refuses a paged market past the ceiling and names a period that fits", () => {
    const from = "2025-01-01";
    expect(requestedBars("M1", from, "2025-05-19T21:20:00Z")).toBe(MAX_REQUEST_BARS);
    expect(() =>
      assertWindowWithinLimit("BTC/USD", "M1", from, "2025-05-19T21:20:00Z", true),
    ).not.toThrow();
    expect(() => assertWindowWithinLimit("BTC/USD", "M1", from, "2025-12-31", true)).toThrow(
      /138 days or less/,
    );
  });

  test("does not apply to a provider that answers in one response", () => {
    expect(() =>
      assertWindowWithinLimit("EUR/USD", "M1", "2020-01-01", "2025-12-31", false),
    ).not.toThrow();
  });
});

describe("a response that stops early", () => {
  const minute = 60_000;
  const start = Date.parse("2025-01-01T00:00:00Z");
  const full = Array.from({ length: MAX_REQUEST_BARS }, (_, i) => [start + i * minute] as [number]);
  const end = (bars: number) => new Date(start + bars * minute).toISOString();

  test("at the ceiling and short of the period is refused", () => {
    expect(reason(() => assertNotCutShort(full, "M1", end(MAX_REQUEST_BARS + 5)))).toBe(
      "provider_incomplete",
    );
  });
  test("at the ceiling and reaching the end is accepted", () => {
    expect(reason(() => assertNotCutShort(full, "M1", end(MAX_REQUEST_BARS)))).toBeNull();
  });
  test("below the ceiling is left to the data-quality record", () => {
    expect(reason(() => assertNotCutShort(full.slice(0, 10), "M1", end(9_999)))).toBeNull();
  });
});

describe("deadline and cancellation", () => {
  test("a silent provider ends as provider_timeout", async () => {
    const error = await withDeadline(new Promise(() => {}), { timeoutMs: 5 }).catch((e) => e);
    expect((error as RunFailure).reason).toBe("provider_timeout");
  });
  test("cancelling settles at once, before or during the wait", async () => {
    const controller = new AbortController();
    const waiting = withDeadline(new Promise(() => {}), { signal: controller.signal });
    controller.abort();
    expect(((await waiting.catch((e) => e)) as RunFailure).reason).toBe("cancelled_by_user");
    const late = withDeadline(Promise.reject(new Error("late")), { signal: controller.signal });
    expect(((await late.catch((e) => e)) as RunFailure).reason).toBe("cancelled_by_user");
    expect(() => throwIfCancelled(controller.signal)).toThrow("cancelled");
  });
  test("passes an answer or an error through unchanged", async () => {
    expect(await withDeadline(Promise.resolve(7), {})).toBe(7);
    await expect(withDeadline(Promise.reject(new Error("boom")), {})).rejects.toThrow("boom");
  });
});

describe("failure words", () => {
  test("are exactly the ones migration 0028 accepts", () => {
    const sql = readFileSync(
      "supabase/migrations/0028_backtest_attempts_and_ops_health.sql",
      "utf8",
    );
    const list = /reason_code in\s*\(([^)]+)\)/.exec(sql)?.[1] ?? "";
    expect([...list.matchAll(/'([a-z_]+)'/g)].map((m) => m[1]).sort()).toEqual(
      [...ATTEMPT_REASONS].sort(),
    );
  });
  test("name the cause when known and the stage otherwise", () => {
    const engine = Object.assign(new Error("too few bars"), { name: "BacktestError" });
    expect(reasonOf(new RunFailure("not_eligible", "x"), "data")).toBe("not_eligible");
    expect(reasonOf(engine, "replay")).toBe("engine_rejected");
    expect(reasonOf(new Error("Rate limit reached"), "data")).toBe("provider_rate_limited");
    expect(reasonOf(new Error("HTTP 500"), "data")).toBe("provider_error");
    expect(reasonOf(new Error("x"), "save")).toBe("save_failed");
    expect(reasonOf(new Error("x"), "replay")).toBe("unknown");
  });
});
