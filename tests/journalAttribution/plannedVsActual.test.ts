/**
 * SPR-08 (FFB-017): pva-1. Every check, every status, and the stop geometry in both
 * directions, with pip sizes from the registry (ir-1), percentage stops, quote-grid
 * rounding and invalid placement. Nothing here uses a tolerance: the owner decision is
 * stored precision with no band.
 */
import { describe, expect, test } from "bun:test";
import {
  NOT_CHECKED,
  plannedVsActual,
  tallyChecks,
  type CheckId,
  type PvaTrade,
} from "../../src/lib/journalAttribution/plannedVsActual";
import type { StrategyDefinition } from "../../src/lib/types";

type Risk = { riskPerTradePct: number | null; stop: unknown; flatAtUtcDayEnd: boolean };

function definition(
  over: {
    instruments?: string[];
    sessions?: string[];
    spec?: false | { direction?: "long" | "short" | null; risk?: Partial<Risk> };
  } = {},
): StrategyDefinition {
  const spec =
    over.spec === false
      ? undefined
      : {
          direction: over.spec?.direction === undefined ? "long" : over.spec.direction,
          risk: {
            riskPerTradePct: 1,
            stop: { kind: "pips", pips: 20 },
            flatAtUtcDayEnd: false,
            ...(over.spec?.risk ?? {}),
          },
        };
  return {
    name: "S",
    instruments: over.instruments ?? ["EUR/USD"],
    sessions: over.sessions ?? ["London"],
    risk: {
      riskPerTradePct: 2,
      stopLoss: "20 pips",
      takeProfit: "2R",
      positionSizing: "fixed",
      maxConcurrentPositions: 1,
      maxDailyLossPct: 3,
    },
    ...(spec ? { spec } : {}),
  } as unknown as StrategyDefinition;
}

const trade = (over: Partial<PvaTrade> = {}): PvaTrade => ({
  instrument: "EURUSD",
  direction: "long",
  enteredAt: "2024-03-04T08:30:00.000Z",
  exitedAt: "2024-03-04T12:00:00.000Z",
  entryPrice: 1.1,
  stopPrice: 1.098,
  actualRiskPct: 1,
  ...over,
});

const check = (id: CheckId, def: StrategyDefinition, t: PvaTrade) =>
  plannedVsActual(def, t).checks.find((c) => c.id === id)!;

describe("P1 instrument", () => {
  test("listed (formatting normalised), registry-but-unlisted, unknown alias, none listed", () => {
    expect(check("instrument", definition(), trade()).status).toBe("matched");
    expect(check("instrument", definition(), trade({ instrument: "GBPUSD" })).status).toBe(
      "deviated",
    );
    expect(check("instrument", definition(), trade({ instrument: "EURUSD.m" })).status).toBe(
      "not-evaluable",
    );
    expect(check("instrument", definition({ instruments: [] }), trade()).status).toBe(
      "not-evaluable",
    );
  });
});

describe("P2 direction", () => {
  test("matched, deviated, unstated, pre-spec version", () => {
    expect(check("direction", definition(), trade()).status).toBe("matched");
    expect(
      check("direction", definition(), trade({ direction: "short", stopPrice: 1.102 })).status,
    ).toBe("deviated");
    expect(check("direction", definition({ spec: { direction: null } }), trade()).status).toBe(
      "not-evaluable",
    );
    expect(check("direction", definition({ spec: false }), trade()).status).toBe("not-evaluable");
  });
});

describe("P3 session (engine hours, fixed UTC)", () => {
  test("inside London, outside every listed session, no entry time, none listed", () => {
    expect(check("session", definition(), trade()).status).toBe("matched");
    expect(
      check("session", definition(), trade({ enteredAt: "2024-03-04T18:00:00.000Z" })).status,
    ).toBe("deviated");
    expect(check("session", definition(), trade({ enteredAt: null })).status).toBe("not-evaluable");
    expect(check("session", definition({ sessions: [] }), trade()).status).toBe("not-evaluable");
  });
});

describe("P4 risk is an exact target, compared at 3 decimals", () => {
  test("equal is matched; above and below are both deviations", () => {
    expect(check("risk", definition(), trade()).status).toBe("matched");
    expect(check("risk", definition(), trade({ actualRiskPct: 1.001 }))).toMatchObject({
      status: "deviated",
      deviation: "above-plan",
    });
    expect(check("risk", definition(), trade({ actualRiskPct: 0.5 }))).toMatchObject({
      status: "deviated",
      deviation: "below-plan",
    });
  });
  test("no tolerance: 0.999 against 1 is a deviation", () => {
    expect(check("risk", definition(), trade({ actualRiskPct: 0.999 })).deviation).toBe(
      "below-plan",
    );
  });
  test("a plan stated beyond 3 decimals is not rounded to fit", () => {
    expect(
      check(
        "risk",
        definition({ spec: { risk: { riskPerTradePct: 0.3333 } } }),
        trade({ actualRiskPct: 0.333 }),
      ).status,
    ).toBe("not-evaluable");
  });
  test("not recorded, not stated, and the legacy risk figure is never used", () => {
    expect(check("risk", definition(), trade({ actualRiskPct: null })).status).toBe(
      "not-evaluable",
    );
    expect(
      check("risk", definition({ spec: { risk: { riskPerTradePct: null } } }), trade()).status,
    ).toBe("not-evaluable");
    expect(check("risk", definition({ spec: false }), trade({ actualRiskPct: 2 })).status).toBe(
      "not-evaluable",
    );
  });
});

describe("P5 stop distance geometry", () => {
  const pips = (n: number) => definition({ spec: { risk: { stop: { kind: "pips", pips: n } } } });
  const pct = (n: number) =>
    definition({
      instruments: ["BTCUSDT", "EURUSD"],
      spec: { risk: { stop: { kind: "percent", pct: n } } },
    });

  test("long EURUSD: entry 1.10000, stop 1.09800 = 20 pips (pip 0.0001, 5 decimals)", () => {
    expect(check("stop", pips(20), trade()).status).toBe("matched");
    expect(check("stop", pips(25), trade())).toMatchObject({
      status: "deviated",
      deviation: "tighter",
    });
    expect(check("stop", pips(15), trade())).toMatchObject({
      status: "deviated",
      deviation: "wider",
    });
  });
  test("short EURUSD: the stop is above entry", () => {
    const short = trade({ direction: "short", stopPrice: 1.102 });
    expect(check("stop", pips(20), short).status).toBe("matched");
    expect(
      check("stop", pips(20), trade({ direction: "short", stopPrice: 1.1021 })).deviation,
    ).toBe("wider");
  });
  test("USDJPY uses its own pip (0.01) and 3 decimals", () => {
    const jpy = trade({ instrument: "USDJPY", entryPrice: 150, stopPrice: 149.8 });
    expect(check("stop", pips(20), jpy).status).toBe("matched");
    expect(
      check("stop", pips(20), trade({ instrument: "USDJPY", entryPrice: 150, stopPrice: 149.81 }))
        .deviation,
    ).toBe("tighter");
  });
  test("fractional pips land on the quote grid (15.5 pips = 155 ticks exactly)", () => {
    expect(check("stop", pips(15.5), trade({ stopPrice: 1.09845 })).status).toBe("matched");
  });
  test("percent of entry, on the quote grid, halves away from zero", () => {
    expect(
      check("stop", pct(2), trade({ instrument: "BTCUSDT", entryPrice: 50000, stopPrice: 49000 }))
        .status,
    ).toBe("matched");
    // 0.5% of 1.10005 = 0.005500250 -> 550.025 ticks -> 550 ticks -> stop 1.09455
    expect(check("stop", pct(0.5), trade({ entryPrice: 1.10005, stopPrice: 1.09455 })).status).toBe(
      "matched",
    );
    expect(
      check("stop", pct(0.5), trade({ entryPrice: 1.10005, stopPrice: 1.09454 })).deviation,
    ).toBe("wider");
    // 0.5% of 1.10010 = 0.0055005 -> 550.05 -> 550; 0.5% of 1.10100 = 0.005505 -> 550.5 -> 551 (half away)
    expect(check("stop", pct(0.5), trade({ entryPrice: 1.101, stopPrice: 1.09549 })).status).toBe(
      "matched",
    );
  });
  test("short percentage stop", () => {
    expect(
      check(
        "stop",
        pct(2),
        trade({ instrument: "BTCUSDT", direction: "short", entryPrice: 50000, stopPrice: 51000 }),
      ).status,
    ).toBe("matched");
  });
  test("not evaluable: pip stop on crypto (no pip), ATR/swing, no stop, unknown instrument, over-precise price", () => {
    expect(
      check("stop", pips(20), trade({ instrument: "BTCUSDT", entryPrice: 50000, stopPrice: 49000 }))
        .status,
    ).toBe("not-evaluable");
    expect(
      check(
        "stop",
        definition({ spec: { risk: { stop: { kind: "atr", multiple: 1.5, period: 14 } } } }),
        trade(),
      ).status,
    ).toBe("not-evaluable");
    expect(
      check(
        "stop",
        definition({ spec: { risk: { stop: { kind: "swing", lookback: 5 } } } }),
        trade(),
      ).status,
    ).toBe("not-evaluable");
    expect(check("stop", pips(20), trade({ stopPrice: null })).status).toBe("not-evaluable");
    expect(
      check("stop", pips(20), trade({ instrument: "XAUUSD", entryPrice: 2000, stopPrice: 1990 }))
        .status,
    ).toBe("not-evaluable");
    expect(check("stop", pips(20), trade({ entryPrice: 1.100001 })).status).toBe("not-evaluable");
    expect(check("stop", definition({ spec: false }), trade()).status).toBe("not-evaluable");
  });
  test("invalid placement (stop on the profit side) is never scored as a match", () => {
    const wrong = check("stop", pips(20), trade({ stopPrice: 1.102 }));
    expect(wrong.status).toBe("not-evaluable");
    expect(wrong.detail).toContain("loss side");
    expect(check("stop", pips(0), trade({ stopPrice: 1.1 })).status).toBe("not-evaluable");
  });
  test("the reported distances are in price and pips", () => {
    const c = check("stop", pips(25), trade());
    expect(c.planned).toBe("25 pips = 0.00250 (25.0 pips)");
    expect(c.actual).toBe("0.00200 (20.0 pips) from entry");
  });
});

describe("P6 flat by UTC day end", () => {
  const on = definition({ spec: { risk: { flatAtUtcDayEnd: true } } });
  test("not required, same UTC day, held past midnight, no exit", () => {
    expect(check("dayEnd", definition(), trade()).status).toBe("not-applicable");
    expect(check("dayEnd", on, trade()).status).toBe("matched");
    expect(check("dayEnd", on, trade({ exitedAt: "2024-03-05T00:00:00.000Z" })).status).toBe(
      "deviated",
    );
    expect(check("dayEnd", on, trade({ exitedAt: null })).status).toBe("not-evaluable");
  });
});

test("deterministic, versioned, and states what it does not check", () => {
  const a = plannedVsActual(definition(), trade());
  expect(plannedVsActual(definition(), trade())).toEqual(a);
  expect(a.version).toBe("pva-1");
  expect(a.checks.map((c) => c.id)).toEqual([
    "instrument",
    "direction",
    "session",
    "risk",
    "stop",
    "dayEnd",
  ]);
  expect(NOT_CHECKED.map((n) => n.field)).toContain("Maximum daily loss");
});

test("tallyChecks counts each status per check", () => {
  const t = tallyChecks([
    plannedVsActual(definition(), trade()),
    plannedVsActual(definition(), trade({ actualRiskPct: 2 })),
  ]);
  expect(t.risk).toEqual({ matched: 1, deviated: 1, "not-evaluable": 0, "not-applicable": 0 });
  expect(t.dayEnd["not-applicable"]).toBe(2);
});
