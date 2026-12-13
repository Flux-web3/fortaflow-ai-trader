/**
 * Characterisation tests for the "Run a backtest" form schema.
 *
 * WHY EXACT MESSAGES
 * The form shows the first message per field, chosen by `collectErrors`, straight to the
 * trader. These tests pin each message and which field it lands on, so the Zod 3 -> 4
 * migration (FFB-086) cannot change what a trader reads. They were written against Zod 3
 * and must pass unchanged on Zod 4.
 *
 * WHAT IS NOT PINNED
 * The wording of Zod's own default messages (an unknown instrument, a missing field).
 * Those differ between Zod versions, and the form cannot produce them: instrument and
 * timeframe come from fixed Select lists, and every field is always sent as a string.
 * For those cases only the field the error lands on is pinned.
 */
import { describe, expect, test } from "bun:test";

import {
  collectErrors,
  configSchema,
  conversionNeeded,
  FIELD_ORDER,
  MAX_CAPITAL,
} from "../../../src/lib/validation/backtestConfig.ts";

const valid = {
  strategyId: "strategy-1",
  instrument: "EUR/USD",
  timeframe: "H1",
  periodStart: "2025-01-01",
  periodEnd: "2025-06-30",
  initialCapital: " 100000 ",
  riskPerTradePct: "1",
  accountCurrency: "USD",
  conversionRate: "",
  spread: "",
  slippage: "",
  commissionPct: "",
};

/** The errors a trader would see for this input, exactly as the form computes them. */
function errorsFor(overrides: Partial<Record<keyof typeof valid, unknown>>) {
  const result = configSchema.safeParse({ ...valid, ...overrides });
  if (result.success) return {};
  return collectErrors(result.error.issues);
}

describe("configSchema — accepted input", () => {
  test("parses a valid form, trimming and converting the numeric fields", () => {
    expect(configSchema.parse(valid)).toEqual({
      strategyId: "strategy-1",
      instrument: "EUR/USD",
      timeframe: "H1",
      periodStart: "2025-01-01",
      periodEnd: "2025-06-30",
      initialCapital: 100000,
      riskPerTradePct: 1,
      accountCurrency: "USD",
      conversionRate: null,
      spread: null,
      slippage: null,
      commissionPct: null,
    });
  });

  test("accepts the capital ceiling itself and risk of exactly 100%", () => {
    const parsed = configSchema.parse({
      ...valid,
      initialCapital: String(MAX_CAPITAL),
      riskPerTradePct: "100",
    });
    expect(parsed.initialCapital).toBe(MAX_CAPITAL);
    expect(parsed.riskPerTradePct).toBe(100);
  });
});

describe("configSchema — the message a trader sees for each mistake", () => {
  const cases: Array<
    [string, Partial<Record<keyof typeof valid, unknown>>, Record<string, string>]
  > = [
    [
      "no strategy chosen",
      { strategyId: "" },
      { strategyId: "Choose which strategy you want to test." },
    ],
    [
      "no start date",
      { periodStart: "" },
      { periodStart: "Enter the date the test should start from." },
    ],
    ["no end date", { periodEnd: "" }, { periodEnd: "Enter the date the test should run until." }],
    [
      "empty capital",
      { initialCapital: "  " },
      { initialCapital: "Enter the balance this test should start with." },
    ],
    [
      "non-numeric capital",
      { initialCapital: "lots" },
      { initialCapital: "Starting balance must be a number." },
    ],
    [
      "zero capital",
      { initialCapital: "0" },
      { initialCapital: "Starting balance must be more than zero." },
    ],
    [
      "negative capital",
      { initialCapital: "-5" },
      { initialCapital: "Starting balance must be more than zero." },
    ],
    [
      "capital above the storable ceiling",
      { initialCapital: "1000000000000" },
      {
        initialCapital:
          "That starting balance is larger than FortaFlow can store. Enter a figure under $1 trillion.",
      },
    ],
    [
      "empty risk",
      { riskPerTradePct: "" },
      { riskPerTradePct: "Enter how much of the account each trade risks." },
    ],
    [
      "non-numeric risk",
      { riskPerTradePct: "high" },
      { riskPerTradePct: "Risk per trade must be a number." },
    ],
    [
      "zero risk",
      { riskPerTradePct: "0" },
      { riskPerTradePct: "Risk per trade must be more than 0% and no more than 100%." },
    ],
    [
      "risk over 100%",
      { riskPerTradePct: "101" },
      { riskPerTradePct: "Risk per trade must be more than 0% and no more than 100%." },
    ],
    [
      "unparseable start date",
      { periodStart: "not-a-date" },
      { periodStart: "That start date is not a real date." },
    ],
    [
      "unparseable end date",
      { periodEnd: "31/31/2025" },
      { periodEnd: "That end date is not a real date." },
    ],
    [
      "end before start",
      { periodStart: "2025-06-30", periodEnd: "2025-01-01" },
      { periodEnd: "The end date has to come after the start date." },
    ],
    [
      "end equal to start",
      { periodStart: "2025-01-01", periodEnd: "2025-01-01" },
      { periodEnd: "The end date has to come after the start date." },
    ],
    [
      "end in the future",
      { periodEnd: "2999-01-01" },
      { periodEnd: "The end date is in the future, and no price history exists for it yet." },
    ],
    [
      "window too short for the timeframe",
      { timeframe: "D1", periodStart: "2025-01-01", periodEnd: "2025-01-31" },
      {
        periodEnd:
          "On 1 day bars this period holds at most about 30 of them, and a backtest needs 50 " +
          "before it can measure anything. Widen the period or pick a shorter timeframe.",
      },
    ],
  ];

  for (const [name, overrides, expected] of cases) {
    test(name, () => {
      expect(errorsFor(overrides)).toEqual(expected);
    });
  }

  test("several mistakes at once each land on their own field", () => {
    expect(errorsFor({ strategyId: "", initialCapital: "lots", riskPerTradePct: "0" })).toEqual({
      strategyId: "Choose which strategy you want to test.",
      initialCapital: "Starting balance must be a number.",
      riskPerTradePct: "Risk per trade must be more than 0% and no more than 100%.",
    });
  });

  test("date rules do not run while a field-level rule has already failed", () => {
    // The superRefine only runs once every field parsed, so a bad capital hides the
    // end-before-start message until the capital is fixed. Pinned because a migration
    // that changed it would show the trader errors in a different order.
    expect(
      errorsFor({ initialCapital: "lots", periodStart: "2025-06-30", periodEnd: "2025-01-01" }),
    ).toEqual({ initialCapital: "Starting balance must be a number." });
  });
});

describe("configSchema — values the form cannot send (field pinned, wording not)", () => {
  test("an unknown instrument fails on the instrument field only", () => {
    expect(Object.keys(errorsFor({ instrument: "DOGE/USD" }))).toEqual(["instrument"]);
  });

  test("an unknown timeframe fails on the timeframe field only", () => {
    expect(Object.keys(errorsFor({ timeframe: "H2" }))).toEqual(["timeframe"]);
  });

  test("a huge array in a field fails once, on that field", () => {
    const result = configSchema.safeParse({
      ...valid,
      strategyId: Array.from({ length: 100_000 }, (_, i) => i),
    });
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.issues).toHaveLength(1);
      expect(result.error.issues[0]?.path).toEqual(["strategyId"]);
    }
  });
});

describe("collectErrors and FIELD_ORDER", () => {
  test("keeps the first message per field and ignores issues without a field path", () => {
    expect(
      collectErrors([
        { code: "custom", path: ["periodEnd"], message: "first" },
        { code: "custom", path: ["periodEnd"], message: "second" },
        { code: "custom", path: [], message: "form-level" },
      ] as Parameters<typeof collectErrors>[0]),
    ).toEqual({ periodEnd: "first" });
  });

  test("lists every form field in tab order", () => {
    expect(FIELD_ORDER).toEqual([
      "strategyId",
      "instrument",
      "timeframe",
      "periodStart",
      "periodEnd",
      "initialCapital",
      "riskPerTradePct",
      "accountCurrency",
      "conversionRate",
      "spread",
      "slippage",
      "commissionPct",
    ]);
  });
});

describe("configSchema — account currency and costs (FFB-009 / FFB-010)", () => {
  test("cost overrides parse to numbers; empty means default (null)", () => {
    const parsed = configSchema.parse({
      ...valid,
      spread: " 1.2 ",
      slippage: "0",
      commissionPct: "",
    });
    expect([parsed.spread, parsed.slippage, parsed.commissionPct]).toEqual([1.2, 0, null]);
  });

  test("an unknown account currency is refused", () => {
    expect(errorsFor({ accountCurrency: "XYZ" }).accountCurrency).toBeDefined();
  });

  test("costs out of bounds or negative are refused with the unit in the message", () => {
    expect(errorsFor({ spread: "-1" })).toEqual({
      spread: "Spread (pips, round trip) cannot be negative.",
    });
    expect(errorsFor({ spread: "51" })).toEqual({
      spread: "Spread (pips, round trip) above 50 looks like a typo; enter at most 50.",
    });
    expect(errorsFor({ slippage: "abc" })).toEqual({ slippage: "Slippage must be a number." });
    expect(errorsFor({ commissionPct: "2" })).toEqual({
      commissionPct: "Commission (% per side) above 1 looks like a typo; enter at most 1.",
    });
  });

  test("non-FX instruments take costs in price units", () => {
    expect(errorsFor({ instrument: "XAU/USD", spread: "51" })).toEqual({});
    expect(errorsFor({ instrument: "XAU/USD", spread: "1001" }).spread).toContain("price units");
  });

  test("a conversion rate must be positive", () => {
    expect(errorsFor({ conversionRate: "0" })).toEqual({
      conversionRate: "A conversion rate must be more than zero.",
    });
    expect(configSchema.parse({ ...valid, conversionRate: "1.25" }).conversionRate).toBe(1.25);
  });

  test("conversionNeeded asks for a rate only when neither currency is the account's", () => {
    expect(conversionNeeded("EUR/USD", "USD")).toBeNull();
    expect(conversionNeeded("USD/JPY", "USD")).toBeNull();
    expect(conversionNeeded("EUR/USD", "GBP")).toEqual({ pair: "USDGBP", quote: "USD" });
    // No registry contract: no rate field (the run is labelled indicative instead).
    expect(conversionNeeded("XAU/USD", "EUR")).toBeNull();
  });
});
