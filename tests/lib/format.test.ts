/**
 * WHAT THIS IS GUARDING
 *
 * Every number a trader reads passes through this module, and its failure mode is silent:
 * a wrong format still renders, still looks like a figure, and gets believed. The cases
 * below are the ones where a plausible-looking output would be a lie —
 *
 *   - a `$` stamped on a USDT balance, because `Intl` rejected the code and the old path
 *     fell back to USD rather than naming the asset,
 *   - a EUR account rendering as `$12,430.55 EUR`, dollar sign and ISO code disagreeing,
 *   - `Infinity` or `NaN` reaching the screen when profit factor has zero gross loss,
 *   - `-$0.00` on a value that is not actually negative,
 *   - a profit tinted with the brand accent instead of the semantic success colour, so a
 *     future brand re-hue quietly changes what "green" means.
 *
 * Imported by relative path, not `@/` — `tsconfig.tests.json` declares no path aliases on
 * purpose, because Bun resolves aliases from the root config rather than the one tsc was
 * pointed at, so an alias here would typecheck and then fail at runtime.
 */
import { describe, expect, test } from "bun:test";
import {
  compactCurrency,
  count,
  countdown,
  currency,
  dateTime,
  percent,
  ratio,
  rMultiple,
  sinceLabel,
  toneFor,
} from "../../src/lib/format.ts";

describe("currency", () => {
  test("defaults to USD and always shows two decimals", () => {
    expect(currency(1234.5)).toBe("$1,234.50");
    expect(currency(0)).toBe("$0.00");
  });

  test("puts the minus outside the symbol", () => {
    // `-$1,234.50`, not `$-1,234.50`. The symbol stays welded to the number.
    expect(currency(-1234.5)).toBe("-$1,234.50");
  });

  test("sign: true forces a leading + on positives", () => {
    expect(currency(1234.5, { sign: true })).toBe("+$1,234.50");
    expect(currency(-1234.5, { sign: true })).toBe("-$1,234.50");
  });

  test("substitutes the symbol for a real ISO code rather than appending it", () => {
    // The bug this replaced produced `$12,430.55 EUR` — two contradictory currencies in
    // one string.
    const eur = currency(12430.55, { code: "EUR" });
    expect(eur).toContain("12,430.55");
    expect(eur).not.toContain("$");
    expect(eur).not.toContain("EUR");
  });

  test("names the asset when Intl will not accept the code", () => {
    // USDT is four letters, so `Intl.NumberFormat` throws. Falling back to USD would
    // print a dollar sign over a stablecoin balance.
    expect(currency(1234.56, { code: "USDT" })).toBe("1,234.56 USDT");
    expect(currency(-1234.56, { code: "USDT" })).toBe("-1,234.56 USDT");
  });

  test("normalises a lowercase or padded code", () => {
    expect(currency(1234.56, { code: " usdt " })).toBe("1,234.56 USDT");
    expect(currency(1234.5, { code: "usd" })).toBe("$1,234.50");
  });

  test("an empty code is not treated as an asset name", () => {
    expect(currency(1234.5, { code: "" })).toBe("$1,234.50");
    expect(currency(1234.5, { code: "   " })).toBe("$1,234.50");
  });
});

describe("percent", () => {
  test("renders a already-scaled percentage to one decimal", () => {
    expect(percent(3.48291837)).toBe("3.5%");
  });

  test("respects an explicit digit count", () => {
    expect(percent(3.48291837, { digits: 2 })).toBe("3.48%");
    expect(percent(62, { digits: 0 })).toBe("62%");
  });

  test("puts the minus outside, and forces + only when asked", () => {
    expect(percent(-3.5)).toBe("-3.5%");
    expect(percent(3.5, { sign: true })).toBe("+3.5%");
    expect(percent(3.5)).toBe("3.5%");
  });

  test("leaves no space before the unit", () => {
    // A results screen rendered `30 %` from a hand-rolled template. This is why the
    // helper exists.
    expect(percent(30)).not.toContain(" ");
  });
});

describe("ratio", () => {
  test("is dimensionless — no currency symbol, no percent sign", () => {
    // A profit factor is neither money nor a percentage. `currency` would stamp a `$` on
    // it; `percent` would make a Sharpe of 1.85 read as "1.85%".
    const profitFactor = ratio(1.85);
    expect(profitFactor).toBe("1.85");
    expect(profitFactor).not.toContain("$");
    expect(profitFactor).not.toContain("%");
  });

  test("renders unbounded profit factor as a symbol, not Infinity", () => {
    // Zero gross loss makes profit factor genuinely unbounded. `${Infinity}` would print
    // the literal word.
    expect(ratio(Number.POSITIVE_INFINITY)).toBe("∞");
  });

  test("renders NaN and -Infinity as an em dash, never as a number", () => {
    expect(ratio(Number.NaN)).toBe("—");
    expect(ratio(Number.NEGATIVE_INFINITY)).toBe("—");
  });

  test("respects an explicit digit count", () => {
    expect(ratio(1.85714, { digits: 3 })).toBe("1.857");
  });
});

describe("count", () => {
  test("separates thousands and never shows decimals", () => {
    expect(count(1240)).toBe("1,240");
    expect(count(12)).toBe("12");
  });

  test("rounds defensively rather than rendering a false .0", () => {
    // A fractional trade count is a caller bug. Render a whole number, not `1,240.00`.
    expect(count(1240.4)).toBe("1,240");
    expect(count(1240.6)).toBe("1,241");
  });

  test("handles zero without a sign", () => {
    expect(count(0)).toBe("0");
  });
});

describe("rMultiple", () => {
  test("forces a sign on wins and keeps the R unit", () => {
    expect(rMultiple(2.5)).toBe("+2.5R");
    expect(rMultiple(-1)).toBe("-1.0R");
  });

  test("a flat trade carries no plus", () => {
    expect(rMultiple(0)).toBe("0.0R");
  });

  test("digits: 2 separates expectancies one decimal would collapse", () => {
    // The reason the option exists. Expectancy in R is an average, so it lives in the
    // 0.0x–0.5x band; at the one-decimal default these two are the same string, which
    // erases the difference the figure is being read for.
    //
    // 0.16 and 0.24, not 0.15 and 0.24 — the obvious pair does not actually collide.
    // 0.15 is a hair under 0.15 in binary64, so toFixed(1) rounds it *down* to "0.1"
    // while 0.24 goes up to "0.2". Pick the pair by running the numbers, not by eye.
    expect(rMultiple(0.16)).toBe("+0.2R");
    expect(rMultiple(0.24)).toBe("+0.2R");
    expect(rMultiple(0.16, { digits: 2 })).toBe("+0.16R");
    expect(rMultiple(0.24, { digits: 2 })).toBe("+0.24R");
  });

  test("an unbounded multiple keeps the unit; a non-numeric one drops it", () => {
    // The old bare `toFixed` printed "+InfinityR" here. `∞R` is a quantity; `—R` is not,
    // so the negative and NaN cases render as the em dash alone.
    expect(rMultiple(Number.POSITIVE_INFINITY)).toBe("∞R");
    expect(rMultiple(Number.NEGATIVE_INFINITY)).toBe("—");
    expect(rMultiple(Number.NaN)).toBe("—");
  });
});

describe("compactCurrency", () => {
  test("abbreviates large balances", () => {
    expect(compactCurrency(541000)).toBe("$541K");
    expect(compactCurrency(1200000)).toBe("$1.2M");
  });
});

describe("toneFor", () => {
  test("uses the semantic success role, not the brand accent", () => {
    // `text-secondary` resolves to the same green today, but it is the brand role and is
    // free to be re-hued. Profit must not follow a brand refresh.
    expect(toneFor(1)).toBe("text-success");
    expect(toneFor(-1)).toBe("text-destructive");
  });

  test("flat is neutral, not green", () => {
    expect(toneFor(0)).toBe("text-on-surface");
  });

  test("never returns a purple class", () => {
    // Purple is fill, stroke and border only — never text.
    for (const value of [-2, -0.01, 0, 0.01, 2]) {
      expect(toneFor(value)).not.toContain("primary");
    }
  });
});

describe("countdown", () => {
  test("renders m:ss with the seconds padded and the minute not", () => {
    expect(countdown(600_000)).toBe("10:00");
    expect(countdown(547_000)).toBe("9:07");
    expect(countdown(59_000)).toBe("0:59");
    expect(countdown(7_000)).toBe("0:07");
  });

  test("floors, so it is never late", () => {
    // The direction of error is the whole point. This renders time left on a credential that
    // stops working when it runs out: showing 0:09 when 9.6 seconds remain is invisible,
    // showing 0:01 when the code is already gone is a support ticket.
    expect(countdown(9_600)).toBe("0:09");
    expect(countdown(999)).toBe("0:00");
  });

  test("clamps at zero rather than counting into the negatives", () => {
    // A countdown reaches its deadline between ticks, so a negative input is ordinary.
    expect(countdown(0)).toBe("0:00");
    expect(countdown(-1)).toBe("0:00");
    expect(countdown(-90_000)).toBe("0:00");
  });

  test("reads as a duration and not as a clock time", () => {
    // `0:07`, never `00:07`. A padded minute is what a wall clock looks like, and this is
    // seven seconds remaining rather than seven minutes past midnight.
    expect(countdown(7_000)).not.toBe("00:07");
    // Uncapped past the hour rather than wrapping to 1:00, which would read as one minute.
    expect(countdown(61 * 60_000)).toBe("61:00");
  });
});

describe("sinceLabel", () => {
  const NOW = Date.parse("2026-08-26T12:00:00.000Z");
  const ago = (ms: number) => new Date(NOW - ms).toISOString();

  test("under a minute is words, not a number", () => {
    // The question a heartbeat answers is "is this alive", and "0 minutes ago" is a worse
    // answer to it than "moments ago".
    expect(sinceLabel(ago(0), NOW)).toBe("moments ago");
    expect(sinceLabel(ago(59_000), NOW)).toBe("moments ago");
  });

  test("minutes are singular at one and plural after", () => {
    expect(sinceLabel(ago(60_000), NOW)).toBe("1 minute ago");
    expect(sinceLabel(ago(119_000), NOW)).toBe("1 minute ago");
    expect(sinceLabel(ago(120_000), NOW)).toBe("2 minutes ago");
    expect(sinceLabel(ago(59 * 60_000), NOW)).toBe("59 minutes ago");
  });

  test("hours are singular at one and plural after", () => {
    expect(sinceLabel(ago(60 * 60_000), NOW)).toBe("1 hour ago");
    expect(sinceLabel(ago(3 * 60 * 60_000), NOW)).toBe("3 hours ago");
    expect(sinceLabel(ago(23 * 60 * 60_000), NOW)).toBe("23 hours ago");
  });

  test("past a day it hands off to the absolute time", () => {
    // "37 hours ago" is arithmetic nobody asked for; at that range the instant is the more
    // useful fact.
    const twoDays = ago(48 * 60 * 60_000);
    expect(sinceLabel(twoDays, NOW)).toBe(dateTime(twoDays));
    expect(sinceLabel(twoDays, NOW)).not.toContain("ago");
  });

  test("a timestamp slightly in the future reads as recent, not as a prediction", () => {
    // The browser and server clocks disagree by seconds routinely. "in 4 minutes" beside a
    // device that has already reported is nonsense a trader would have to reason about.
    expect(sinceLabel(new Date(NOW + 4 * 60_000).toISOString(), NOW)).toBe("moments ago");
  });

  test("an unparseable timestamp says so instead of rendering NaN", () => {
    expect(sinceLabel("not a timestamp", NOW)).toBe("at an unknown time");
  });
});
