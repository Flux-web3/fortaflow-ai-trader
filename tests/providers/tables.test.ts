import { describe, expect, test } from "bun:test";

import { instrumentAmount, netResult } from "../../src/components/providers/tableFormat";

/**
 * The two pure helpers behind the provider read surface's tables.
 *
 * WHY THESE TWO AND NOTHING ELSE IN THAT FEATURE
 * There is no DOM runner in this repo, so `PositionsTable` and `ExecutionsTable` themselves
 * are not testable here and nothing below tries to render one. What is testable is the
 * arithmetic and the formatting, and those are exactly the two places where a table can be
 * wrong while looking completely convincing: a net that is off by twice the commission still
 * renders as a tidy green number, and a price truncated to four decimals still lines up in
 * its column.
 *
 * WHY IT IMPORTS A `.ts` AND NOT THE COMPONENTS
 * Both of those reasons, and one mechanical one. `tsconfig.tests.json` declares no `paths`
 * aliases — Bun resolves aliases from the root `tsconfig.json` rather than from whichever
 * config `tsc` was pointed at, so an alias would typecheck here and then fail to resolve at
 * runtime — and it does not set `--jsx` either. Reaching into a `.tsx` therefore runs fine
 * under `bun test` and fails five ways under `bun run check:tests`. `tableFormat.ts` imports
 * nothing at all, so both tools agree about it.
 */

describe("netResult", () => {
  /*
   * The sign convention is the whole point of this function. `ProviderExecution` passes
   * costs through as MetaTrader signs them, so a commission arrives NEGATIVE and the net is
   * an addition. If someone ever "fixes" that into a subtraction, this is the assertion that
   * fails: 12.40 + -3.20 is 9.20, and the subtraction would produce 15.60 — a made-up profit
   * on every single fill, biased in the flattering direction.
   */
  test("adds the signed fee rather than subtracting it", () => {
    expect(netResult({ realisedPnl: 12.4, fee: -3.2 })).toBeCloseTo(9.2, 10);
  });

  /*
   * The case that decides whether a trader can trust the column: a loss whose costs push it
   * further into loss. Both inputs negative, and the result has to be more negative than
   * either.
   */
  test("keeps a losing fill losing once its costs are booked", () => {
    expect(netResult({ realisedPnl: -18, fee: -4.5 })).toBeCloseTo(-22.5, 10);
  });

  /*
   * A rebate is a positive fee and is not a special case — it is the same addition. Worth
   * pinning because an `Math.abs` "cleanup" of the fee would still pass the negative-cost
   * tests above while silently turning every rebate into a charge.
   */
  test("treats a positive fee as the credit it is", () => {
    expect(netResult({ realisedPnl: 5, fee: 0.75 })).toBeCloseTo(5.75, 10);
  });

  /*
   * The null rule, which is the one with a victim. `fee` is non-null and `realisedPnl` is
   * not, so a `?? 0` here would return exactly the negated cost: a row whose profit the
   * provider never reported would present as a small, confident, entirely invented loss, in
   * red, indistinguishable from a real one.
   */
  test("returns null when the provider reported no profit figure", () => {
    expect(netResult({ realisedPnl: null, fee: -3.2 })).toBeNull();
  });

  /* A genuinely flat fill is zero and must not be confused with the null above. */
  test("distinguishes a flat result from a missing one", () => {
    expect(netResult({ realisedPnl: 0, fee: 0 })).toBe(0);
  });
});

describe("instrumentAmount", () => {
  /*
   * The five-decimal FX quote is why this helper exists at all rather than reusing either
   * `currency` (which would round to 1.09 and stamp a dollar sign on a rate) or
   * `AccountDataPanel`'s `assetAmount` (which caps at four decimals above 1.0 and would
   * quietly drop the last digit of every five-digit broker's price).
   */
  test("keeps the fifth decimal of a five-digit FX price", () => {
    expect(instrumentAmount(1.08542)).toBe("1.08542");
  });

  /* A fractional crypto quantity must not collapse to 0.00. */
  test("keeps a sub-unit quantity out to eight decimals", () => {
    expect(instrumentAmount(0.00012345)).toBe("0.00012345");
  });

  /* Two decimals is the floor, so a whole-number price does not read as an integer. */
  test("pads a whole number to two decimals", () => {
    expect(instrumentAmount(18000)).toBe("18,000.00");
  });

  /*
   * And the ceiling does not become a floor: nothing is padded out to eight decimals, so a
   * two-decimal price is not dressed up as precision the broker never sent.
   */
  test("does not invent precision past the second decimal", () => {
    expect(instrumentAmount(2650.45)).toBe("2,650.45");
  });

  /*
   * The `maximum: 8` cap earning its keep. Floating point turns a perfectly ordinary sum of
   * prices into 1.0854200000000001, and a bare template literal would print all seventeen
   * digits into a table cell.
   */
  test("caps the float artefacts a bare template would print", () => {
    expect(instrumentAmount(1.0854200000000001)).toBe("1.08542");
  });

  /*
   * Null is the reason every price field on `ProviderPosition` is nullable: a position with
   * no stop loss and a position whose stop sits at zero are different trades, and the second
   * one has no protection. They must never render the same string.
   */
  test("renders an unreported figure as an em dash, never as zero", () => {
    expect(instrumentAmount(null)).toBe("—");
    expect(instrumentAmount(0)).toBe("0.00");
  });
});
