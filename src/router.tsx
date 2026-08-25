import { QueryClient } from "@tanstack/react-query";
import { createRouter } from "@tanstack/react-router";
import { routeTree } from "./routeTree.gen";
import { ErrorComponent, NotFoundComponent } from "./routes/__root";

/**
 * Errors a second attempt cannot fix, so retrying them only delays the message
 * the user needs in order to act.
 *
 * Duck-typed rather than importing `IntegrationError`, which is the one class in
 * the app that already carries this judgement (`retryable`, set from the
 * provider's own status code — see services/integrationService.ts:50). Pulling
 * the whole integration service into the router entry for one boolean is not
 * worth it, and error-capture.ts already reads `status` off unknown errors this
 * same way.
 */
function isPermanentFailure(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const { retryable, status, statusCode } = error as {
    retryable?: unknown;
    status?: unknown;
    statusCode?: unknown;
  };
  if (retryable === false) return true;
  const code = typeof status === "number" ? status : statusCode;
  // 408 and 429 are the only 4xx a retry can turn into a 200.
  return typeof code === "number" && code >= 400 && code < 500 && code !== 408 && code !== 429;
}

export const getRouter = () => {
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: {
        /*
         * 60 seconds, and the number follows from what this app's data actually
         * is rather than from a habit.
         *
         * Almost everything read here is a record this user wrote — strategies,
         * journal entries, alerts — plus backtest results, which are immutable
         * the moment the engine finishes computing them. None of it changes
         * behind the user's back *from this browser*, because every mutation
         * path already invalidates the keys it touched (settings.tsx:61,
         * alerts.$alertId.tsx:53, integrations/queries.ts:122). So staleTime is
         * not what keeps this app correct; it only decides how fast a change
         * made somewhere *else* reaches an already-mounted query: a second tab,
         * another device, or the sync worker importing trades.
         *
         * A broker backfill takes minutes, so a one-minute ceiling on that
         * staleness sits inside the noise of the thing it is tracking, while
         * still being long enough that moving between routes and alt-tabbing
         * back from a chart serve from cache instead of re-running every
         * request. `Infinity` would be wrong for the same reason 0 is: this is
         * not live-tick data, but it is not a build artifact either.
         */
        staleTime: 60_000,
        /*
         * Off by default. The old behaviour re-fired every mounted query each
         * time the window regained focus, which for a trader who lives in
         * alt-tab meant the whole screen reloading on the way back in — and
         * with staleTime at 0, cached backtest results were discarded to do it.
         *
         * Nothing genuinely live depends on this, and that was checked rather
         * than assumed. `refetchInterval` is evaluated independently of
         * staleness, so the polling reads keep their exact cadence:
         * integrations/queries.ts:71 (connections, 15s while a sync is pending),
         * :108 (sync jobs, 2.5s while a job is live) and accounts.index.tsx:80.
         * copilot.tsx:80 already opts out with its own `staleTime: 0`. Anything
         * added later that must revalidate on focus sets
         * `refetchOnWindowFocus: true` on itself — the opt-in is per query, so
         * the exception is visible next to the query that needs it.
         */
        refetchOnWindowFocus: false,
        /*
         * One retry, not three. Three attempts with exponential backoff against
         * a request that will never succeed is three times the wait before the
         * user is told anything at all. One covers the dropped connection and
         * the cold edge function; a 401 or a 422 is not going to change its mind.
         */
        retry: (failureCount, error) => (isPermanentFailure(error) ? false : failureCount < 1),
      },
    },
  });

  const router = createRouter({
    routeTree,
    context: { queryClient },
    scrollRestoration: true,
    /*
     * Hovering or focusing a nav link warms that route's chunk, so the click
     * lands on a screen that is already parsed instead of a suspense fallback.
     */
    defaultPreload: "intent",
    /*
     * Stays 0 deliberately, and it is not in tension with the line above.
     * This governs the *router's* own loader cache, and in this app React Query
     * owns caching outright — the routes read through useQuery, not loaders. A
     * non-zero value here would put a second, invisible freshness window in
     * front of the query client's, so the honest setting is to keep the router
     * out of it and let staleTime above be the only answer to "is this stale".
     */
    defaultPreloadStaleTime: 0,
    /*
     * The root route already sets `errorComponent` and `notFoundComponent`, and
     * these are not duplicates of those — they cover a different case.
     *
     * A route's own boundary catches only what reaches *it*. A throw inside
     * `/backtests/$backtestId` is caught by the nearest boundary at or above that
     * route, and since none of the file routes declare one, without these defaults
     * it lands on TanStack's built-ins: unstyled markup that prints the error
     * message and component stack black-on-white. In a dark research terminal that
     * reads as the browser having crashed, and it leaks a stack trace to the user.
     *
     * Setting them here makes the redesigned surfaces the fallback for every route
     * in the tree at once, rather than each new route file having to remember.
     */
    defaultErrorComponent: ErrorComponent,
    defaultNotFoundComponent: NotFoundComponent,
  });

  return router;
};
