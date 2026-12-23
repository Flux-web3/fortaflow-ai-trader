import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import { useMemo, useState } from "react";
import {
  ArrowLeft,
  KeyRound,
  Loader2,
  RefreshCw,
  ScanSearch,
  ShieldCheck,
  Unplug,
} from "lucide-react";
import { toast } from "sonner";
import { AppShell } from "@/components/layout/AppShell";
import { Callout, EmptyState, Frame, PageHeader, ReportSection } from "@/components/ui/report";
import { StatusPill } from "@/components/ui/status-pill";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { AccountDataPanel } from "@/components/integrations/AccountDataPanel";
import { ConnectionErrorLine } from "@/components/integrations/ConnectionCard";
import {
  connectionPill,
  lastSyncedLabel,
  pulledSummary,
} from "@/components/integrations/connectionCopy";
import { DisconnectDialog } from "@/components/integrations/DisconnectDialog";
import { DisconnectedPanel } from "@/components/integrations/DisconnectedPanel";
import { ConnectorPanel } from "@/components/integrations/ConnectorPanel";
import {
  PermissionAllClear,
  PermissionWarnings,
} from "@/components/integrations/PermissionWarnings";
import { ReconciliationPanel } from "@/components/integrations/ReconciliationPanel";
import { SyncJobList } from "@/components/integrations/SyncJobList";
import {
  hasLiveJob,
  useConnections,
  useDisconnectMutation,
  useProviders,
  useReconcileMutation,
  useSyncJobs,
  useSyncMutation,
  useVerifyMutation,
} from "@/components/integrations/queries";
import { dateTime } from "@/lib/format";
import type { PublicConnection, PublicSyncJob } from "@/lib/types";

/**
 * Steps 9 and 10: sync status, last-synced time, errors, reconciliation, disconnect.
 *
 * WHY THE CONNECTION IS READ OUT OF THE LIST AND NOT FETCHED BY ID
 * The wire contract has no `connection` action — `connections` is the read model, and
 * asking the coordinator for a by-id action to save a few kilobytes would be a
 * unilateral change to a frozen contract for no user-visible gain. Reading the one we
 * want out of the cached list also means this page is populated instantly when the
 * trader arrives from /accounts, which is the common path.
 *
 * WHY VERIFY AND RECONCILE ARE BUTTONS AND NOT AUTOMATIC
 * Both cost provider rate limit, and a reconcile in particular is a comparison pass
 * over a window of history. Firing either on mount would mean a trader who opens this
 * page twice has spent their rate limit twice on questions they did not ask.
 */
export const Route = createFileRoute("/accounts/connections/$connectionId")({
  head: () => ({
    meta: [{ title: "Connection — FortaFlow" }, { name: "robots", content: "noindex, nofollow" }],
  }),
  component: ConnectionDetailPage,
});

function ConnectionDetailPage() {
  const { connectionId } = Route.useParams();
  const connections = useConnections();
  const providers = useProviders();

  const connection = connections.data?.find((c) => c.id === connectionId) ?? null;
  const provider = providers.data?.find((p) => p.id === connection?.providerId) ?? null;
  const jobs = useSyncJobs(connectionId);

  if (connections.isLoading && !connection) {
    return (
      <AppShell title="Connection">
        <div className="flex flex-col gap-5">
          <Skeleton className="h-28" />
          <Skeleton className="h-48" />
        </div>
      </AppShell>
    );
  }

  if (!connection) {
    // A failed read is not a missing connection. Saying "no longer exists" to someone whose
    // list simply did not load would tell them something has been deleted when nothing has.
    const failed = connections.isError;
    return (
      <AppShell title="Connection">
        <div className="flex flex-col gap-8">
          <PageHeader
            back={{ to: "/accounts", label: "All connections" }}
            eyebrow="Connection"
            title={failed ? "Could not load this connection" : "Connection not found"}
          />
          {failed ? (
            <Callout
              tone="danger"
              role="alert"
              title="Your connections could not be read"
              action={
                <Button size="sm" variant="outline" onClick={() => void connections.refetch()}>
                  <RefreshCw className="h-3.5 w-3.5" />
                  Try again
                </Button>
              }
            >
              {connections.error instanceof Error
                ? connections.error.message
                : "Nothing has changed with the connection — only this page failed to read it."}
            </Callout>
          ) : (
            <EmptyState
              title="That connection no longer exists"
              action={
                <Button variant="outline" asChild>
                  <Link to="/accounts">
                    <ArrowLeft className="h-3.5 w-3.5" />
                    Back to connections
                  </Link>
                </Button>
              }
            >
              It may have been disconnected in another tab.
            </EmptyState>
          )}
        </div>
      </AppShell>
    );
  }

  return (
    <ConnectionDetail
      connection={connection}
      permissionChecked={provider?.capabilities.includes("permissionIntrospection") ?? false}
      /*
       * Whether this connection is fed by a pushed connector rather than a pulled key.
       *
       * The descriptor is the primary signal and has to be, because `connector` is attached
       * server-side only where a live device exists — it is absent both on a Binance
       * connection and on a MetaTrader connection nobody has paired yet, which is exactly
       * the visit where pairing is the only thing to do here.
       *
       * A present `connector` is accepted on its own as a fallback, so a failed `providers`
       * read cannot hide machines the trader already has running; `provider` is null in that
       * case, and hiding the only control that retires a device would be the worse of the
       * two failures. The fallback is one-way, though: retiring the last machine on that
       * degraded path removes the field and takes the panel with it until `providers` loads.
       */
      connectorProvider={provider?.authKind === "connector" || connection.connector !== undefined}
      jobs={jobs.data ?? []}
      jobsLoading={jobs.isLoading}
    />
  );
}

function ConnectionDetail({
  connection,
  permissionChecked,
  connectorProvider,
  jobs,
  jobsLoading,
}: {
  connection: PublicConnection;
  /** Whether the provider will tell us what the key is allowed to do. */
  permissionChecked: boolean;
  /** Whether to offer connector pairing. See the call site for why it is two signals. */
  connectorProvider: boolean;
  jobs: PublicSyncJob[];
  jobsLoading: boolean;
}) {
  const syncMutation = useSyncMutation();
  const verifyMutation = useVerifyMutation();
  const reconcileMutation = useReconcileMutation();
  const connections = useConnections();
  const disconnectMutation = useDisconnectMutation();
  const navigate = useNavigate();
  const [confirming, setConfirming] = useState(false);
  const [historyOnly, setHistoryOnly] = useState(false);
  function ask(aboutHistoryOnly: boolean) {
    setHistoryOnly(aboutHistoryOnly);
    setConfirming(true);
  }

  const pill = connectionPill[connection.status];
  const live = hasLiveJob(jobs);
  const pulled = pulledSummary(connection);
  // Final: the database refuses anything new for it, so nothing that would start work is shown.
  // A server without migration 0031 sends no `disconnectedAt` and guarantees none of that, so
  // its connections keep the ordinary page, where a computer can still be retired.
  const disconnected =
    connection.status === "disconnected" && connection.disconnectedAt !== undefined;

  /**
   * The signal that decides which sentence a broken connection gets.
   *
   * Read off the most recent failed job rather than parsed out of the error text.
   * "Your key expired, reconnect" and "the exchange is down, we will retry" are both
   * `status: "failed"`, and guessing between them from a provider's prose would
   * eventually tell someone to revoke a perfectly good key during an outage.
   */
  const retryingNow = useMemo(() => {
    const failed = jobs.filter((job) => job.status === "failed");
    return failed.length > 0 && failed.some((job) => job.willRetry);
  }, [jobs]);

  const accountLabels = useMemo(
    () => Object.fromEntries(connection.accounts.map((a) => [a.id, a.label])),
    [connection.accounts],
  );

  async function syncAll() {
    try {
      await syncMutation.mutateAsync({ connectionId: connection.id, mode: "incremental" });
      toast.success("Sync queued. Progress appears below.");
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Could not start that sync.");
    }
  }

  async function verify() {
    try {
      const result = await verifyMutation.mutateAsync(connection.id);
      if (!result.ok) toast.error("This connection is not working. See the message below.");
      else if (result.warnings.length > 0)
        toast.warning("Working, but the key is broader than needed.");
      else toast.success("Working. Nothing needs your attention.");
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Could not check that connection.");
    }
  }

  async function reconcile() {
    try {
      await reconcileMutation.mutateAsync({ connectionId: connection.id });
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Could not run that check.");
    }
  }

  async function disconnect(purge: boolean) {
    try {
      const { warning, outcome } = await disconnectMutation.mutateAsync({
        connectionId: connection.id,
        purge,
      });
      setConfirming(false);
      const deleted =
        outcome === undefined ? purge : outcome === "deleted" || outcome === "already_removed";
      // Two separate facts: what FortaFlow did, and what is left to do elsewhere.
      if (warning) toast.warning(warning);
      else toast.success(deleted ? "The connection and its history are deleted." : "Disconnected.");
      // Only a deleted connection has nothing left to show. A disconnected one stays here,
      // because this page is where the other end's status appears.
      if (deleted) await navigate({ to: "/accounts", replace: true });
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Could not disconnect that connection.");
    }
  }

  const accountSync = (accountId: string) =>
    syncMutation
      .mutateAsync({ connectionId: connection.id, accountId, mode: "incremental" })
      .then(() => toast.success("Sync queued for this account."))
      .catch((error: unknown) =>
        toast.error(error instanceof Error ? error.message : "Could not start that sync."),
      );

  const facts: { label: string; value: string }[] = [
    { label: "Provider", value: connection.providerName },
    { label: "Connected", value: dateTime(connection.createdAt) },
    { label: "Sync", value: lastSyncedLabel(connection) },
    {
      label: "Credentials",
      value: connection.lastVerifiedAt
        ? `Last checked ${dateTime(connection.lastVerifiedAt)}`
        : "Not re-checked since connecting",
    },
    {
      label: "Accounts",
      value:
        connection.accounts.length === 0
          ? "None yet"
          : `${connection.accounts.length} account${connection.accounts.length === 1 ? "" : "s"}`,
    },
    ...(pulled ? [{ label: "Holding", value: pulled }] : []),
  ];

  return (
    <AppShell title={connection.label}>
      <div className="flex flex-col gap-8">
        <PageHeader
          back={{ to: "/accounts", label: "All connections" }}
          eyebrow="Connection"
          title={connection.label}
          meta={
            <span className="inline-flex flex-wrap items-center gap-x-3 gap-y-1.5">
              <StatusPill status={pill.tone} label={pill.label} />
              <span>
                {connection.providerName} · {lastSyncedLabel(connection)}
              </span>
            </span>
          }
          actions={
            disconnected ? null : (
              <div className="flex flex-wrap gap-2">
                <Button onClick={syncAll} disabled={syncMutation.isPending || live}>
                  {syncMutation.isPending ? (
                    <Loader2 className="h-4 w-4 animate-spin" />
                  ) : (
                    <RefreshCw className="h-4 w-4" />
                  )}
                  {live ? "Sync running" : "Sync now"}
                </Button>
                <Button variant="outline" onClick={verify} disabled={verifyMutation.isPending}>
                  {verifyMutation.isPending ? (
                    <Loader2 className="h-4 w-4 animate-spin" />
                  ) : (
                    <ShieldCheck className="h-4 w-4" />
                  )}
                  Check credentials
                </Button>
              </div>
            )
          }
        />

        {!disconnected && (connection.lastError || verifyMutation.data) ? (
          <div className="flex flex-col gap-3">
            {connection.lastError ? (
              <ConnectionErrorLine error={connection.lastError} retryingNow={retryingNow} />
            ) : null}

            {verifyMutation.data ? (
              verifyMutation.data.warnings.length > 0 ? (
                <PermissionWarnings warnings={verifyMutation.data.warnings} />
              ) : permissionChecked ? (
                <PermissionAllClear />
              ) : (
                <Callout tone="info" title="Your credentials work">
                  This provider will not say what a key is permitted to do, so FortaFlow cannot
                  check the permissions for you and will not pretend it did.
                </Callout>
              )
            ) : null}
          </div>
        ) : null}

        <div className="grid items-start gap-8 xl:grid-cols-[minmax(0,1fr)_340px]">
          <div className="flex min-w-0 flex-col gap-10">
            {/*
              First deliberately. A MetaTrader connection with nothing paired has no accounts
              and no jobs, so every section below this one is empty on the exact visit where
              pairing is the only thing the trader came here to do.
            */}
            {disconnected ? (
              <DisconnectedPanel
                connection={connection}
                checking={connections.isFetching}
                onCheckAgain={() => void connections.refetch()}
                onDeleteHistory={() => ask(true)}
              />
            ) : connectorProvider ? (
              <ConnectorPanel connection={connection} />
            ) : null}

            <ReportSection
              id="sync-activity"
              title="Sync activity"
              description={
                live
                  ? "Running now. This page updates on its own."
                  : "Every sync run on this connection, newest first."
              }
            >
              {jobsLoading && jobs.length === 0 ? (
                <Skeleton className="h-20" />
              ) : (
                <SyncJobList jobs={jobs} accountLabels={accountLabels} />
              )}
            </ReportSection>

            {connection.accounts.length > 0 ? (
              <ReportSection
                id="connection-accounts"
                title="Accounts"
                description="Balances, positions and recent executions, as the last sync stored them."
              >
                <div className="flex flex-col gap-4">
                  {connection.accounts.map((account) => (
                    <Frame
                      key={account.id}
                      title={account.label}
                      meta={[
                        account.segment.replace(/_/g, " "),
                        account.externalId,
                        account.environment === "live" ? null : account.environment,
                      ]
                        .filter(Boolean)
                        .join(" · ")}
                      action={
                        disconnected ? null : (
                          <Button
                            size="sm"
                            variant="ghost"
                            disabled={syncMutation.isPending || live}
                            onClick={() => void accountSync(account.id)}
                          >
                            <RefreshCw className="h-3.5 w-3.5" />
                            Sync
                          </Button>
                        )
                      }
                      bodyClassName="p-4"
                    >
                      <AccountDataPanel account={account} />
                    </Frame>
                  ))}
                </div>
              </ReportSection>
            ) : null}

            {disconnected ? null : (
              <ReportSection
                id="reconciliation"
                title="Does this match the provider?"
                description="Compares what FortaFlow stored against what the provider reports."
                action={
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={reconcile}
                    disabled={reconcileMutation.isPending}
                  >
                    {reconcileMutation.isPending ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    ) : (
                      <ScanSearch className="h-3.5 w-3.5" />
                    )}
                    Run a check
                  </Button>
                }
              >
                {reconcileMutation.data ? (
                  <ReconciliationPanel report={reconcileMutation.data} />
                ) : (
                  <p className="max-w-2xl type-meta text-on-surface-variant">
                    Worth running if your numbers here look different from your provider's. It reads
                    counts from the provider and compares them with what is stored — nothing is
                    changed or deleted by it.
                  </p>
                )}
              </ReportSection>
            )}
          </div>

          <aside
            aria-label="Connection details"
            className="flex min-w-0 flex-col gap-4 xl:sticky xl:top-20"
          >
            <Frame title="Connection" bodyClassName="p-0">
              <dl className="flex flex-col">
                {facts.map((fact) => (
                  <div
                    key={fact.label}
                    className="flex flex-col gap-0.5 border-b border-outline-variant/70 px-4 py-2.5 last:border-0"
                  >
                    <dt className="label-caps text-on-surface-variant">{fact.label}</dt>
                    <dd className="type-value text-on-surface">{fact.value}</dd>
                  </div>
                ))}
              </dl>
            </Frame>

            {disconnected ? null : (
              <Frame title="Manage" bodyClassName="p-2">
                <div className="flex flex-col gap-1">
                  {connectorProvider ? null : (
                    <Button variant="ghost" className="justify-start" asChild>
                      <Link to="/accounts/connect" search={{ provider: connection.providerId }}>
                        <KeyRound className="h-4 w-4" />
                        Reconnect with a new key
                      </Link>
                    </Button>
                  )}
                  <Button
                    variant="ghost"
                    className="justify-start text-destructive hover:text-destructive"
                    onClick={() => ask(false)}
                  >
                    <Unplug className="h-4 w-4" />
                    Disconnect
                  </Button>
                </div>
              </Frame>
            )}

            {disconnected ? null : (
              <Callout tone="info" title="What FortaFlow can and cannot do here">
                This connection is read-only.{" "}
                {connectorProvider
                  ? "The connector on your computer sends your history, balances and open positions. FortaFlow holds no MetaTrader password and has no way to send the connector a trading instruction."
                  : `FortaFlow reads your history, balances and open positions from ${connection.providerName}. It cannot place, change or cancel an order, and it cannot move funds. Your credentials are encrypted on our servers and are never sent back to your browser, which is why nothing on this page shows them.`}
              </Callout>
            )}
          </aside>
        </div>

        <DisconnectDialog
          connection={connection}
          historyOnly={historyOnly}
          open={confirming}
          onOpenChange={setConfirming}
          onConfirm={disconnect}
          busy={disconnectMutation.isPending}
        />
      </div>
    </AppShell>
  );
}
