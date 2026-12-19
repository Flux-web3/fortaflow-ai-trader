/**
 * /backtests/compare reads its selection from `?ids=`. These pin the parse: explicit ids
 * are honoured in order, bounded, de-duplicated, and anything that is not a run id is
 * dropped rather than guessed at — and a bad value never fails the route.
 */
import { describe, expect, test } from "bun:test";
import { defaultParseSearch } from "@tanstack/react-router";
import { compareSearchSchema, parseCompareIds } from "../../../src/lib/validation/routeSearch";

const A = "928f2e75-1932-430f-a2be-56eb3d7b4763";
const B = "7ef9189f-4a3f-44bb-af65-ff2b8a499708";
const C = "db0c36c5-3819-4de1-a0aa-5e9d5cdca77c";
const D = "bc021ce7-493e-4509-949a-7e96357ce314";

describe("compare ?ids=", () => {
  test("explicit ids come through the router's parser in the order written", () => {
    const raw = defaultParseSearch(`?ids=${B},${A}`);
    const search = compareSearchSchema.parse(raw);
    expect(parseCompareIds(search.ids, 3)).toEqual([B, A]);
  });

  test("bounded to the maximum, de-duplicated, trimmed and lower-cased", () => {
    expect(parseCompareIds(`${A}, ${A.toUpperCase()},${B},${C},${D}`, 3)).toEqual([A, B, C]);
  });

  test("anything that is not a run id is dropped, never guessed", () => {
    expect(parseCompareIds(`latest,${A},../x,,123`, 3)).toEqual([A]);
    expect(parseCompareIds("", 3)).toEqual([]);
    expect(parseCompareIds(undefined, 3)).toEqual([]);
  });

  test("an oversized value costs bounded work and yields at most the maximum", () => {
    const huge = Array.from({ length: 10_000 }, () => A).join(",");
    expect(parseCompareIds(huge, 3)).toEqual([A]);
  });

  test("a non-text value is discarded, not a route failure", () => {
    expect(compareSearchSchema.parse({ ids: { a: 1 } }).ids).toBeUndefined();
    expect(compareSearchSchema.parse({}).ids).toBeUndefined();
  });
});
