/**
 * Characterisation tests for the route search-parameter schemas.
 *
 * WHY THESE EXIST
 * Every route that validates its query string does it in the SSR worker as well as the
 * browser, so these four schemas are the application's externally reachable Zod surface:
 * anyone can put anything in a URL. The tests were written against Zod 3 before the
 * Zod 4 migration (FFB-086) and must pass unchanged on both, so the upgrade cannot quietly
 * change what a URL is allowed to carry.
 *
 * WHAT "OVERSIZED" PROVES
 * GHSA-mrhx-c7xc-m3w5 is memory exhaustion from validating a huge collection that fails
 * element by element, one issue per element. These schemas hold only scalars, so a hostile
 * collection must fail once, as a single type mismatch, however large it is. If someone
 * later turns a field into an array without a bound, the issue count here is what breaks
 * (and tests/architecture/zod-bounds.test.ts catches it statically first).
 */
import { describe, expect, test } from "bun:test";

import {
  accountsConnectSearchSchema,
  accountsOauthSearchSchema,
  strategyIdSearchSchema,
} from "../../../src/lib/validation/routeSearch.ts";

const HUGE = 100_000;
const hugeArray = Array.from({ length: HUGE }, (_, i) => i);
const hugeUnknownKeys = Object.fromEntries(
  Array.from({ length: HUGE }, (_, i) => [`k${i}`, i] as const),
);

describe("strategyIdSearchSchema (/backtests/new, /alerts/new)", () => {
  test("accepts an empty search", () => {
    expect(strategyIdSearchSchema.parse({})).toEqual({});
  });

  test("accepts a strategy id and passes it through unchanged", () => {
    expect(strategyIdSearchSchema.parse({ strategyId: "abc-123" })).toEqual({
      strategyId: "abc-123",
    });
  });

  test("strips unknown keys rather than rejecting them", () => {
    expect(strategyIdSearchSchema.parse({ strategyId: "s", utm_source: "x" })).toEqual({
      strategyId: "s",
    });
  });

  test("rejects a non-string strategy id on the strategyId path", () => {
    const result = strategyIdSearchSchema.safeParse({ strategyId: 42 });
    expect(result.success).toBe(false);
    if (!result.success) expect(result.error.issues.map((i) => i.path)).toEqual([["strategyId"]]);
  });

  test("a huge array in strategyId fails with exactly one issue", () => {
    const result = strategyIdSearchSchema.safeParse({ strategyId: hugeArray });
    expect(result.success).toBe(false);
    if (!result.success) expect(result.error.issues).toHaveLength(1);
  });

  test("a huge number of unknown keys is stripped, not accumulated", () => {
    expect(strategyIdSearchSchema.parse(hugeUnknownKeys)).toEqual({});
  });
});

describe("accountsConnectSearchSchema (/accounts/connect)", () => {
  test("accepts an empty search", () => {
    expect(accountsConnectSearchSchema.parse({})).toEqual({});
  });

  test("accepts a provider and the onboarding marker", () => {
    expect(accountsConnectSearchSchema.parse({ provider: "binance", from: "onboarding" })).toEqual({
      provider: "binance",
      from: "onboarding",
    });
  });

  test("rejects any 'from' other than the literal 'onboarding'", () => {
    const result = accountsConnectSearchSchema.safeParse({ from: "elsewhere" });
    expect(result.success).toBe(false);
    if (!result.success) expect(result.error.issues.map((i) => i.path)).toEqual([["from"]]);
  });

  test("a huge array in provider fails with exactly one issue", () => {
    const result = accountsConnectSearchSchema.safeParse({ provider: hugeArray });
    expect(result.success).toBe(false);
    if (!result.success) expect(result.error.issues).toHaveLength(1);
  });

  test("a huge number of unknown keys is stripped, not accumulated", () => {
    expect(accountsConnectSearchSchema.parse(hugeUnknownKeys)).toEqual({});
  });
});

describe("accountsOauthSearchSchema (/accounts/oauth)", () => {
  const full = {
    code: "c",
    state: "s",
    provider: "coinbase",
    error: "access_denied",
    error_description: "The user said no",
  };

  test("accepts an empty search", () => {
    expect(accountsOauthSearchSchema.parse({})).toEqual({});
  });

  test("accepts every OAuth callback field and passes them through", () => {
    expect(accountsOauthSearchSchema.parse(full)).toEqual(full);
  });

  test("rejects a non-string field on that field's path", () => {
    const result = accountsOauthSearchSchema.safeParse({ code: { nested: true } });
    expect(result.success).toBe(false);
    if (!result.success) expect(result.error.issues.map((i) => i.path)).toEqual([["code"]]);
  });

  test("huge arrays in every field fail with exactly one issue per field", () => {
    const hostile = Object.fromEntries(Object.keys(full).map((k) => [k, hugeArray]));
    const result = accountsOauthSearchSchema.safeParse(hostile);
    expect(result.success).toBe(false);
    if (!result.success) expect(result.error.issues).toHaveLength(Object.keys(full).length);
  });

  test("a huge number of unknown keys is stripped, not accumulated", () => {
    expect(accountsOauthSearchSchema.parse(hugeUnknownKeys)).toEqual({});
  });
});
