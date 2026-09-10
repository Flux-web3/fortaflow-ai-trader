import { useQuery, type QueryClient } from "@tanstack/react-query";
import { providerService } from "@/lib/services";
import type { ProviderOrderQuery, ProviderOrderScope } from "@/lib/services/providerService";
import { PROVIDER_HISTORY_POLL_MS, PROVIDER_POLL_MS, providerKeys } from "./keys";

/**
 * TanStack Query wiring for the provider read surface.
 *
 * WHY A SECOND KEY FACTORY RATHER THAN MORE MEMBERS ON `integrationKeys`
 * They are two different read paths against two different backends, and merging them
 * would make the prefix invalidation wrong in both directions. Everything under
 * `integrations` is a POST to the `integrations` Edge Function, which assembles a
 * projection under the service-role key. Everything here is a direct PostgREST read
 * from the browser under the trader's own JWT, filtered by RLS. A `refreshIntegrations`
 * that swept both would re-issue eight Edge calls to pick up a row the connector wrote,
 * and a provider poll that swept both would re-run the connections read every thirty
 * seconds for no reason.
 *
 * WHY THESE READS POLL INSTEAD OF WAITING FOR AN INVALIDATION
 * There is nothing to invalidate on. `provider_*` rows are written by a connector
 * process running on the trader's own PC, which pushes on a loop and has no channel
 * back into this browser. No user action in this app causes the data to change, so no
 * mutation here can announce it. Polling is not a fallback for missing invalidation —
 * it is the only correct model for data whose writer is off-machine.
 *
 * The corollary is the one §12 insists on: nothing this file feeds may be labelled
 * real-time. The freshest possible reading on screen is one poll interval behind one
 * push interval behind the broker.
 *
 * WHY NO CREDENTIAL, ID OR USER APPEARS IN A KEY
 * Same rule as `../integrations/queries.ts`: a key lives in memory for the life of the
 * cache and prints in devtools. `accountId` is in the keys because it is a row
 * identifier the trader already sees, and it is a *narrowing* argument rather than an
 * authorising one — `providerService.ts` explains why supplying somebody else's simply
 * intersects with zero visible rows. No `user_id` is accepted anywhere, by this file or
 * by the service beneath it.
 */

export { providerKeys, PROVIDER_POLL_MS, PROVIDER_HISTORY_POLL_MS };

/** Every synced account with its connection status. The account screen's list. */
export function useProviderAccounts() {
  return useQuery({
    queryKey: providerKeys.accounts(),
    queryFn: () => providerService.getProviderAccounts(),
    refetchInterval: PROVIDER_POLL_MS,
  });
}

/**
 * One account.
 *
 * Disabled rather than called with a placeholder when the id is not known yet, so a
 * route reading its own param during the first render does not fire a read for the
 * string `"undefined"` and cache the empty answer under it.
 */
export function useProviderAccount(accountId: string | undefined) {
  return useQuery({
    queryKey: providerKeys.account(accountId ?? "none"),
    enabled: accountId !== undefined,
    queryFn: () => providerService.getProviderAccount(accountId as string),
    refetchInterval: PROVIDER_POLL_MS,
  });
}

/** Open positions, across every account or narrowed to one. Never truncated. */
export function useOpenPositions(accountId?: string) {
  return useQuery({
    queryKey: providerKeys.positions(accountId),
    queryFn: () => providerService.getOpenPositions(accountId),
    refetchInterval: PROVIDER_POLL_MS,
  });
}

/**
 * Orders.
 *
 * `scope` is part of the key because the three scopes return genuinely different sets
 * and sharing one cache entry between them would show a trader whichever one loaded
 * last. See `WORKING_ORDER_STATUSES` in `providerService.ts` for why an order with an
 * `unknown` status appears under `"all"` and under neither of the other two.
 */
export function useProviderOrders(accountId?: string, options?: ProviderOrderQuery) {
  const scope: ProviderOrderScope = options?.scope ?? "all";
  return useQuery({
    queryKey: providerKeys.orders(accountId, scope),
    queryFn: () => providerService.getOrders(accountId, options),
    refetchInterval: PROVIDER_HISTORY_POLL_MS,
  });
}

/** Fills for one account or all of them, newest first. The trade history table. */
export function useDeals(accountId?: string, limit?: number) {
  return useQuery({
    queryKey: providerKeys.deals(accountId, limit),
    queryFn: () => providerService.getDeals(accountId, limit === undefined ? undefined : { limit }),
    refetchInterval: PROVIDER_HISTORY_POLL_MS,
  });
}

/** The newest fills across every account. The dashboard's activity panel. */
export function useRecentExecutions(limit?: number) {
  return useQuery({
    queryKey: providerKeys.recentExecutions(limit),
    queryFn: () => providerService.getRecentExecutions(limit),
    refetchInterval: PROVIDER_HISTORY_POLL_MS,
  });
}

/**
 * The dashboard tiles in one read.
 *
 * Read `hasAccount` before any count. A trader with nothing connected and a trader
 * whose account is genuinely flat both produce zeroes, and only that discriminator
 * separates them (`@/lib/types/providers`, on `ProviderAccountSummary`). A tile
 * rendering `0` for the first case is a fabricated number.
 */
export function useProviderAccountSummary(accountId?: string) {
  return useQuery({
    queryKey: providerKeys.summary(accountId),
    queryFn: () => providerService.getAccountSummary(accountId),
    refetchInterval: PROVIDER_POLL_MS,
  });
}

/**
 * How current the data is.
 *
 * Its `connectionStatus` is frozen at whatever connect or verify last wrote and is
 * never liveness; `staleness` is the honest signal. Both facts are documented on
 * `ProviderSyncStatus` and both must survive to the screen.
 */
export function useProviderSyncStatus(accountId?: string) {
  return useQuery({
    queryKey: providerKeys.syncStatus(accountId),
    queryFn: () => providerService.getProviderSyncStatus(accountId),
    refetchInterval: PROVIDER_POLL_MS,
  });
}

/**
 * Re-read every provider surface at once.
 *
 * For the two events that change these rows from inside this browser and therefore
 * cannot wait for the poll: a connection being removed, and a trader pressing refresh.
 * Ordinary drift is handled by the intervals above and needs no caller.
 */
export async function refreshProviders(client: QueryClient): Promise<void> {
  await client.invalidateQueries({ queryKey: providerKeys.all });
}
