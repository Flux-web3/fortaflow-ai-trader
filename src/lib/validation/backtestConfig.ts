/**
 * Validation for the "Run a backtest" form (src/routes/backtests.new.tsx).
 *
 * Moved out of the route module unchanged, so the schema can be exercised by
 * tests/lib/validation without importing a React route, its UI kit and the Supabase
 * client. The route imports everything from here; behaviour and messages are the same.
 */
import { z } from "zod";
import type { Timeframe } from "../types";
import { costUnitFor, validateCosts } from "../backtest/costs";
import { ACCOUNT_CURRENCIES, conversionFor, resolveContract } from "../backtest/instruments";

/**
 * An optional number typed as a string: empty means "not given" (null), anything else must
 * be a finite number. Bounds are checked in the object refinement, which knows the unit.
 */
const optionalNumber = (what: string) =>
  z
    .string()
    .max(32)
    .trim()
    .refine((v) => v === "" || Number.isFinite(Number(v)), `${what} must be a number.`)
    .transform((v) => (v === "" ? null : Number(v)));

export const timeframes = [
  "M1",
  "M5",
  "M15",
  "M30",
  "H1",
  "H4",
  "D1",
  "W1",
] as const satisfies readonly Timeframe[];

export const instruments = [
  "EUR/USD",
  "GBP/USD",
  "USD/JPY",
  "XAU/USD",
  "BTC/USD",
  "ETH/USD",
  "US100",
] as const;

/** How each timeframe reads in a sentence, so labels are not four-letter codes alone. */
export const timeframeLabels: Record<Timeframe, string> = {
  M1: "1 minute",
  M5: "5 minutes",
  M15: "15 minutes",
  M30: "30 minutes",
  H1: "1 hour",
  H4: "4 hours",
  D1: "1 day",
  W1: "1 week",
};

/**
 * Bars a 24/7 market would print per day, used only to reject a window that cannot
 * possibly work.
 *
 * Deliberately the most generous estimate available: forex closes at weekends and the
 * indices keep shorter hours still, so the real count is always lower than this. The
 * check below therefore only fires when the window is short enough to fail even under
 * the friendliest assumption, which keeps it from blocking a run that would have been
 * fine.
 */
export const BARS_PER_DAY: Record<Timeframe, number> = {
  M1: 1440,
  M5: 288,
  M15: 96,
  M30: 48,
  H1: 24,
  H4: 6,
  D1: 1,
  W1: 1 / 7,
};

/**
 * The engine's own floor, mirrored here so the trader learns about it in a hundredth of
 * a second rather than after a four-second price fetch.
 *
 * It is a copy of `MIN_BARS` in src/lib/backtest/engine.ts, which is module-private. If
 * that constant moves, this check gets conservative rather than wrong — the engine still
 * throws its own sentence, and this one just stops catching the case early.
 */
export const MIN_BARS = 50;

/**
 * `initial_capital` is `numeric(14, 2)`, so anything above this overflows on insert —
 * after the fetch and the whole replay have already run. Caught here instead.
 */
export const MAX_CAPITAL = 999_999_999_999.99;

export const today = () => new Date().toISOString().slice(0, 10);

/**
 * WHY THE NUMERIC FIELDS ARE PARSED FROM STRINGS
 * They used to be `useState(1)` fed by `Number(e.target.value)`, which turns an empty
 * box into `NaN` and sends it onward. The engine does reject `NaN` — but only after the
 * price fetch, so clearing a field bought a four-second wait for a sentence about
 * capital. Strings in state, numbers out of the schema, errors before the network.
 *
 * WHY RISK IS CAPPED AT 100
 * The engine only asserts `riskPerTradePct > 0`, and sizing is
 * `(equity * risk) / 100 / stopDistance` with no ceiling and no floor under equity. At
 * 500 the first loser takes roughly five times the account, equity goes negative, and
 * every later signal is silently dropped by the `units > 0` guard — so the run
 * *completes*, with a negative equity curve and a truncated trade list, and nothing
 * anywhere says it was nonsense. Above 100 there is no reading of the result that is
 * true. 100 is also what `profiles.risk_pct` has been constrained to since migration
 * 0005, so this agrees with the rest of the app rather than inventing a number.
 */
export const configSchema = z
  .object({
    strategyId: z.string().min(1, "Choose which strategy you want to test."),
    instrument: z.enum(instruments),
    timeframe: z.enum(timeframes),
    periodStart: z.string().min(1, "Enter the date the test should start from."),
    periodEnd: z.string().min(1, "Enter the date the test should run until."),
    initialCapital: z
      .string()
      .trim()
      .min(1, "Enter the balance this test should start with.")
      .refine((v) => Number.isFinite(Number(v)), "Starting balance must be a number.")
      .transform(Number)
      .refine((n) => n > 0, "Starting balance must be more than zero.")
      .refine(
        (n) => n <= MAX_CAPITAL,
        "That starting balance is larger than FortaFlow can store. Enter a figure under $1 trillion.",
      ),
    riskPerTradePct: z
      .string()
      .trim()
      .min(1, "Enter how much of the account each trade risks.")
      .refine((v) => Number.isFinite(Number(v)), "Risk per trade must be a number.")
      .transform(Number)
      .refine(
        (n) => n > 0 && n <= 100,
        "Risk per trade must be more than 0% and no more than 100%.",
      ),
    /** FFB-009: the currency money is stated in. */
    accountCurrency: z.enum(ACCOUNT_CURRENCIES),
    /** Quote -> account rate, needed only when neither currency of the pair is the account's. */
    conversionRate: optionalNumber("The conversion rate"),
    /** FFB-010: cost overrides, in pips / price units and % per side. Empty = default. */
    spread: optionalNumber("Spread"),
    slippage: optionalNumber("Slippage"),
    commissionPct: optionalNumber("Commission"),
  })
  .superRefine(
    (value, ctx) => {
      const start = Date.parse(value.periodStart);
      const end = Date.parse(value.periodEnd);
      const issue = (path: "periodStart" | "periodEnd", message: string) =>
        ctx.addIssue({ code: "custom", path: [path], message });
      const issue2 = (path: "conversionRate", message: string) =>
        ctx.addIssue({ code: "custom", path: [path], message });

      if (!Number.isFinite(start))
        return issue("periodStart", "That start date is not a real date.");
      if (!Number.isFinite(end)) return issue("periodEnd", "That end date is not a real date.");

      if (end <= start) {
        return issue("periodEnd", "The end date has to come after the start date.");
      }
      if (end > Date.parse(today())) {
        return issue(
          "periodEnd",
          "The end date is in the future, and no price history exists for it yet.",
        );
      }

      // Only fires when the window cannot work even for a market that never closes.
      const costs = validateCosts(value.instrument, {
        spread: value.spread,
        slippage: value.slippage,
        commissionPct: value.commissionPct,
      });
      if (!costs.ok) {
        for (const e of costs.errors)
          ctx.addIssue({ code: "custom", path: [e.field], message: e.message });
        return;
      }
      if (value.conversionRate !== null && !(value.conversionRate > 0)) {
        return issue2("conversionRate", "A conversion rate must be more than zero.");
      }

      const spanDays = (end - start) / 86_400_000;
      const optimisticBars = Math.floor(spanDays * BARS_PER_DAY[value.timeframe]);
      if (optimisticBars < MIN_BARS) {
        issue(
          "periodEnd",
          `On ${timeframeLabels[value.timeframe]} bars this period holds at most about ` +
            `${optimisticBars} of them, and a backtest needs ${MIN_BARS} before it can measure ` +
            `anything. Widen the period or pick a shorter timeframe.`,
        );
      }
    },
    // Zod 3 ran an object-level refinement only when every field had already parsed;
    // Zod 4 runs it after non-fatal field failures too. `when` keeps the Zod 3
    // behaviour, so a trader with a bad starting balance does not also get date
    // errors in the same pass. Pinned by tests/lib/validation/backtestConfig.test.ts.
    { when: (payload) => payload.issues.length === 0 },
  );

export type FieldName =
  | "strategyId"
  | "instrument"
  | "timeframe"
  | "periodStart"
  | "periodEnd"
  | "initialCapital"
  | "riskPerTradePct"
  | "accountCurrency"
  | "conversionRate"
  | "spread"
  | "slippage"
  | "commissionPct";

export type FieldErrors = Partial<Record<FieldName, string>>;

/** Tab order, so a rejected submit lands the caret on the first thing to fix. */
export const FIELD_ORDER: readonly FieldName[] = [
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
];

/**
 * Whether the run form must ask for a conversion rate: the pair has a registry contract and
 * neither of its currencies is the account currency. Null when no rate is needed.
 */
export function conversionNeeded(
  instrument: string,
  accountCurrency: string,
): { pair: string; quote: string } | null {
  const contract = resolveContract(instrument);
  if (!contract) return null;
  const c = conversionFor(contract, { currency: accountCurrency, currencySource: "user" });
  return c.kind === "unavailable" ? { pair: c.pair ?? "", quote: contract.quote } : null;
}

export { costUnitFor };

export function collectErrors(issues: readonly z.core.$ZodIssue[]): FieldErrors {
  const errors: FieldErrors = {};
  for (const issue of issues) {
    const key = issue.path[0];
    if (typeof key !== "string") continue;
    const field = key as FieldName;
    // First message per field wins; the later ones are usually the same problem
    // restated by a second refinement.
    if (!(field in errors)) errors[field] = issue.message;
  }
  return errors;
}
