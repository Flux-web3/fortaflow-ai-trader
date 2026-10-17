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

/**
 * A money figure with no unit on it: grouped, two decimals, optionally signed.
 *
 * WHEN TO REACH FOR THIS INSTEAD OF `currency`
 * Only when the denomination is genuinely unknown and the figure still has to be shown.
 * `currency` defaults to USD, which is right for the rest of the app — almost everything
 * here is dollar-denominated and a missing code is a missing code, not a missing currency.
 * It is wrong for broker-reported data, where the account carries its own denomination and
 * a dropped code means we were never told: a EUR balance stamped with `$` is a plausible
 * number in a currency the trader does not hold, which is worse than a number with no
 * symbol at all.
 *
 * So the rule the provider surfaces follow is: a lone scalar — a balance tile, a single
 * headline figure — is WITHHELD when its code is unknown, because an amount with no unit
 * answers nothing on its own. A figure in a row of its own kind — a table column, a stat
 * list — is printed through this function, because its neighbours and its column heading
 * supply the context a tile has to carry by itself, and a column of dashes would destroy
 * the magnitude comparison that is the entire reason the table is a table.
 *
 * Two decimals and not `instrumentAmount`'s eight: this is a quantity of money, not a
 * price. The sign handling matches `currency` exactly so the two can sit in one column
 * without the leading character jumping as the code appears and disappears.
 */
export const amount = (value: number, opts: { sign?: boolean } = {}) => {
  const body = new Intl.NumberFormat("en-US", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(Math.abs(value));
  if (!opts.sign) return value < 0 ? `-${body}` : body;
  return `${value < 0 ? "-" : "+"}${body}`;
};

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
 * A fourth copy, `chart.ts`'s `formatR`, has now been folded in too. It agreed with
 * `{ digits: 2 }` on every finite input and so looked redundant, but it signed by hand
 * around `Math.abs(v).toFixed(2)`, which renders an unbounded R as `+InfinityR` — precisely
 * the case this helper exists to get right. It now delegates here and keeps its name, because
 * a chart label wants a bare function at the call site.
 *
 * Digits and non-finite handling both delegate to `ratio`, so an unbounded input prints
 * `∞R` instead of the `+InfinityR` a bare `toFixed` produced — and a negative non-finite
 * prints a bare em dash, because `—R` is not a quantity. Only the leading `+` and the `R`
 * are added here.
 *
 * Every call site is now aligned, and the split is by meaning rather than by file: an
 * average passes `{ digits: 2 }` because expectancy lives in the 0.0x–0.5x band, while an
 * accumulated total — `coachService`'s net R and total R cost — stays at one decimal
 * because a total lives in whole-R territory where a second decimal is noise.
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
 * A remaining duration as `m:ss` — a deadline ticking down, not a wall-clock time.
 *
 * WHY IT FLOORS RATHER THAN ROUNDS
 * This renders time left on something that stops working when it runs out, so the two
 * directions of error are not equivalent. Flooring under-promises: with 9.6 seconds left
 * it says `0:09`, and at 0.4 seconds it already says `0:00` while the thing is briefly
 * still valid. Rounding or ceiling would show `0:01` after the deadline had passed, which
 * is the one output that turns "your code expired" into "the app said I had a second left
 * and it lied". Being early is invisible; being late is a support ticket.
 *
 * Clamps at zero rather than printing `-0:03`. A negative input is normal, not a bug —
 * a countdown reaches its deadline between ticks.
 *
 * Minutes are unpadded and uncapped: `9:07`, `0:00`, and `61:00` if a caller ever hands
 * it more than an hour. Padding the minute would read as a clock time rather than a
 * duration, which is the opposite of what this is for.
 */
export const countdown = (ms: number) => {
  const total = Math.max(0, Math.floor(ms / 1_000));
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, "0")}`;
};

/**
 * How long ago something happened, in words.
 *
 * For a signal whose meaning is its recency — a heartbeat from a machine, a last-seen
 * timestamp. `dateTime` is the wrong tool there: `Aug 26, 14:32` makes a reader do the
 * subtraction against a clock they may not share, and the question being asked is only
 * ever "is this thing still alive", which is an interval and not an instant.
 *
 * Past a day it hands off to `dateTime`, because at that range the exact moment is the
 * more useful fact and "37 hours ago" is arithmetic nobody asked for.
 *
 * `now` is a parameter rather than a call to `Date.now()` inside so that the boundaries
 * are testable. Callers pass nothing.
 *
 * WHY A FUTURE TIMESTAMP READS AS "moments ago"
 * The browser clock and the server clock disagree by seconds routinely and by minutes
 * occasionally, so `now - then` going negative is an ordinary event rather than a
 * corrupted record. "in 4 minutes" beside a device that has already reported is
 * nonsense a trader would have to reason about; the truthful reading of a heartbeat
 * timestamped slightly ahead of us is that it just arrived.
 */
export const sinceLabel = (iso: string, now: number = Date.now()) => {
  const then = new Date(iso).getTime();
  if (!Number.isFinite(then)) return "at an unknown time";

  const seconds = Math.floor((now - then) / 1_000);
  if (seconds < 60) return "moments ago";

  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes} minute${minutes === 1 ? "" : "s"} ago`;

  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} hour${hours === 1 ? "" : "s"} ago`;

  return dateTime(iso);
};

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
