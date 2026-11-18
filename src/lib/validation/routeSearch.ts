/**
 * Search-parameter schemas for the routes that validate their query string.
 *
 * These run in the SSR worker as well as the browser — TanStack Start calls a route's
 * `validateSearch` for every request that renders it — so they are the application's
 * externally reachable Zod surface. Moved out of the route modules unchanged, so tests
 * can exercise exactly what each route validates without importing the route itself.
 *
 * Every field is a scalar. `tests/architecture/zod-bounds.test.ts` fails if a collection
 * schema (array, set, map, open-keyed record, rest tuple, catchall) is added anywhere in
 * first-party code without an explicit size bound from src/lib/validation/limits.ts.
 */
import { z } from "zod";

/** /backtests/new and /alerts/new: preselect the strategy being tested or watched. */
export const strategyIdSearchSchema = z.object({ strategyId: z.string().optional() });

/** /accounts/connect. See the route module for why each field exists. */
export const accountsConnectSearchSchema = z.object({
  /** Preselects a provider. Set by "Reconnect" on a broken connection. */
  provider: z.string().optional(),
  /**
   * Set by the last step of onboarding, and read only to decide where the exits go.
   *
   * A trader who arrived here from signup has never seen /accounts, so "Back to
   * connections" would name a page they have no memory of and send them somewhere
   * they did not ask to be. With this set, every way out of the flow lands on the
   * dashboard instead. A literal rather than a free string because there is exactly
   * one caller and an unrecognised value should fail validation, not silently behave
   * like the default.
   */
  from: z.literal("onboarding").optional(),
});

/**
 * /accounts/oauth, the OAuth redirect target. Nothing here is trusted: the page is a
 * courier, and redemption is guarded server-side by the state check and the trader's JWT.
 */
export const accountsOauthSearchSchema = z.object({
  code: z.string().optional(),
  state: z.string().optional(),
  provider: z.string().optional(),
  error: z.string().optional(),
  error_description: z.string().optional(),
});
