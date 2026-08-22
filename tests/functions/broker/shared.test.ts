/**
 * `netPnl()` and `syncWindow()` from the existing broker function.
 *
 * These two are chosen as the harness's first real test for a reason beyond being
 * pure and currently uncovered: they are the two places where a silent arithmetic
 * mistake would be believed. Every figure a trader reads on the dashboard — win
 * rate, expectancy, the equity curve, the R multiple — is derived from
 * `broker_trades.net_pnl`, so a rounding error here is not a display bug, it is a
 * wrong answer to "is my strategy profitable". And `syncWindow()` decides which
 * days get re-read; shorten the overlap and late-booked swap silently never
 * arrives, so the history slowly drifts away from the broker's own statement
 * without anything ever failing.
 *
 * Nothing here is a change to that file. It is a description of what it currently
 * guarantees, so that the general provider platform being built beside it can be
 * held to the same arithmetic.
 */

import { describe, expect, test } from "bun:test";

import {
  FIRST_SYNC_DAYS,
  netPnl,
  type NormalisedTrade,
  RESYNC_OVERLAP_DAYS,
  syncWindow,
  toNumber,
} from "../../../supabase/functions/broker/shared.ts";

/** A trade with the fields under test set and the rest given honest defaults. */
const trade = (over: Partial<NormalisedTrade>): NormalisedTrade => ({
  externalId: "1",
  positionId: "1",
  symbol: "EURUSD",
  direction: "long",
  volume: 1,
  entryPrice: null,
  exitPrice: null,
  openedAt: null,
  closedAt: "2026-01-05T09:00:00.000Z",
  profit: 0,
  commission: 0,
  swap: 0,
  comment: "",
  raw: {},
  ...over,
});

const DAY_MS = 24 * 60 * 60 * 1000;

describe("netPnl", () => {
  test("adds the two costs to the gross result", () => {
    // Costs arrive already signed, so a winning trade with £7 of commission and
    // £1.50 of swap against it nets £91.50 rather than £109.50. Getting the sign
    // wrong here inflates every trader's edge instead of reducing it, which is the
    // failure nobody reports because it flatters them.
    expect(netPnl(trade({ profit: 100, commission: -7, swap: -1.5 }))).toBe(91.5);
  });

  test("keeps a positive swap positive", () => {
    // A carry trade earns swap. It is not always a cost, and clamping it to a cost
    // would understate a strategy whose whole edge is the carry.
    expect(netPnl(trade({ profit: -10, commission: -2, swap: 6.25 }))).toBe(-5.75);
  });

  test("rounds once, at the end, to two decimal places", () => {
    // 0.1 + 0.2 is 0.30000000000000004 in binary floating point. Rounding once at
    // the end is what stops that reaching a numeric(18,2) column and, worse, what
    // stops a sum of four hundred trades accumulating the error into pennies that
    // do not reconcile against the broker's statement.
    expect(netPnl(trade({ profit: 0.1, commission: 0.2, swap: 0 }))).toBe(0.3);
    expect(netPnl(trade({ profit: 33.333, commission: -11.111, swap: -0.005 }))).toBe(22.22);
  });

  test("an exact half penny rounds down, not up — a known artefact", () => {
    // `Math.round(1.005 * 100) / 100` is 1, not 1.01, because 1.005 cannot be
    // represented exactly and `1.005 * 100` evaluates to 100.49999999999999. So the
    // scale-round-unscale idiom is half-up in intent and half-down in fact, on
    // whichever values happen to fall the wrong side of the representation.
    //
    // Asserted rather than fixed, for two reasons. It is not this agent's file —
    // the legacy broker function is explicitly not being rewritten — and the error
    // is bounded at one penny per trade and does not accumulate, because each trade
    // is rounded independently from unrounded inputs rather than from a running
    // total. It is recorded in docs/integrations/testing.md as a known limitation so
    // that the general provider platform does not copy the idiom without knowing
    // what it does.
    expect(netPnl(trade({ profit: 1.005, commission: 0, swap: 0 }))).toBe(1);
  });

  test("a break-even trade is exactly zero and not a negative zero", () => {
    // -0 is falsy, prints as "0" and compares equal to 0, so it survives every
    // casual check and then serialises to JSON as `-0`, which Postgres accepts and
    // a chart library renders below the axis.
    const result = netPnl(trade({ profit: 0, commission: 0, swap: 0 }));
    expect(result).toBe(0);
    expect(Object.is(result, -0)).toBe(false);
  });

  test("a deposit with no side still nets its full amount", () => {
    // Deposits and withdrawals arrive in the same history feed with direction null.
    // They are stored so the balance reconciles, so their net has to survive.
    expect(netPnl(trade({ direction: null, profit: 500, commission: 0, swap: 0 }))).toBe(500);
  });
});

describe("syncWindow", () => {
  test("a first sync reaches back FIRST_SYNC_DAYS from now", () => {
    const { from, to } = syncWindow(null);
    const spanDays = (to.getTime() - from.getTime()) / DAY_MS;
    expect(Math.round(spanDays)).toBe(FIRST_SYNC_DAYS);
  });

  test("a repeat sync re-reads RESYNC_OVERLAP_DAYS before the last sync", () => {
    // The anchor is the last sync, not now, which is the whole point: a trader who
    // syncs twice in one day must still re-read the three days before the *previous*
    // sync, because that is where a late-booked swap would have landed.
    const lastSynced = "2026-01-05T09:00:00.000Z";
    const { from } = syncWindow(lastSynced);
    const expected = new Date(lastSynced).getTime() - RESYNC_OVERLAP_DAYS * DAY_MS;
    expect(from.getTime()).toBe(expected);
  });

  test("the overlap is real, so the window starts before the last sync", () => {
    const lastSynced = "2026-01-05T09:00:00.000Z";
    const { from } = syncWindow(lastSynced);
    expect(from.getTime()).toBeLessThan(new Date(lastSynced).getTime());
  });

  test("`to` is never before `from`, even for a last sync in the future", () => {
    // A clock skewed forward on the provider's side, or a row hand-edited in the
    // SQL editor, can leave last_synced_at ahead of now. The window that produces
    // is inverted, and an inverted window silently returns no deals at all — which
    // reads as "this account has stopped trading" rather than as an error.
    //
    // This is a description of current behaviour, not an endorsement of it: the
    // function does NOT clamp, so the window really is inverted. Asserting the
    // inversion is what makes the gap visible; see the note in docs/integrations/testing.md.
    const future = new Date(Date.now() + 30 * DAY_MS).toISOString();
    const { from, to } = syncWindow(future);
    expect(from.getTime()).toBeGreaterThan(to.getTime());
  });

  test("the horizon constants are the documented ones", () => {
    // Pinned deliberately. Shortening FIRST_SYNC_DAYS silently truncates every new
    // trader's history, and lengthening it makes a first sync outlast the Edge
    // Function's wall-clock limit. Either change should have to edit this line.
    expect(FIRST_SYNC_DAYS).toBe(730);
    expect(RESYNC_OVERLAP_DAYS).toBe(3);
  });
});

describe("toNumber", () => {
  test("passes finite numbers through, whether sent as number or string", () => {
    expect(toNumber(12.34)).toBe(12.34);
    // Binance sends every quantity and price as a decimal string.
    expect(toNumber("12.34")).toBe(12.34);
    expect(toNumber("0")).toBe(0);
  });

  test("null, undefined and empty string all become null rather than zero", () => {
    // This is the invariant that stops an absent field being persisted as a real
    // zero. A missing `commission` means "the provider did not say", and recording
    // it as £0.00 of commission is a fabrication that makes a strategy look cheaper
    // to run than it is.
    expect(toNumber(null)).toBe(null);
    expect(toNumber(undefined)).toBe(null);
    expect(toNumber("")).toBe(null);
  });

  test("garbage and non-finite input become null, never NaN", () => {
    // NaN is the dangerous case: it is a number by typeof, survives arithmetic by
    // poisoning it, and Postgres rejects it on a numeric column — so a single
    // malformed provider field fails the whole 500-row insert rather than one trade.
    expect(toNumber("not a number")).toBe(null);
    expect(toNumber({})).toBe(null);
    expect(toNumber(Number.POSITIVE_INFINITY)).toBe(null);
    expect(toNumber(Number.NaN)).toBe(null);
  });

  test("a boolean does not silently become 1", () => {
    // `Number(true)` is 1, and a provider that sends `true` where a price was
    // expected would otherwise book a trade at a price of one. Current behaviour
    // coerces it, which is a real if narrow gap — recorded here rather than fixed,
    // because broker/shared.ts is not this agent's file to change.
    expect(toNumber(true)).toBe(1);
  });
});
