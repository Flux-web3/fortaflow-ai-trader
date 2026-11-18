/**
 * Characterisation tests for the route search-parameter schemas.
 *
 * WHY THESE EXIST
 * Every route that validates its query string does it in the SSR worker as well as the
 * browser, so these four schemas are the application's externally reachable Zod surface:
 * anyone can put anything in a URL. The tests were written against Zod 3 before the
 * Zod 4 migration (FFB-086), so the upgrade could not quietly change what a URL is
 * allowed to carry.
 *
 * WHAT CHANGED, AND WHY "INVALID" NOW MEANS "DISCARDED"
 * A failed `validateSearch` makes TanStack answer HTTP 500 with the error page, so
 * `/accounts/connect?from=elsewhere` was a 500. Every field is now discarded when invalid:
 * the parse succeeds, the field comes out undefined, and the route behaves as if the
 * parameter were absent. The tests below pin both halves — an invalid value never fails
 * the route, and it is never passed through either.
 *
 * WHAT "OVERSIZED" PROVES
 * GHSA-mrhx-c7xc-m3w5 is memory exhaustion from validating a huge collection that fails
 * element by element, one issue per element. These schemas hold only scalars, so a hostile
 * collection must fail once, as a single type mismatch, however large it is — checked on
 * each field's schema with its `.catch` removed, since the catch hides the issues — and
 * the field as the route sees it must simply be discarded. If someone later turns a field
 * into an array without a bound, the issue count here is what breaks (and
 * tests/architecture/zod-bounds.test.ts catches it statically first).
 *
 * WHY THE ROUTER'S OWN PARSER APPEARS HERE
 * The schemas never see the raw query string. TanStack's `defaultParseSearch` runs first
 * and JSON-parses values, so `?code=123456` reaches the schema as a number. The "through
 * the router's parser" cases feed real query strings through that same function, so they
 * fail if either half changes.
 */
import { describe, expect, test } from "bun:test";
import { defaultParseSearch } from "@tanstack/react-router";
import type { z } from "zod";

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

/** Values that are not text a link could have meant. Each must be discarded. */
const NOT_TEXT: [string, unknown][] = [
  ["an object", { nested: true }],
  ["an array", ["a", "b"]],
  ["a boolean", true],
  ["null", null],
  ["Infinity", Infinity],
  ["NaN", Number.NaN],
];

/** What TanStack's validateSearch does with a schema: Standard Schema, synchronously. */
function validateLikeTheRouter(schema: z.ZodType, input: unknown) {
  const result = schema["~standard"].validate(input);
  if (result instanceof Promise) throw new Error("validateSearch must be synchronous");
  return result;
}

describe("strategyIdSearchSchema (/backtests/new, /alerts/new)", () => {
  test("accepts an empty search", () => {
    expect(strategyIdSearchSchema.parse({})).toEqual({});
  });

  test("a missing strategy id stays missing rather than becoming an explicit key", () => {
    expect(Object.hasOwn(strategyIdSearchSchema.parse({}), "strategyId")).toBe(false);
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

  test("a number from the search parser comes back as its text", () => {
    expect(strategyIdSearchSchema.parse({ strategyId: 42 })).toEqual({ strategyId: "42" });
  });

  for (const [label, value] of NOT_TEXT) {
    test(`discards ${label} as strategy id, as an explicit undefined`, () => {
      const parsed = strategyIdSearchSchema.parse({ strategyId: value });
      // Explicit, because the router merges this over the raw search: an omitted key
      // would let the raw value through to Route.useSearch().
      expect(Object.hasOwn(parsed, "strategyId")).toBe(true);
      expect(parsed.strategyId).toBeUndefined();
    });
  }

  test("an invalid strategy id never fails validation the way the router runs it", () => {
    expect(validateLikeTheRouter(strategyIdSearchSchema, { strategyId: { a: 1 } }).issues).toBe(
      undefined,
    );
  });

  test("a huge array in strategyId fails the field schema with exactly one issue", () => {
    const result = strategyIdSearchSchema.shape.strategyId.unwrap().safeParse(hugeArray);
    expect(result.success).toBe(false);
    if (!result.success) expect(result.error.issues).toHaveLength(1);
  });

  test("a huge array in strategyId is discarded by the route schema", () => {
    expect(strategyIdSearchSchema.parse({ strategyId: hugeArray }).strategyId).toBeUndefined();
  });

  test("a huge number of unknown keys is stripped, not accumulated", () => {
    expect(strategyIdSearchSchema.parse(hugeUnknownKeys)).toEqual({});
  });

  test("through the router's parser: ?strategyId=123 arrives as the text 123", () => {
    const raw = defaultParseSearch("?strategyId=123");
    expect(raw).toEqual({ strategyId: 123 });
    expect(strategyIdSearchSchema.parse(raw)).toEqual({ strategyId: "123" });
  });

  test("through the router's parser: a uuid stays text", () => {
    const id = "0b6a9f0e-1c2d-4e5f-8a9b-0c1d2e3f4a5b";
    expect(strategyIdSearchSchema.parse(defaultParseSearch(`?strategyId=${id}`))).toEqual({
      strategyId: id,
    });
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

  test("discards any 'from' other than the literal 'onboarding', as an explicit undefined", () => {
    for (const from of [
      "not-onboarding",
      "elsewhere",
      "ONBOARDING",
      "",
      123,
      true,
      ["onboarding"],
    ]) {
      const parsed = accountsConnectSearchSchema.parse({ from, provider: "binance" });
      expect(Object.hasOwn(parsed, "from")).toBe(true);
      expect(parsed.from).toBeUndefined();
      // Discarding one field leaves the valid one alone.
      expect(parsed.provider).toBe("binance");
    }
  });

  test("an invalid 'from' never fails validation the way the router runs it", () => {
    expect(
      validateLikeTheRouter(accountsConnectSearchSchema, { from: "not-onboarding" }).issues,
    ).toBe(undefined);
  });

  test("a number provider comes back as its text; a non-text provider is discarded", () => {
    expect(accountsConnectSearchSchema.parse({ provider: 7 })).toEqual({ provider: "7" });
    expect(accountsConnectSearchSchema.parse({ provider: { a: 1 } }).provider).toBeUndefined();
  });

  test("a huge array in provider fails the field schema with exactly one issue", () => {
    const result = accountsConnectSearchSchema.shape.provider.unwrap().safeParse(hugeArray);
    expect(result.success).toBe(false);
    if (!result.success) expect(result.error.issues).toHaveLength(1);
  });

  test("a huge array in provider or from is discarded by the route schema", () => {
    const parsed = accountsConnectSearchSchema.parse({ provider: hugeArray, from: hugeArray });
    expect(parsed.provider).toBeUndefined();
    expect(parsed.from).toBeUndefined();
  });

  test("a huge number of unknown keys is stripped, not accumulated", () => {
    expect(accountsConnectSearchSchema.parse(hugeUnknownKeys)).toEqual({});
  });

  test("through the router's parser: ?from=not-onboarding is discarded", () => {
    const parsed = accountsConnectSearchSchema.parse(defaultParseSearch("?from=not-onboarding"));
    expect(parsed.from).toBeUndefined();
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
  const fields = Object.keys(full) as (keyof typeof full)[];

  test("accepts an empty search", () => {
    expect(accountsOauthSearchSchema.parse({})).toEqual({});
  });

  test("accepts every OAuth callback field and passes them through", () => {
    expect(accountsOauthSearchSchema.parse(full)).toEqual(full);
  });

  for (const [label, value] of NOT_TEXT) {
    test(`discards ${label} in every field, never passing it through`, () => {
      const hostile = Object.fromEntries(fields.map((k) => [k, value]));
      const parsed = accountsOauthSearchSchema.parse(hostile);
      for (const k of fields) {
        expect(Object.hasOwn(parsed, k)).toBe(true);
        expect(parsed[k]).toBeUndefined();
      }
    });
  }

  test("a malformed code is discarded while the other fields survive", () => {
    expect(accountsOauthSearchSchema.parse({ ...full, code: { nested: true } })).toEqual({
      ...full,
      code: undefined,
    });
  });

  test("numeric code and state come back as their exact text", () => {
    expect(accountsOauthSearchSchema.parse({ code: 123456, state: 42 })).toEqual({
      code: "123456",
      state: "42",
    });
  });

  test("through the router's parser: ?code=123456&state=42 arrives as the text", () => {
    const raw = defaultParseSearch("?provider=coinbase&code=123456&state=42");
    expect(raw).toEqual({ provider: "coinbase", code: 123456, state: 42 });
    expect(accountsOauthSearchSchema.parse(raw)).toEqual({
      provider: "coinbase",
      code: "123456",
      state: "42",
    });
  });

  test("through the router's parser: a repeated code is discarded, not joined or picked", () => {
    const parsed = accountsOauthSearchSchema.parse(defaultParseSearch("?code=a&code=b&state=s"));
    expect(parsed.code).toBeUndefined();
    expect(parsed.state).toBe("s");
  });

  test("through the router's parser: a JSON object in code is discarded", () => {
    const parsed = accountsOauthSearchSchema.parse(defaultParseSearch('?code={"a":1}&state=s'));
    expect(parsed.code).toBeUndefined();
  });

  test("through the router's parser: a non-canonical numeral is collapsed before the schema", () => {
    // Documented limitation (see routeSearch.ts): the parser has already turned the text
    // into a number, so the original spelling cannot be recovered here. It is never more
    // permissive — the redemption gets different text and is refused.
    expect(accountsOauthSearchSchema.parse(defaultParseSearch("?code=1e5&state=1.50"))).toEqual({
      code: "100000",
      state: "1.5",
    });
  });

  test("invalid callback fields never fail validation the way the router runs it", () => {
    const hostile = Object.fromEntries(fields.map((k) => [k, { nested: true }]));
    expect(validateLikeTheRouter(accountsOauthSearchSchema, hostile).issues).toBe(undefined);
  });

  test("a huge array fails each field schema with exactly one issue", () => {
    for (const k of fields) {
      const result = accountsOauthSearchSchema.shape[k].unwrap().safeParse(hugeArray);
      expect(result.success).toBe(false);
      if (!result.success) expect(result.error.issues).toHaveLength(1);
    }
  });

  test("huge arrays in every field are discarded by the route schema", () => {
    const hostile = Object.fromEntries(fields.map((k) => [k, hugeArray]));
    const parsed = accountsOauthSearchSchema.parse(hostile);
    for (const k of fields) expect(parsed[k]).toBeUndefined();
  });

  test("a huge number of unknown keys is stripped, not accumulated", () => {
    expect(accountsOauthSearchSchema.parse(hugeUnknownKeys)).toEqual({});
  });
});
