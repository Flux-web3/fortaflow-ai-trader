import { useMutation, useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { PAIRING_POLL_MS } from "@/lib/connector/pairing";
import { integrationService, profileService, type ConnectorPairResult } from "@/lib/services";
import type { PublicAccount, PublicConnection, PublicSyncJob } from "@/lib/types";

/**
 * TanStack Query wiring for the integrations surface.
 *
 * WHY A KEY FACTORY AND NOT INLINE ARRAYS
 * Three routes and eight components read the same three reads. Inline keys drift —
 * one component writes `["integrations","connections"]` and another
 * `["integration","connections"]`, and the bug is silent: the second one simply
 * never sees the first one's invalidation, so a card shows a stale last-synced time
 * forever. One factory makes the prefix invalidation below correct by construction.
 *
 * WHY NO CREDENTIAL APPEARS ANYWHERE IN THIS FILE
 * A query key is persisted in memory for the lifetime of the cache, is printable in
 * devtools, and is exactly the sort of place a secret gets forgotten. So `connect`
 * is a mutation and never a query, its variables are not retained, and nothing here
 * accepts a credential as an argument. The one place a secret exists is inside
 * CredentialForm's submit handler.
 */

export const integrationKeys = {
  all: ["integrations"] as const,
  providers: () => ["integrations", "providers"] as const,
  connections: () => ["integrations", "connections"] as const,
  jobs: (connectionId: string) => ["integrations", "jobs", connectionId] as const,
  reconciliation: (connectionId: string, accountId?: string) =>
    ["integrations", "reconciliation", connectionId, accountId ?? "all"] as const,
  /**
   * Under the `integrations` prefix even though the value lives on `profiles`,
   * because it is only meaningful against the connections list and has to be
   * invalidated by the same events — a disconnect can clear it server-side (0010's
   * `on delete set null`), and a read that missed that would keep showing a
   * switcher pointed at an account that no longer exists.
   */
  activeAccount: () => ["integrations", "active-account"] as const,
};

/** True while the worker still has something to do for this list of jobs. */
export function hasLiveJob(jobs: PublicSyncJob[] | undefined): boolean {
  return (jobs ?? []).some((job) => job.status === "queued" || job.status === "running");
}

/**
 * Everything a connect form needs, cached for the session.
 *
 * Long stale time because a descriptor changes when the deployment is redeployed,
 * not while a trader is filling in a form.
 */
export function useProviders() {
  return useQuery({
    queryKey: integrationKeys.providers(),
    queryFn: () => integrationService.providers(),
    staleTime: 10 * 60 * 1000,
  });
}

/**
 * The read model: connections, their accounts, and the stored balances and equity.
 *
 * Polls only while something is mid-flight. A connection sitting in `syncing` is
 * waiting on a worker outside this browser, and making the trader reload to find out
 * their backfill finished is the whole failure this page exists to avoid; a page of
 * settled connections polling every 15s for no reason is the opposite failure.
 *
 * `pollForDevices` is the pairing panel's override, and it exists because the signal it
 * waits for is invisible to the rule above: while a trader has a live pairing code on
 * screen the connection is already `connected` and nothing is `syncing`, so the normal
 * predicate would return `false` and the newly paired machine would not appear until the
 * trader reloaded. It polls far faster than 15s because a connector redeems its code in a
 * single request the moment Enter is pressed, and this interval is the entire delay
 * between that happening and the panel admitting it.
 *
 * Two observers on one key is the intended shape here rather than a second request: the
 * route reads the list and the panel drives the interval, and both see the same data.
 */
export function useConnections(options: { pollForDevices?: boolean } = {}) {
  return useQuery({
    queryKey: integrationKeys.connections(),
    queryFn: () => integrationService.connections(),
    refetchInterval: (query) => {
      if (options.pollForDevices) return PAIRING_POLL_MS;
      return (query.state.data ?? []).some((c) => c.status === "pending" || c.status === "syncing")
        ? 15_000
        : false;
    },
  });
}

/**
 * Sync jobs for one connection, polled while any of them is live.
 *
 * WHY THIS READ ALSO NUDGES THE WORKER
 * `run-jobs` is the worker tick. It was designed with two callers — a scheduled
 * invocation on a cadence, and this poll while a job is visibly running — because a
 * deployment whose cron ran once a minute would otherwise show a trader a progress bar
 * that advances in one-minute steps while they watch it, which reads as broken.
 *
 * The scheduled caller does not exist, and a plain cron cannot become it: the function
 * runs `identify()` before every action, and a service-role JWT resolves to no end user,
 * so an unattended caller gets 401. This poll is therefore not an optimisation on top of
 * a worker — it *is* the worker's only driver. A trader's sync advances while this page
 * is open and stops when they close the tab.
 *
 * Two consequences worth knowing before you rely on this. The tick's *trigger* is scoped
 * to one signed-in user watching their own job, but its *effect* is not: the worker claims
 * queued jobs across the whole deployment, so this call may run other traders' syncs, and
 * the `remaining` it reports is a global queue depth rather than this user's. Never label
 * it as the trader's own backlog. Failures are still swallowed deliberately — turning a
 * transient worker error into a red banner over a job that is progressing fine would be a
 * lie about the job, and the poll retries in 2.5s anyway — but with no scheduled tick
 * behind it, a *persistently* failing nudge is silent.
 *
 * The 2.5s interval is a compromise. A backfill takes minutes, so nothing is gained
 * by going faster, but a phase change the trader never sees makes a long sync feel
 * stalled — the phase line is the part that proves work is happening when
 * `progress.total` is null and the bar cannot move.
 */
export function useSyncJobs(connectionId: string | undefined, enabled = true) {
  return useQuery({
    queryKey: integrationKeys.jobs(connectionId ?? "none"),
    enabled: Boolean(connectionId) && enabled,
    queryFn: async () => {
      const jobs = await integrationService.syncStatus({ connectionId: connectionId as string });
      if (hasLiveJob(jobs)) {
        void integrationService.runJobs().catch(() => undefined);
      }
      return jobs;
    },
    refetchInterval: (query) => (hasLiveJob(query.state.data) ? 2_500 : false),
  });
}

/**
 * Refresh everything a finished sync could have changed.
 *
 * Deliberately wider than the integrations prefix. A completed backfill changes the
 * dashboard's numbers and the analytics page's inputs, and leaving those stale is how
 * a trader ends up comparing a freshly synced account against yesterday's equity
 * curve and reporting a bug in the maths.
 */
export async function refreshIntegrations(client: QueryClient): Promise<void> {
  await Promise.all([
    client.invalidateQueries({ queryKey: integrationKeys.all }),
    client.invalidateQueries({ queryKey: ["dashboard"] }),
    client.invalidateQueries({ queryKey: ["analytics"] }),
    /*
     * The provider read surface, which reads the same accounts straight from Postgres
     * rather than through this Edge Function (`../providers/queries.ts`). It polls on
     * its own and needs no help with ordinary drift — but connecting or disconnecting
     * changes which accounts exist *now*, from inside this browser, and waiting up to
     * thirty seconds to admit that would leave a just-removed account on the dashboard.
     * Named as a literal rather than imported so this module keeps its current
     * direction of dependency; the string is asserted against `providerKeys.all` in
     * `tests/providers/queries.test.ts`.
     */
    client.invalidateQueries({ queryKey: ["providers"] }),
  ]);
}

/** Enqueue a sync. Returns the job id so the caller can watch that specific job. */
export function useSyncMutation() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (input: Parameters<typeof integrationService.sync>[0]) =>
      integrationService.sync(input),
    onSuccess: (_result, input) => {
      // Only the job list and the connection's status need to move now; the row
      // counts change when the worker finishes, and the poll picks that up.
      void client.invalidateQueries({ queryKey: integrationKeys.jobs(input.connectionId) });
      void client.invalidateQueries({ queryKey: integrationKeys.connections() });
    },
  });
}

/** Re-check a live connection without syncing. Surfaces permission warnings again. */
export function useVerifyMutation() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (connectionId: string) => integrationService.verify(connectionId),
    onSuccess: () => {
      void client.invalidateQueries({ queryKey: integrationKeys.connections() });
    },
  });
}

export function useReconcileMutation() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (input: { connectionId: string; accountId?: string }) =>
      integrationService.reconcile(input.connectionId, input.accountId),
    onSuccess: (report, input) => {
      // Cached under its own key so the panel survives a remount without re-running
      // a reconcile — the pass costs provider rate limit, so it is a thing the trader
      // asks for rather than something a component fires on mount.
      client.setQueryData(
        integrationKeys.reconciliation(input.connectionId, input.accountId),
        report,
      );
    },
  });
}

/* -------------------------------------------------------------------------- */
/* Connector pairing                                                          */
/* -------------------------------------------------------------------------- */

/**
 * A minted code, plus when we received it.
 *
 * `receivedAtMs` is stamped here rather than read inside the panel because it is a
 * property of the response and not of any render: it is the browser-clock reading that
 * `pairingRemainingMs` measures elapsed time against, and a component that sampled it in
 * an effect would be recording when React got round to running, not when the code was
 * issued.
 */
export interface MintedPairing extends ConnectorPairResult {
  /** `Date.now()` at the moment the mint response landed. */
  receivedAtMs: number;
}

/**
 * Mint a one-time pairing code for a MetaTrader connection.
 *
 * WHY A MUTATION AND NOT A QUERY, EMPHATICALLY
 * The response is a live credential for ten minutes. A query would key it, retain it in
 * a cache that survives navigation, print it in devtools, and refetch it on window focus
 * — and each refetch mints a *new* code while expiring the one on screen, so a trader who
 * alt-tabbed to the connector to paste the code would come back to a code that had just
 * been invalidated by their own alt-tab. Same reasoning as `connect` above: a secret is
 * never a query.
 *
 * `gcTime: 0` drops the result from the mutation cache as soon as the panel unmounts, so
 * the code cannot be read back by a later mount of the same component. While the panel is
 * mounted, `mutation.data` is the single owner of the code — the panel keeps no copy of
 * its own, and `mutation.reset()` is what clears it.
 *
 * Nothing is invalidated on success. Minting writes only to `connector_pairings`, which is
 * not in any read model the browser has — the device rows the panel is waiting for appear
 * when the connector redeems the code, which is a separate event this mutation cannot see.
 * The panel polls for that itself.
 */
export function useConnectorPairMutation() {
  return useMutation({
    mutationFn: async (connectionId: string): Promise<MintedPairing> => {
      const result = await integrationService.connectorPair(connectionId);
      return { ...result, receivedAtMs: Date.now() };
    },
    gcTime: 0,
  });
}

/**
 * Retire one paired machine, leaving the connection and its history intact.
 *
 * Invalidates the connections list because the device it revoked is read from there, and
 * the refetch is what makes the row disappear: `readConnectorDevices` filters
 * `revoked_at is null`, so a revoked machine is dropped from the projection rather than
 * listed in a revoked state — which is also why `ConnectorDeviceStatus` has no such member.
 * The reasoning is on that function: a revoked machine is not one that might come back, so
 * leaving it on the page would invite the trader to wait for a reconnection that cannot
 * happen. Without this invalidation the row would simply sit there until the next poll.
 *
 * The action is idempotent server-side and answers `{ revoked: true }` for a device that
 * was already revoked, so a caller must not present a second click as a failure.
 */
export function useConnectorRevokeMutation() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (deviceId: string) => integrationService.connectorRevoke(deviceId),
    onSuccess: () => {
      void client.invalidateQueries({ queryKey: integrationKeys.connections() });
    },
  });
}

export function useDisconnectMutation() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (input: { connectionId: string; purge: boolean }) =>
      integrationService.disconnect(input.connectionId, input.purge),
    onSuccess: () => refreshIntegrations(client),
  });
}

/* -------------------------------------------------------------------------- */
/* The active account                                                          */
/* -------------------------------------------------------------------------- */

/**
 * One account, with the connection it came from.
 *
 * The pair travels together everywhere it is displayed: an account label is
 * "Spot" or "Main", which is not identifying on its own — a trader with Binance
 * and Bybit connected has two of them. The provider name is what disambiguates,
 * and it lives on the connection.
 */
export interface ActiveAccount {
  account: PublicAccount;
  connection: PublicConnection;
}

/**
 * Connections whose accounts are worth offering.
 *
 * `pending` is excluded because its accounts have not been discovered yet, and
 * `disconnected` because the credential is gone. `error` is deliberately kept: a
 * connection that failed its last verify still has real accounts with real last-known
 * balances, and hiding the account the trader is looking at because a refresh failed
 * would be a worse answer than showing it with its connection's status attached.
 */
function isSelectable(connection: PublicConnection): boolean {
  return connection.status !== "pending" && connection.status !== "disconnected";
}

/** Every account the trader could switch to, flattened out of the connections list. */
export function selectableAccounts(connections: PublicConnection[] | undefined): ActiveAccount[] {
  return (connections ?? [])
    .filter(isSelectable)
    .flatMap((connection) => connection.accounts.map((account) => ({ account, connection })));
}

/**
 * Which account the dashboard's numbers are about.
 *
 * Joins the stored id against the live connections list rather than trusting it,
 * because the two can legitimately disagree: 0010's `on delete set null` clears the
 * column when an account is deleted, but a connection that merely stopped reporting a
 * subaccount leaves the id pointing at a row this list no longer contains. Resolving
 * through the list means the switcher can only ever offer something that exists.
 *
 * WHY IT FALLS BACK RATHER THAN SHOWING NOTHING
 * A trader who has connected exactly one account has made their choice by connecting
 * it, and asking them to also pick it from a menu of one is a step that exists only
 * because the column defaults to null. So an unset — or unresolvable — id resolves to
 * the first selectable account. The fallback is not written back to the database: it
 * is a display default, and persisting it would turn "never chose" into "chose this",
 * which then survives connecting a second account the trader might have preferred.
 *
 * `isPending` is true while *either* half is still loading, so a caller cannot render
 * a fallback account as though it were the stored one.
 */
export function useActiveAccount() {
  const connections = useConnections();
  const stored = useQuery({
    queryKey: integrationKeys.activeAccount(),
    queryFn: () => profileService.activeAccountId(),
    // The value changes when this trader picks from the switcher — which invalidates
    // it directly — and otherwise not at all. Refetching it on every remount of the
    // dashboard buys nothing.
    staleTime: 5 * 60 * 1000,
  });

  const options = selectableAccounts(connections.data);
  const storedId = stored.data ?? null;
  const matched = storedId === null ? undefined : options.find((o) => o.account.id === storedId);
  const active = matched ?? options[0] ?? null;

  return {
    /** The resolved account, or null when nothing is connected. */
    active,
    options,
    /**
     * True when `active` came from the fallback rather than from a stored choice —
     * either nothing is stored, or what is stored no longer resolves. Lets a caller
     * avoid describing a default as a selection.
     */
    isFallback: active !== null && matched === undefined,
    isPending: connections.isPending || stored.isPending,
    isError: connections.isError || stored.isError,
    error: connections.error ?? stored.error,
    refetch: () => {
      void connections.refetch();
      void stored.refetch();
    },
  };
}

/**
 * Switch accounts.
 *
 * Optimistic, because this is a UI-latency problem rather than a data-integrity one:
 * the trader clicked a name in a menu they are looking at, and a round trip before the
 * label changes makes the app feel like it did not register the click. The previous id
 * is captured and restored on failure, so a rejected write — the account was
 * disconnected in another tab, the ownership trigger refused it — puts the switcher
 * back where it was instead of leaving the label and the numbers disagreeing.
 *
 * On settle it invalidates rather than trusting the returned value, which is what
 * reconciles the optimistic guess with whatever the database actually holds.
 */
export function useSetActiveAccount() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (accountId: string | null) => profileService.setActiveAccountId(accountId),
    onMutate: async (accountId) => {
      await client.cancelQueries({ queryKey: integrationKeys.activeAccount() });
      const previous = client.getQueryData<string | null>(integrationKeys.activeAccount());
      client.setQueryData(integrationKeys.activeAccount(), accountId);
      return { previous };
    },
    onError: (_error, _accountId, context) => {
      if (context) client.setQueryData(integrationKeys.activeAccount(), context.previous ?? null);
    },
    onSettled: () => {
      void client.invalidateQueries({ queryKey: integrationKeys.activeAccount() });
      // The dashboard is denominated in the active account, so its numbers are stale
      // the moment this changes.
      void client.invalidateQueries({ queryKey: ["dashboard"] });
    },
  });
}
