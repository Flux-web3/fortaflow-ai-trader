import type { ProviderOrderScope } from "@/lib/services/providerService";

/**
 * The provider surface's query keys and poll cadences, in a module that imports nothing
 * at runtime.
 *
 * WHY THEY ARE NOT IN `queries.ts`
 * The same reason `stalenessOf` is not in `providerService.ts` and `pairingRemainingMs`
 * is not in `ConnectorPanel.tsx`. `queries.ts` imports `@/lib/services`, which reaches
 * `@supabase/supabase-js`, and `tsconfig.tests.json` records that Bun cannot resolve the
 * `npm:` specifier behind it — so anything importing that file transitively cannot run
 * under `bun test`. The single `import type` above is erased before Bun sees it, which
 * is what keeps this module reachable from a test.
 *
 * That matters for one specific assertion. `refreshIntegrations`
 * (`../integrations/queries.ts`) invalidates the literal `["providers"]` rather than
 * importing `providerKeys.all`, to keep that module's dependencies pointing one way.
 * A literal and a factory that drift apart fail silently — the invalidation simply
 * stops matching and a disconnected account lingers on the dashboard until the next
 * poll — so `tests/providers/queries.test.ts` holds the two together.
 */

export const providerKeys = {
  all: ["providers"] as const,
  accounts: () => ["providers", "accounts"] as const,
  account: (accountId: string) => ["providers", "account", accountId] as const,
  positions: (accountId?: string) => ["providers", "positions", accountId ?? "all"] as const,
  orders: (accountId?: string, scope: ProviderOrderScope = "all") =>
    ["providers", "orders", accountId ?? "all", scope] as const,
  deals: (accountId?: string, limit?: number) =>
    ["providers", "deals", accountId ?? "all", limit ?? "default"] as const,
  recentExecutions: (limit?: number) =>
    ["providers", "recent-executions", limit ?? "default"] as const,
  summary: (accountId?: string) => ["providers", "summary", accountId ?? "all"] as const,
  syncStatus: (accountId?: string) => ["providers", "sync-status", accountId ?? "all"] as const,
};

/**
 * How often to re-read data that describes *now*: balances, equity, open positions and
 * the freshness clock.
 *
 * Thirty seconds, which is deliberately shorter than both of the two intervals it sits
 * between. The connector pushes every sixty
 * (`DEFAULT_SYNC_SECONDS` in `connector/fortaflow_connector/config.py:53`), and
 * `PROVIDER_STALE_AFTER_MS` calls data stale at three minutes
 * (`@/lib/supabase/providerRows`). Polling at sixty would make the worst case two
 * minutes of screen age — within a rounding error of the staleness threshold — and the
 * failure mode is specific and bad: the page would start reporting a perfectly healthy
 * connector as stale because *we* had not asked recently enough. Halving the interval
 * keeps our own contribution to the age well under the threshold, so a "stale" badge
 * means the connector really did stop.
 *
 * TanStack does not refetch in a background tab unless asked to, and nothing here asks,
 * so this is paid only while a trader is looking at the screen.
 */
export const PROVIDER_POLL_MS = 30_000;

/**
 * How often to re-read history: orders and fills.
 *
 * Sixty seconds, matched to the push loop rather than to half of it, because these rows
 * are append-only and a fill that landed thirty seconds ago is not a number anyone is
 * about to act on. Current exposure earns the faster cadence; a trade blotter does not.
 */
export const PROVIDER_HISTORY_POLL_MS = 60_000;
