/**
 * A monetary amount.
 *
 * `code` overrides the currency. It defaults to USD because most of the app is
 * denominated there, but a synced broker account reports its own — a EUR account's
 * balance has to render as `€12,430.55`, never `$12,430.55 EUR`, which is what
 * appending the ISO code beside a hardcoded dollar sign used to produce.
 *
 * A code Intl will not accept is suffixed instead of substituted: exchange accounts
 * settle in things that are not ISO 4217 currencies, and `USDT` is four letters, so
 * `Intl.NumberFormat` rejects it outright. Falling back to USD there would print a
 * dollar sign over a stablecoin balance — plausible-looking and wrong — so the number
 * is formatted plainly and the asset named after it: `1,234.56 USDT`.
 *
 * `sign: true` forces a leading `+` or `-`; otherwise only negatives are marked.
 */
export const currency = (value: number, opts: { sign?: boolean; code?: string } = {}) => {
  const magnitude = Math.abs(value);
  const code = opts.code?.trim().toUpperCase();

  let formatted: string;
  try {
    formatted = new Intl.NumberFormat("en-US", {
      style: "currency",
      currency: code || "USD",
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    }).format(magnitude);
  } catch {
    // RangeError: not a well-formed currency code. Name the asset rather than
    // guessing a symbol for it.
    const plain = new Intl.NumberFormat("en-US", {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    }).format(magnitude);
    formatted = code ? `${plain} ${code}` : plain;
  }

  if (!opts.sign) return value < 0 ? `-${formatted}` : formatted;
  return `${value < 0 ? "-" : "+"}${formatted}`;
};

export const compactCurrency = (value: number) =>
  new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: "USD",
    notation: "compact",
    maximumFractionDigits: 1,
  }).format(value);

export const percent = (value: number, opts: { sign?: boolean; digits?: number } = {}) => {
  const digits = opts.digits ?? 1;
  const body = `${Math.abs(value).toFixed(digits)}%`;
  if (!opts.sign) return value < 0 ? `-${body}` : body;
  return `${value < 0 ? "-" : "+"}${body}`;
};

/**
 * A dimensionless ratio — profit factor, Sharpe, win/loss, expectancy in R. Two
 * decimals, no unit, no sign forcing. Distinct from `currency` (which would stamp a
 * `$` on a profit factor) and from `percent` (which would append a `%` to a Sharpe of
 * 1.85 and read as "1.85%"). A non-finite input renders as `∞` rather than the literal
 * `Infinity` or `NaN` a bare template would print: profit factor with zero gross loss
 * is genuinely unbounded, and that is the honest symbol for it.
 */
export const ratio = (value: number, opts: { digits?: number } = {}) => {
  if (!Number.isFinite(value)) return value > 0 ? "∞" : "—";
  return value.toFixed(opts.digits ?? 2);
};

/**
 * A risk multiple — a result expressed in units of the risk taken, signed and suffixed
 * `R`. One decimal by default, which is the right resolution for a single trade's result
 * or an accumulated net R: those live in whole-R territory, where a second decimal is
 * noise.
 *
 * `digits` exists because expectancy does not live there. Expectancy in R is an average,
 * so it sits in the 0.0x–0.5x band where one decimal prints +0.16R and +0.24R as the same
 * string — collapsing the difference the figure is read for. Three separate route files
 * had each grown a private two-decimal copy of this function for exactly that reason. A
 * local copy is how a formatter drifts: the same expectancy read +0.16R on a backtest page
 * and +0.2R on the strategy page that owns it, because those two call sites disagreed
 * about digits rather than about the number.
 *
 * A fourth copy, `chart.ts`'s `formatR`, agrees with `{ digits: 2 }` on every finite input
 * and so looks redundant — but it signs by hand around `Math.abs(v).toFixed(2)`, which
 * renders an unbounded R as `+InfinityR`. That is precisely the case this helper exists to
 * get right, so the two are not interchangeable. It is left alone only because that file
 * is untracked and belongs to another author.
 *
 * Digits and non-finite handling both delegate to `ratio`, so an unbounded input prints
 * `∞R` instead of the `+InfinityR` a bare `toFixed` produced — and a negative non-finite
 * prints a bare em dash, because `—R` is not a quantity. Only the leading `+` and the `R`
 * are added here.
 *
 * `coachService` is now aligned: its four averages — expectancy, average R per trade,
 * average R cost, and expectancy by volatility — pass `{ digits: 2 }`, while net R and
 * total R cost stay at one decimal because an accumulated total lives in whole-R territory.
 * `strategies.$strategyId` is the last one-decimal expectancy left, and it carries in-flight
 * work by another author, so switching it belongs with whoever lands that.
 */
export const rMultiple = (value: number, opts: { digits?: number } = {}) => {
  const body = ratio(value, { digits: opts.digits ?? 1 });
  if (!Number.isFinite(value)) return body === "∞" ? "∞R" : body;
  return `${value > 0 ? "+" : ""}${body}R`;
};

/**
 * A whole count — trades, wins, sessions — with a thousands separator and no decimals.
 * `12 trades` and `1,240 trades`, never `1240` or `1,240.00`. Rounds defensively; a
 * fractional count is a caller bug, not something to render with a false `.0`.
 */
export const count = (value: number) =>
  new Intl.NumberFormat("en-US", { maximumFractionDigits: 0 }).format(Math.round(value));

export const shortDate = (iso: string) =>
  new Date(iso).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });

export const dateTime = (iso: string) =>
  new Date(iso).toLocaleString("en-US", {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });

export const timeOnly = (iso: string) =>
  new Date(iso).toLocaleTimeString("en-US", { hour: "2-digit", minute: "2-digit", hour12: false });

/**
 * The colour class for a signed figure: profit, loss, or flat.
 *
 * Returns `text-success`, not `text-secondary`. The two resolve to the same green in
 * both schemes today, so this is not a visual change — it is a naming one. `secondary`
 * is the brand accent role and is free to be re-hued on a brand pass; `success` is the
 * semantic role and is not. A profit figure that silently followed a brand refresh to,
 * say, teal-blue would stop reading as profit, so the semantic token is the only correct
 * one here.
 *
 * Colour alone is never sufficient (WCAG 1.4.1) — callers must also render a sign or an
 * arrow. `currency`, `percent` and `rMultiple` all take `sign: true` for exactly that.
 */
export const toneFor = (value: number) =>
  value > 0 ? "text-success" : value < 0 ? "text-destructive" : "text-on-surface";
