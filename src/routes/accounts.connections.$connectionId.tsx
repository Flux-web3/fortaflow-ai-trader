import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import { useMemo, useState } from "react";
import {
  ArrowLeft,
  Clock,
  KeyRound,
  Loader2,
  RefreshCw,
  ScanSearch,
  ShieldCheck,
  Unplug,
} from "lucide-react";
import { toast } from "sonner";
import { AppShell } from "@/components/layout/AppShell";
import { Panel, PanelHeader, SectionLabel } from "@/components/ui/panel";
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
    return (
      <AppShell title="Connection">
        <Panel>
          <p className="text-[13px] text-on-surface-variant">
            That connection no longer exists. It may have been disconnected in another tab.
          </p>
          <Button variant="ghost" className="mt-3" asChild>
            <Link to="/accounts">
              <ArrowLeft className="mr-1.5 h-3.5 w-3.5" />
              Back to connections
            </Link>
          </Button>
        </Panel>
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
  const disconnectMutation = useDisconnectMutation();
  const navigate = useNavigate();
  const [confirming, setConfirming] = useState(false);

  const pill = connectionPill[connection.status];
  const live = hasLiveJob(jobs);
  const pulled = pulledSummary(connection);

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
      const { warning } = await disconnectMutation.mutateAsync({
        connectionId: connection.id,
        purge,
      });
      setConfirming(false);
      // Deliberately a warning and not an error: local data is gone either way, and
      // the trader needs to know the half that did not happen at the provider.
      if (warning) toast.warning(warning);
      else toast.success("Disconnected. Everything read through it has been deleted.");
      // This page's subject no longer exists, so staying here would render the
      // "no longer exists" fallback at the trader as if something had gone wrong.
      await navigate({ to: "/accounts", replace: true });
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Could not disconnect that connection.");
    }
  }

  return (
    <AppShell title={connection.label}>
      <div className="flex flex-col gap-5">
        <Button variant="ghost" size="sm" className="self-start" asChild>
          <Link to="/accounts">
            <ArrowLeft className="mr-1.5 h-3.5 w-3.5" />
            All connections
          </Link>
        </Button>

        <Panel>
          <PanelHeader
            title={connection.providerName}
            subtitle={`Connected ${dateTime(connection.createdAt)}`}
            action={<StatusPill status={pill.tone} label={pill.label} />}
          />

          <div className="mt-4 grid gap-2 sm:grid-cols-2">
            <p className="flex items-center gap-1.5 text-[12px] text-on-surface-variant">
              <Clock className="h-3.5 w-3.5 shrink-0" />
              {lastSyncedLabel(connection)}
            </p>
            <p className="flex items-center gap-1.5 text-[12px] text-on-surface-variant">
              <ShieldCheck className="h-3.5 w-3.5 shrink-0" />
              {connection.lastVerifiedAt
                ? `Credentials last checked ${dateTime(connection.lastVerifiedAt)}`
                : "Credentials not re-checked since connecting"}
            </p>
          </div>
          {pulled ? (
            <p className="mt-2 text-[12px] text-on-surface-variant">Holding {pulled}.</p>
          ) : null}

          {connection.lastError ? (
            <ConnectionErrorLine error={connection.lastError} retryingNow={retryingNow} />
          ) : null}

          {verifyMutation.data ? (
            verifyMutation.data.warnings.length > 0 ? (
              <PermissionWarnings warnings={verifyMutation.data.warnings} className="mt-3" />
            ) : permissionChecked ? (
              <PermissionAllClear className="mt-3" />
            ) : (
              <p className="mt-3 flex items-start gap-1.5 text-[11px] leading-relaxed text-on-surface-variant">
                <KeyRound className="mt-0.5 h-3 w-3 shrink-0" />
                Your credentials work. This provider will not say what a key is permitted to do, so
                FortaFlow cannot check the permissions for you and will not pretend it did.
              </p>
            )
          ) : null}

          <div className="mt-4 flex flex-wrap gap-2 border-t border-outline-variant pt-4">
            <Button size="sm" onClick={syncAll} disabled={syncMutation.isPending || live}>
              {syncMutation.isPending ? (
                <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />
              ) : (
                <RefreshCw className="mr-1.5 h-3.5 w-3.5" />
              )}
              {live ? "Sync running" : "Sync now"}
            </Button>
            <Button
              size="sm"
              variant="outline"
              onClick={verify}
              disabled={verifyMutation.isPending}
            >
              {verifyMutation.isPending ? (
                <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />
              ) : (
                <ShieldCheck className="mr-1.5 h-3.5 w-3.5" />
              )}
              Check credentials
            </Button>
            <Button size="sm" variant="outline" asChild>
              <Link to="/accounts/connect" search={{ provider: connection.providerId }}>
                <KeyRound className="mr-1.5 h-3.5 w-3.5" />
                Reconnect with a new key
              </Link>
            </Button>
            <Button
              size="sm"
              variant="ghost"
              className="text-destructive hover:text-destructive"
              onClick={() => setConfirming(true)}
            >
              <Unplug className="mr-1.5 h-3.5 w-3.5" />
              Disconnect
            </Button>
          </div>
        </Panel>

        {/*
          Above sync activity deliberately. A MetaTrader connection with nothing paired has
          no accounts and no jobs, so every panel below this one is empty on the exact visit
          where pairing is the only thing the trader came here to do.
        */}
        {connectorProvider ? <ConnectorPanel connection={connection} /> : null}

        <Panel>
          <PanelHeader
            title="Sync activity"
            subtitle={
              live
                ? "Running now. This page updates on its own."
                : "Every sync run on this connection, newest first."
            }
          />
          <div className="mt-4">
            {jobsLoading && jobs.length === 0 ? (
              <Skeleton className="h-20" />
            ) : (
              <SyncJobList jobs={jobs} accountLabels={accountLabels} />
            )}
          </div>
        </Panel>

        <Panel>
          <PanelHeader
            title="Does this match the provider?"
            subtitle="Compares what FortaFlow stored against what the provider reports."
            action={
              <Button
                size="sm"
                variant="outline"
                onClick={reconcile}
                disabled={reconcileMutation.isPending}
              >
                {reconcileMutation.isPending ? (
                  <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />
                ) : (
                  <ScanSearch className="mr-1.5 h-3.5 w-3.5" />
                )}
                Run a check
              </Button>
            }
          />
          <div className="mt-4">
            {reconcileMutation.data ? (
              <ReconciliationPanel report={reconcileMutation.data} />
            ) : (
              <p className="text-[12px] leading-relaxed text-on-surface-variant">
                Worth running if your numbers here look different from your provider's. It reads
                counts from the provider and compares them with what is stored — nothing is changed
                or deleted by it.
              </p>
            )}
          </div>
        </Panel>

        {connection.accounts.map((account) => (
          <Panel key={account.id}>
            <PanelHeader
              title={account.label}
              subtitle={[
                account.segment.replace(/_/g, " "),
                account.externalId,
                account.environment === "live" ? null : account.environment,
              ]
                .filter(Boolean)
                .join(" · ")}
              action={
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={syncMutation.isPending || live}
                  onClick={() =>
                    syncMutation
                      .mutateAsync({
                        connectionId: connection.id,
                        accountId: account.id,
                        mode: "incremental",
                      })
                      .then(() => toast.success("Sync queued for this account."))
                      .catch((error: unknown) =>
                        toast.error(
                          error instanceof Error ? error.message : "Could not start that sync.",
                        ),
                      )
                  }
                >
                  <RefreshCw className="mr-1.5 h-3.5 w-3.5" />
                  Sync
                </Button>
              }
            />
            <AccountDataPanel account={account} className="mt-4" />
          </Panel>
        ))}

        <Panel>
          <SectionLabel>What FortaFlow can and cannot do here</SectionLabel>
          <p className="mt-1.5 text-[12px] leading-relaxed text-on-surface-variant">
            This connection is read-only. FortaFlow reads your history, balances and open positions
            from {connection.providerName}. It cannot place, change or cancel an order, and it
            cannot move funds — not with this key, and not with any key. Your credentials are
            encrypted on our servers and are never sent back to your browser, which is why nothing
            on this page shows them.
          </p>
        </Panel>

        <DisconnectDialog
          connection={connection}
          open={confirming}
          onOpenChange={setConfirming}
          onConfirm={disconnect}
          busy={disconnectMutation.isPending}
        />
      </div>
    </AppShell>
  );
}
