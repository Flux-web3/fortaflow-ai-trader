/**
 * Loading provider fixtures.
 *
 * WHY FIXTURES ARE TRIMMED REAL PAYLOADS AND NEVER INVENTED ONES
 * An invented fixture tests the mapper against the author's belief about the
 * provider, and the author's belief is exactly what the mapper already encodes.
 * The bugs that reach production are the ones nobody believed: Binance returning
 * quantities as decimal *strings* so `a - b` concatenates, Kraken Futures
 * timestamping in microseconds so a date lands in 1970, cTrader scaling money by
 * a per-account exponent so a £10 profit reads as £1,000, a `commission` field
 * that is absent rather than zero on a rebated fill, an `avgPrice` of `"0.00"` on
 * an unfilled order. Every one of those is obvious in a real payload and invisible
 * in a hand-written one.
 *
 * So: capture the real response, delete the rows you do not need, replace anything
 * identifying, and keep the field names, the types and the string-versus-number
 * choices exactly as the provider sent them. Trimming rows is fine. Trimming
 * fields is how you lose the bug.
 *
 * Fixtures are checked in, so nothing identifying may survive the trim — see the
 * scrubbing checklist in `tests/README.md`. `.scratch/` is where the untrimmed
 * capture stays, because it is gitignored.
 */

import { readFileSync } from "node:fs";

/** Where fixtures live, resolved from this file rather than from the cwd. */
const FIXTURE_ROOT = new URL("../fixtures/", import.meta.url);

/**
 * A fixture by path under `tests/fixtures/`, parsed as JSON.
 *
 * Synchronous on purpose. A fixture read is arrangement, not behaviour, and
 * making it awaitable would put an `await` at the top of every test for no
 * benefit — and, worse, would tempt someone into loading fixtures inside the
 * assertion where a rejected promise reads as a mapping failure.
 */
export function fixture<T = unknown>(path: string): T {
  const url = new URL(path, FIXTURE_ROOT);
  let text: string;
  try {
    // `readFileSync` accepts a file URL, which avoids hand-joining paths and so
    // avoids the backslash-versus-forward-slash problem on Windows.
    text = readFileSync(url, "utf8");
  } catch {
    throw new Error(
      `Fixture not found: tests/fixtures/${path}\n` +
        `Capture the provider's real response, trim it, scrub it and save it there. ` +
        `See tests/README.md.`,
    );
  }

  try {
    return JSON.parse(text) as T;
  } catch (error) {
    throw new Error(
      `Fixture tests/fixtures/${path} is not valid JSON: ` +
        `${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

/**
 * A fixture as raw text, for the cases where the point is that it is *not* valid
 * JSON — a truncated body, an HTML error page from a provider's CDN, an empty
 * response. Those are worth having as fixtures too, and `fixture()` would refuse
 * to load them.
 */
export function fixtureText(path: string): string {
  const url = new URL(path, FIXTURE_ROOT);
  try {
    return readFileSync(url, "utf8");
  } catch {
    throw new Error(`Fixture not found: tests/fixtures/${path}`);
  }
}

/**
 * Read a nested field out of a fixture without a cast at every call site.
 *
 * Returns `undefined` rather than throwing on a missing path, because a fixture
 * legitimately omits fields — that is half of what makes it a useful fixture.
 */
export function fixtureField(source: unknown, path: string): unknown {
  let current: unknown = source;
  for (const segment of path.split(".")) {
    if (current === null || typeof current !== "object") return undefined;
    current = (current as Record<string, unknown>)[segment];
  }
  return current;
}
