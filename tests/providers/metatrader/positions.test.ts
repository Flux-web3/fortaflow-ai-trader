/**
 * Positions — the concept MT4 does not have.
 *
 * On MT5 a position is a first-class object with its own ticket. On MT4 an open market
 * order *is* the position: one ticket identifies both. So the highest-value tests here
 * are the synthesis path — when it fires, what it converts, and what it refuses to
 * report as zero.
 *
 * `unrealisedPnl: null` on a synthesised row is the load-bearing decision. A zero there
 * would sum into an account-level floating P&L of zero and tell a trader holding three
 * lots of gold that they were flat.
 */

import { describe, expect, test } from "bun:test";

import { mt4Order, order, position, specsFor, symbolSpec } from "./fixtures.ts";
import type { PositionMapContext } from "../../../supabase/functions/integrations/providers/metatrader/map/positions.ts";
import {
  mapPosition,
  mapPositions,
  positionsFromOpenOrders,
  shouldSynthesisePositions,
} from "../../../supabase/functions/integrations/providers/metatrader/map/positions.ts";

const mt5: PositionMapContext = { platform: "mt5" };
const mt4: PositionMapContext = { platform: "mt4" };

describe("shouldSynthesisePositions — when the MT4 fallback fires", () => {
  test("fires for MT4 with an empty positions collection", () => {
    expect(shouldSynthesisePositions("mt4", [])).toBe(true);
  });

  test("does not fire for MT4 when MetaApi did return positions", () => {
    // The bridge answered. Synthesising on top of a real answer would double-count.
    expect(shouldSynthesisePositions("mt4", [position()])).toBe(false);
  });

  test("never fires on MT5, even with an empty collection", () => {
    // MT5 has a real positions endpoint. An empty answer there means the account is
    // flat, and that is a fact rather than a gap to be filled in.
    expect(shouldSynthesisePositions("mt5", [])).toBe(false);
    expect(shouldSynthesisePositions("mt5", [position()])).toBe(false);
  });
});
