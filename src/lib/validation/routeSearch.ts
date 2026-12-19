/**
 * Search-parameter schemas for the routes that validate their query string.
 *
 * These run in the SSR worker as well as the browser — TanStack Start calls a route's
 * `validateSearch` for every request that renders it — so they are the application's
 * externally reachable Zod surface. Kept out of the route modules so tests can exercise
 * exactly what each route validates without importing the route itself.
 *
 * Every field is a scalar. `tests/architecture/zod-bounds.test.ts` fails if a collection
 * schema (array, set, map, open-keyed record, rest tuple, catchall) is added anywhere in
 * first-party code without an explicit size bound from src/lib/validation/limits.ts.
 *
 * WHY NO FIELD HERE CAN FAIL THE ROUTE
 * A failed `validateSearch` is not a 400 in TanStack Router. router-core records it as the
 * match's `searchError` (`matchRoutesInternal` in router.js), the server loader turns that
 * into an ERROR outcome ("match.paramsError ?? match.searchError" in load-server.js), and
 * `applyFailure` maps every ERROR to HTTP 500 and the error component. There is no status
 * hook in between. So a hand-edited URL — `/accounts/connect?from=elsewhere` — was answered
 * with a 500 and a page of Zod issues. Every field here is optional and only a hint, so a
 * value that does not validate is *discarded* instead (`.catch(undefined)`): the route
 * renders exactly as if the parameter were absent. On a page load the server then sees
 * that the validated URL differs from the requested one and answers 307 to the clean URL
 * (`loadServerRoute` in load-server.js), so the bad value does not survive in the address
 * bar either. Nothing invalid is passed through, and nothing is guessed.
 *
 * The discarded key comes out as an explicit `undefined`, not as an absent key, and that
 * matters: the router merges a route's validated search over the raw one, so an absent
 * key would let the raw, unvalidated value through to `Route.useSearch()`.
 *
 * WHY A NUMBER IS ACCEPTED WHERE TEXT IS EXPECTED
 * TanStack's default `parseSearch` turns values into JSON where it can, so `?strategyId=123`
 * or `?code=123456` arrive as the numbers 123 and 123456, not as text. Those were rejected
 * as "expected string, received number" — a 500 for any provider that issues a numeric
 * code. A finite number is turned back into its text; booleans, null, objects and arrays
 * are not text a link could have meant, so they are discarded like any other bad value.
 *
 * The conversion is exact for every numeral written the way JavaScript writes it (`123456`,
 * `42`, `-7`, `0.5`). It cannot be exact for other numerals, which the parser has already
 * collapsed before this runs: `1e5` arrives as 100000, `1.50` as 1.5, and a run of 17 or
 * more digits loses precision. Such a value comes out as different text, which is never
 * more permissive: an OAuth code or state that no longer matches is refused by the
 * provider or the server, and the page shows its failure state.
 */
import { z } from "zod";

/** Text, or a number the search parser made out of text. See the note above. */
const searchText = z.union([z.string(), z.number().transform((n) => String(n))]);

/** An optional text hint. Absent and present-but-invalid both come out as undefined. */
const optionalSearchText = searchText.optional().catch(undefined);

/** /backtests/new and /alerts/new: preselect the strategy being tested or watched. */
export const strategyIdSearchSchema = z.object({ strategyId: optionalSearchText });

/** /strategies/new: open a saved staged strategy in the staged builder (saves a new version). */
export const strategyBuilderSearchSchema = z.object({ edit: optionalSearchText });

/** /accounts/connect. See the route module for why each field exists. */
export const accountsConnectSearchSchema = z.object({
  /** Preselects a provider. Set by "Reconnect" on a broken connection. */
  provider: optionalSearchText,
  /**
   * Set by the last step of onboarding, and read only to decide where the exits go.
   *
   * A trader who arrived here from signup has never seen /accounts, so "Back to
   * connections" would name a page they have no memory of and send them somewhere
   * they did not ask to be. With this set, every way out of the flow lands on the
   * dashboard instead. A literal rather than a free string because there is exactly
   * one caller. An unrecognised value is discarded: it must not behave like the
   * onboarding exit, and it must not take the page down either.
   */
  from: z.literal("onboarding").optional().catch(undefined),
});

/**
 * /accounts/oauth, the OAuth redirect target. Nothing here is trusted: the page is a
 * courier, and redemption is guarded server-side by the state check and the trader's JWT.
 *
 * A malformed `code`, `state` or `provider` is discarded like any other field, which the
 * page reads as missing and refuses before anything is sent to the server. Discarding a
 * malformed `error` opens nothing either: whoever wrote the URL could have left it out.
 */
export const accountsOauthSearchSchema = z.object({
  code: optionalSearchText,
  state: optionalSearchText,
  provider: optionalSearchText,
  error: optionalSearchText,
  error_description: optionalSearchText,
});

/**
 * /backtests/compare: `?ids=<id>,<id>[,<id>]` — the runs to put side by side.
 *
 * One comma-separated text field rather than an array, so the schema keeps holding only
 * scalars (see zod-bounds.test.ts); `parseCompareIds` splits it with a hard bound. The URL
 * is the selection's source of truth, so a comparison can be bookmarked and shared, and
 * the stored-run e2e can open the exact pair it seeded.
 */
export const compareSearchSchema = z.object({ ids: optionalSearchText });

const RUN_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The run ids a compare URL asks for, in the order written: trimmed, lower-cased,
 * UUID-shaped only, de-duplicated, at most `max`. Anything else is dropped, never guessed
 * at. The input is cut to a bounded length before splitting, so a hostile URL costs a
 * fixed amount of work.
 */
export function parseCompareIds(raw: string | undefined, max: number): string[] {
  if (!raw) return [];
  const out: string[] = [];
  for (const part of raw.slice(0, 40 * (max + 2)).split(",")) {
    const id = part.trim().toLowerCase();
    if (RUN_ID.test(id) && !out.includes(id)) out.push(id);
    if (out.length >= max) break;
  }
  return out;
}
