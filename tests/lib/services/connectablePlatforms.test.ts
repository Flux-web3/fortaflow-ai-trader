/**
 * `connectablePlatforms` / `isConnectablePlatform` — which broker platforms a trader can
 * actually connect today.
 *
 * WHY THIS NEEDS TESTS
 * A trader picked "MetaTrader 4" on the connect form, typed a login, a password and a
 * server, submitted, and only then was told MT4 is not supported. The credentials had
 * already been entered. The fix greys the choice out before it is made, but a greyed
 * chip is a *view* of this list — so the list is now load-bearing in two places at once
 * and drift between them is invisible until a trader hits it.
 *
 * Three of the assertions below are the ones that matter, and all three are assertions
 * that something is *absent* or *stays put* — the fragile direction, where a well-meaning
 * change breaks nothing phrased as "this works":
 *
 *  - MT4 must not be connectable. It is in `BrokerPlatform` because FortaFlow stores and
 *    displays MT4 accounts; it is not in this list because it cannot be connected. Those
 *    are different questions and the type does not distinguish them.
 *  - MT5 must stay connectable, because `brokerService.connectMt` hardcodes the sentence
 *    "MetaTrader 5 is supported today." into the refusal it throws. Drop MT5 from this
 *    list and that message starts telling a trader to use a platform that is also refused.
 *  - Every platform in the union must be classified. `accounts.index.tsx` derives both
 *    halves of its on-screen sentence by partitioning the platform list on this
 *    predicate, so a platform nobody decided about does not fail loudly — it quietly
 *    renders as connectable and produces exactly the dead end this list exists to close.
 *
 * There is no DOM test here to pair with these. This repo runs bun's test runner with no
 * jsdom, so the greyed-out chip itself is not covered by anything; `/accounts` also never
 * leaves "Checking your session…" for an unauthenticated visitor, so it could not be
 * probed in a browser either. These assertions cover the decision the chip renders, not
 * the rendering.
 */

import { describe, expect, test } from "bun:test";

import {
  connectablePlatforms,
  isConnectablePlatform,
  platformLabels,
} from "../../../src/lib/services/brokerService.ts";
import type { BrokerPlatform } from "../../../src/lib/types/index.ts";

/**
 * The expected answer for every platform, written out rather than derived, because a
 * table derived from the thing under test asserts nothing. Typed as a full `Record` so
 * that widening `BrokerPlatform` is a compile error here — the point is that a new
 * platform cannot be added without someone stating whether it can be connected.
 */
const expected: Record<BrokerPlatform, boolean> = {
  mt4: false,
  mt5: true,
  ctrader: true,
};

describe("isConnectablePlatform", () => {
  test("refuses MetaTrader 4", () => {
    expect(isConnectablePlatform("mt4")).toBe(false);
    expect(connectablePlatforms).not.toContain("mt4");
  });

  test("keeps MetaTrader 5 connectable, which brokerService's refusal message asserts", () => {
    // `connectMt` throws "... cannot be connected yet. MetaTrader 5 is supported today."
    // as a literal. This is the assertion that keeps that sentence true.
    expect(isConnectablePlatform("mt5")).toBe(true);
  });

  test("agrees with the platform table for every platform", () => {
    for (const [platform, connectable] of Object.entries(expected) as [BrokerPlatform, boolean][]) {
      expect(isConnectablePlatform(platform)).toBe(connectable);
    }
  });

  test("classifies every platform the app has a label for", () => {
    // `platformLabels` is the exhaustive runtime enumeration — it is a `Record` over the
    // same union, so a platform added to the type must appear here to compile. Checking
    // the two against each other catches a platform added to the app but never
    // considered for connectability, which would render as available by default.
    const labelled = Object.keys(platformLabels).sort();
    expect(Object.keys(expected).sort()).toEqual(labelled);
  });
});

describe("connectablePlatforms", () => {
  test("contains exactly the platforms the predicate accepts", () => {
    const accepted = (Object.keys(expected) as BrokerPlatform[])
      .filter((platform) => expected[platform])
      .sort();
    expect([...connectablePlatforms].sort()).toEqual(accepted);
  });

  test("holds no platform twice", () => {
    // The connect form joins this list into prose ("MetaTrader 5 and cTrader are
    // supported today"), so a duplicate would be visible to a trader as a stutter.
    expect(new Set(connectablePlatforms).size).toBe(connectablePlatforms.length);
  });

  test("every entry has a label to render", () => {
    // `accounts.index.tsx` maps this list straight through `platformLabels`. An entry
    // with no label would render as `undefined` in the middle of that sentence.
    for (const platform of connectablePlatforms) {
      expect(platformLabels[platform]).toBeTruthy();
    }
  });
});
