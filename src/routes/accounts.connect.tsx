import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import { useMemo, useState } from "react";
import { ArrowLeft, ArrowRight, ExternalLink, Loader2, RefreshCw, ShieldCheck } from "lucide-react";
import { toast } from "sonner";
import { AppShell } from "@/components/layout/AppShell";
import { Callout, PageHeader } from "@/components/ui/report";
import { SectionLabel } from "@/components/ui/panel";
import { FormSection, StepProgress } from "@/components/ui/form-section";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { AccountPicker } from "@/components/integrations/AccountPicker";
import { CredentialForm } from "@/components/integrations/CredentialForm";
import { PermissionNotice } from "@/components/integrations/PermissionNotice";
import { PermissionWarnings } from "@/components/integrations/PermissionWarnings";
import { ProviderCapabilityPanel } from "@/components/integrations/ProviderCapabilityPanel";
import { ProviderPicker } from "@/components/integrations/ProviderPicker";
import { SyncJobList } from "@/components/integrations/SyncJobList";
import { oauthRedirectUri } from "@/components/integrations/oauth";
import {
  hasLiveJob,
  useProviders,
  useSyncJobs,
  useSyncMutation,
} from "@/components/integrations/queries";
import { IntegrationError, historyHorizonLabel, integrationService } from "@/lib/services";
import type { PublicAccount, PublicDescriptor, PublicSyncJob } from "@/lib/types";
import { accountsConnectSearchSchema } from "@/lib/validation/routeSearch";

/**
 * The connection flow, end to end: provider → what it can read → credentials →
 * validate → accounts → what to sync → watch the backfill.
 *
 * WHY A ROUTE AND NOT A MODAL ON /accounts
 * Seven steps, one of which is a multi-minute wait the trader is invited to watch,
 * and one of which navigates away to an OAuth provider and comes back on a fresh page
 * load. A modal that can be dismissed mid-backfill by clicking the backdrop would
 * strand people between "credentials accepted" and "anything synced", which is the
 * one state in this flow that is genuinely confusing. /accounts keeps its own legacy
 * MetaTrader form and links here; nothing there was replaced.
 *
 * WHERE THE CREDENTIAL LIVES
 * Nowhere in this file. `CredentialForm` reads its own uncontrolled inputs inside its
 * submit handler and hands the values straight to `integrationService.connect`. This
 * component never sees them, never holds them, and could not put them in the router's
 * search params if it tried. What it keeps afterwards is the connection id, the
 * accounts the server discovered, and any permission warnings.
 */

// The schema is accountsConnectSearchSchema in src/lib/validation/routeSearch.ts.

export const Route = createFileRoute("/accounts/connect")({
  validateSearch: accountsConnectSearchSchema,
  head: () => ({
    meta: [
      { title: "Connect an exchange or broker — FortaFlow" },
      {
        name: "description",
        content:
          "Connect an exchange or broker with a read-only API key. FortaFlow reads your trading history and balances. It never places orders and never withdraws.",
      },
      { property: "og:title", content: "Connect an exchange or broker — FortaFlow" },
    ],
  }),
  component: ConnectPage,
});

type Stage = "provider" | "credentials" | "accounts" | "syncing";

const STAGES: { id: Stage; label: string }[] = [
  { id: "provider", label: "Provider" },
  { id: "credentials", label: "Credentials" },
  { id: "accounts", label: "Accounts" },
  { id: "syncing", label: "Sync" },
];

function ConnectPage() {
  const navigate = useNavigate();
  const search = Route.useSearch();
  const providers = useProviders();
  const syncMutation = useSyncMutation();

  const [stage, setStage] = useState<Stage>("provider");
  const [providerId, setProviderId] = useState<string | null>(search.provider ?? null);
  const [connecting, setConnecting] = useState(false);
  const [connectionId, setConnectionId] = useState<string | null>(null);
  const [discovered, setDiscovered] = useState<PublicAccount[]>([]);
  const [warnings, setWarnings] = useState<string[]>([]);
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const [failure, setFailure] = useState<string | null>(null);

  /** Whether this flow is the tail of onboarding. Changes only where the exits lead. */
  const fromOnboarding = search.from === "onboarding";

  const provider = useMemo(
    () => providers.data?.find((p) => p.id === providerId) ?? null,
    [providers.data, providerId],
  );

  const jobs = useSyncJobs(connectionId ?? undefined, stage === "syncing");
  const syncing = hasLiveJob(jobs.data);

  const accountLabels = useMemo(
    () => Object.fromEntries(discovered.map((a) => [a.id, a.label])),
    [discovered],
  );

  /**
   * Validate the credential and take the discovered accounts.
   *
   * Returns whether CredentialForm should wipe its fields. A rejected key has to be
   * retyped anyway, so wiping is no loss; a rate limit or an exchange outage is not
   * the trader's fault and re-pasting a 64-character secret to retry it is a punishment
   * for our timing.
   *
   * WHY A CONNECTOR PROVIDER LEAVES THIS FLOW INSTEAD OF REACHING THE ACCOUNTS STEP
   * A `connector` provider discovers nothing here, by design rather than by accident: the
   * MetaTrader adapter's `verify()` makes no outbound call, so `result.accounts` is `[]`
   * and the accounts step would render an empty picker with a disabled "Start the first
   * sync" — a connection that is perfectly fine, presented as a failed one. Its accounts
   * are created later, by the connector's first push. The real next step is the pairing
   * code, which lives on the connection's own page and cannot be minted until this request
   * has returned, because `connector-pair` resolves the connection row first.
   */
  async function handleConnect(values: { credentials: Record<string, string>; label: string }) {
    if (!provider) return true;
    setConnecting(true);
    setFailure(null);
    try {
      const result = await integrationService.connect({
        providerId: provider.id,
        ...(values.label ? { label: values.label } : {}),
        credentials: values.credentials,
      });

      if (provider.authKind === "connector") {
        // The server's warning is the one sentence that explains why no data has arrived
        // yet, and this navigation throws the `warnings` state away, so it is carried by a
        // toast instead. Indexed access is `string | undefined` under the strict flags, and
        // a verify that warned about nothing still deserves a confirmation.
        const warning = result.warnings[0];
        if (warning) toast.warning(warning);
        else toast.success(`${provider.name} is connected.`);
        void navigate({
          to: "/accounts/connections/$connectionId",
          params: { connectionId: result.connectionId },
        });
        return true;
      }

      setConnectionId(result.connectionId);
      setDiscovered(result.accounts);
      setWarnings(result.warnings);
      setSelected(new Set(result.accounts.map((a) => a.id)));
      setStage("accounts");
      if (result.warnings.length === 0) toast.success("Credentials verified.");
      return true;
    } catch (error) {
      // A connector has no credential that could have been wrong, so the generic fallback
      // would misname the failure. Only a non-Error throw reaches either branch.
      const message =
        error instanceof Error
          ? error.message
          : provider.authKind === "connector"
            ? "That connection could not be created."
            : "Those credentials could not be verified.";
      setFailure(message);
      // Retryable means the provider failed us, not that the key is wrong.
      return !(error instanceof IntegrationError && error.retryable);
    } finally {
      setConnecting(false);
    }
  }

  async function startOauth() {
    if (!provider) return;
    setConnecting(true);
    setFailure(null);
    try {
      // The provider id is carried in the redirect URI rather than left to be guessed
      // on the way back. An OAuth provider returns only `code` and `state`, so without
      // this the callback route has no way to know which adapter should redeem the
      // code — and the wire contract's `oauth-callback` requires `providerId`. The
      // redemption side rebuilds this exact string, including the query, because
      // redirect_uri has to match byte for byte at both ends.
      const redirectUri = oauthRedirectUri(provider.id);
      window.location.href = await integrationService.oauthUrl(provider.id, redirectUri);
    } catch (error) {
      setFailure(error instanceof Error ? error.message : "Could not start that sign-in.");
      setConnecting(false);
    }
  }

  /** Step 8. One initial job per chosen account, so one failure cannot lose the rest. */
  async function startInitialSync() {
    if (!connectionId || selected.size === 0) return;
    setStage("syncing");
    try {
      for (const accountId of selected) {
        await syncMutation.mutateAsync({ connectionId, accountId, mode: "initial" });
      }
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Could not start that sync.");
    }
  }

  return (
    <AppShell title="Connect an account">
      <div className="flex flex-col gap-8">
        <PageHeader
          {...(fromOnboarding
            ? {}
            : { back: { to: "/accounts", label: "Back to connected accounts" } })}
          eyebrow="Accounts"
          title="Connect an account"
          meta="Read-only: FortaFlow reads fills, positions and balances, and never trades or withdraws."
        />
        <StageBar stage={stage} />

        {stage === "provider" ? (
          <ProviderStage
            providers={providers.data}
            loading={providers.isLoading}
            error={providers.error}
            onRetry={() => void providers.refetch()}
            providerId={providerId}
            fromOnboarding={fromOnboarding}
            onSelect={(next) => {
              setProviderId(next.id);
              // `from` is carried back into the URL, not dropped. Picking a second
              // provider is a normal thing to do, and losing the flag here would
              // quietly re-point every exit at /accounts mid-flow.
              void navigate({
                to: "/accounts/connect",
                search: {
                  provider: next.id,
                  ...(fromOnboarding ? { from: "onboarding" as const } : {}),
                },
              });
            }}
            onContinue={() => setStage("credentials")}
          />
        ) : null}

        {stage === "credentials" && provider ? (
          <CredentialStage
            provider={provider}
            connecting={connecting}
            failure={failure}
            onBack={() => setStage("provider")}
            onSubmit={handleConnect}
            onOauth={startOauth}
          />
        ) : null}

        {stage === "accounts" ? (
          <AccountStage
            provider={provider}
            accounts={discovered}
            warnings={warnings}
            selected={selected}
            fromOnboarding={fromOnboarding}
            onToggle={(id) =>
              setSelected((prev) => {
                const next = new Set(prev);
                if (next.has(id)) next.delete(id);
                else next.add(id);
                return next;
              })
            }
            onSelectAll={(all) =>
              setSelected(all ? new Set(discovered.map((a) => a.id)) : new Set())
            }
            onStart={startInitialSync}
          />
        ) : null}

        {stage === "syncing" && connectionId ? (
          <SyncStage
            connectionId={connectionId}
            accountLabels={accountLabels}
            jobs={jobs.data ?? []}
            loading={jobs.isLoading}
            syncing={syncing}
            fromOnboarding={fromOnboarding}
          />
        ) : null}
      </div>
    </AppShell>
  );
}

/**
 * The step indicator.
 *
 * Numbered steps rather than a percentage because the steps are not equal in length —
 * the last one is a wait — and a bar that sits at 75% for four minutes reads as stuck.
 */
function StageBar({ stage }: { stage: Stage }) {
  const current = STAGES.findIndex((s) => s.id === stage);
  return (
    <StepProgress
      label="Connection progress"
      className="max-w-3xl"
      steps={STAGES.map((entry, index) => ({
        id: entry.id,
        label: entry.label,
        status: index < current ? "done" : index === current ? "current" : "upcoming",
      }))}
    />
  );
}

function ProviderStage({
  providers,
  loading,
  error,
  onRetry,
  providerId,
  fromOnboarding,
  onSelect,
  onContinue,
}: {
  providers: PublicDescriptor[] | undefined;
  loading: boolean;
  error: unknown;
  onRetry: () => void;
  providerId: string | null;
  fromOnboarding: boolean;
  onSelect: (provider: PublicDescriptor) => void;
  onContinue: () => void;
}) {
  const provider = providers?.find((p) => p.id === providerId) ?? null;

  return (
    <div className="grid items-start gap-8 xl:grid-cols-[minmax(0,1fr)_440px]">
      <FormSection
        id="choose-provider"
        title="Choose where you trade"
        description="Exchanges and brokers FortaFlow can read from."
      >
        {loading ? (
          <div className="grid gap-2.5 sm:grid-cols-2">
            <Skeleton className="h-[86px]" />
            <Skeleton className="h-[86px]" />
          </div>
        ) : error ? (
          <Callout
            tone="danger"
            role="alert"
            title="Could not load the provider list"
            action={
              <Button size="sm" variant="outline" onClick={onRetry}>
                <RefreshCw className="h-3.5 w-3.5" />
                Try again
              </Button>
            }
          >
            {error instanceof Error ? error.message : "Nothing was connected or changed."}
          </Callout>
        ) : (
          <ProviderPicker providers={providers ?? []} selectedId={providerId} onSelect={onSelect} />
        )}
      </FormSection>

      <aside
        aria-label={provider ? `What ${provider.name} will share` : "What a connection shares"}
        className="min-w-0 xl:sticky xl:top-20"
      >
        {provider ? (
          <FormSection
            id="provider-scope"
            title={`What ${provider.name} will share`}
            description="Read this before you create a key — it is the whole scope of the connection."
            bodyClassName="flex flex-col gap-4"
          >
            <PermissionNotice provider={provider} />
            <ProviderCapabilityPanel provider={provider} />
            <div className="flex flex-wrap items-center gap-3 border-t border-outline-variant pt-4">
              <Button onClick={onContinue}>
                Continue
                <ArrowRight className="h-4 w-4" />
              </Button>
              <Button variant="ghost" asChild>
                {fromOnboarding ? (
                  <Link to="/dashboard">Skip for now</Link>
                ) : (
                  <Link to="/accounts">Cancel</Link>
                )}
              </Button>
            </div>
          </FormSection>
        ) : (
          <div className="rounded-lg border border-dashed border-outline-variant p-5">
            <div className="flex items-start gap-3">
              <ShieldCheck className="mt-0.5 h-4 w-4 shrink-0 text-success" aria-hidden="true" />
              <div>
                <h2 className="type-value font-medium text-on-surface">
                  Pick a provider to see its scope
                </h2>
                <p className="mt-1 type-meta text-on-surface-variant">
                  Before you create a key, this shows exactly what FortaFlow will read from it — and
                  confirms it cannot place an order or withdraw.
                </p>
              </div>
            </div>
          </div>
        )}
      </aside>
    </div>
  );
}

/**
 * Steps 4 and 5.
 *
 * The descriptor's `authKind` decides which flow runs: `oauth2` sends the trader to
 * the provider and comes back through /accounts/oauth, `connector` names the machine they
 * have to install something on, and every other kind renders the generated form. Inferring
 * this from an empty `authFields` would be a proxy for the real answer, and it is wrong in
 * both directions — wrong the moment a form-based provider legitimately declares no fields,
 * and already wrong for `connector`, whose empty field list generated a submit button that
 * sent nothing under a heading promising an API key that does not exist.
 *
 * No registered provider declares `oauth2` today, so that branch is unreachable
 * until one does — see `docs/integrations/adding-a-provider.md`.
 */
function CredentialStage({
  provider,
  connecting,
  failure,
  onBack,
  onSubmit,
  onOauth,
}: {
  provider: PublicDescriptor;
  connecting: boolean;
  failure: string | null;
  onBack: () => void;
  onSubmit: (values: { credentials: Record<string, string>; label: string }) => Promise<boolean>;
  onOauth: () => void;
}) {
  const oauth = provider.authKind === "oauth2";
  const connector = provider.authKind === "connector";

  return (
    <div className="grid items-start gap-8 xl:grid-cols-[minmax(0,1fr)_380px]">
      <FormSection
        id="credentials"
        title={
          oauth
            ? `Sign in to ${provider.name}`
            : connector
              ? `Connect ${provider.name}`
              : `Your ${provider.name} API key`
        }
        description={
          oauth
            ? "You approve the access on their site. FortaFlow never sees your password."
            : connector
              ? "There is nothing to paste. A connector running beside your terminal does the reading."
              : "Create a key with read access only, then paste it here."
        }
        aside={
          <Button variant="ghost" size="sm" onClick={onBack} disabled={connecting}>
            <ArrowLeft className="h-3.5 w-3.5" />
            Back
          </Button>
        }
        bodyClassName="flex flex-col gap-4"
      >
        {failure ? (
          // role="alert" because this appears after an async validation the trader is
          // waiting on.
          <Callout tone="danger" role="alert" title="Not connected">
            {failure}
          </Callout>
        ) : null}

        {oauth ? (
          <div>
            <Button onClick={onOauth} disabled={connecting}>
              {connecting ? (
                <Loader2 className="h-4 w-4 animate-spin" />
              ) : (
                <ExternalLink className="h-4 w-4" />
              )}
              Continue to {provider.name}
            </Button>
            <p className="mt-2 type-meta text-on-surface-variant">
              You will come back here automatically once you approve read access.
            </p>
          </div>
        ) : connector ? (
          // `credentials: {}` is deliberate and cannot be reduced to nothing: the edge
          // function's `requireCredentials` refuses a body with no `credentials` key —
          // `typeof undefined !== "object"` — and accepts an empty object, because the
          // required-field loop runs over `authFields` and a connector declares none. The
          // empty label is what lets the server name the connection after the provider
          // instead of storing "".
          <ConnectorInstallNotice
            provider={provider}
            connecting={connecting}
            onCreate={() => void onSubmit({ credentials: {}, label: "" })}
          />
        ) : (
          <CredentialForm provider={provider} submitting={connecting} onSubmit={onSubmit} />
        )}
      </FormSection>

      {/* The scope stays in view beside the form, so the promise is read next to the key. */}
      <aside
        aria-label="What this connection can do"
        className="min-w-0 xl:sticky xl:top-20 xl:mt-12"
      >
        <PermissionNotice provider={provider} />
      </aside>
    </div>
  );
}

/**
 * The `connector` branch of step 4: what to install, where, and what happens after.
 *
 * WHY PROSE AND ONE BUTTON RATHER THAN A FORM
 * MetaTrader issues no read-only API key, so its `authFields` is empty and the generated
 * form this replaces was a submit button that sent nothing, under the heading "Your
 * MetaTrader 5 API key" and the instruction to paste one. The credential is not optional or
 * hidden — it does not exist. The work happens on a computer this page cannot see, so what
 * belongs here is the sequence, then one button that creates the row a pairing code can
 * hang off.
 *
 * WHY NO CODE IS SHOWN HERE
 * There is no code to show yet. `connector-pair` resolves the connection before it mints
 * anything, so nothing can exist until the button below has returned — which is also why
 * this ends in a navigation rather than growing a pairing panel of its own. The panel lives
 * on the connection's page, the one place a code can be reissued later.
 */
function ConnectorInstallNotice({
  provider,
  connecting,
  onCreate,
}: {
  provider: PublicDescriptor;
  connecting: boolean;
  onCreate: () => void;
}) {
  return (
    <div className="flex flex-col gap-4">
      <p className="type-value text-on-surface">
        {provider.name} has no read-only API key to issue, so there is nothing for you to paste.
        FortaFlow reads your account through a connector you install on the Windows computer your
        terminal runs on, and that computer sends the data here.
      </p>

      <div className="rounded-lg border border-outline-variant bg-surface-container-high p-4">
        <SectionLabel>What happens next</SectionLabel>
        <ol className="ml-5 mt-1.5 list-decimal space-y-1.5 type-meta text-on-surface-variant marker:text-on-surface-variant">
          <li>
            The button below creates the connection. It exists immediately, unpaired, and reads
            nothing yet.
          </li>
          <li>Its page then shows you a single-use pairing code.</li>
          <li>
            Install the FortaFlow connector on the computer running your {provider.name} terminal,
            and paste that code into it.
          </li>
          <li>
            The connector reads that terminal and sends your history, orders and positions to
            FortaFlow. Nothing arrives until it is paired.
          </li>
        </ol>
        <p className="mt-3 type-meta text-on-surface-variant">
          The traffic only runs one way. The connector sends to FortaFlow, and FortaFlow has no
          channel back to your machine — so there is nothing down which an order could be sent.
        </p>
      </div>

      <div>
        {/* The label states the state in words as well as the spinner, because a button whose
            only difference between "ready" and "working" is a rotating glyph fails 1.4.1 for
            anyone who cannot see it — and this one creates a row, so a second click matters. */}
        <Button onClick={onCreate} disabled={connecting}>
          {connecting ? (
            <>
              <Loader2 className="mr-2 h-4 w-4 animate-spin" aria-hidden />
              Creating the connection…
            </>
          ) : (
            <>
              Create connection
              <ArrowRight className="ml-2 h-4 w-4" aria-hidden />
            </>
          )}
        </Button>
        <p className="mt-2 type-meta text-on-surface-variant">
          You will land on this connection's page, where the pairing code is waiting.
        </p>
      </div>
    </div>
  );
}

/** Steps 6 and 7: what the credential turned out to cover, and what to sync. */
function AccountStage({
  provider,
  accounts,
  warnings,
  selected,
  fromOnboarding,
  onToggle,
  onSelectAll,
  onStart,
}: {
  provider: PublicDescriptor | null;
  accounts: PublicAccount[];
  warnings: string[];
  selected: ReadonlySet<string>;
  fromOnboarding: boolean;
  onToggle: (accountId: string) => void;
  onSelectAll: (all: boolean) => void;
  onStart: () => void;
}) {
  return (
    <div className="flex max-w-4xl flex-col gap-6">
      <PermissionWarnings warnings={warnings} />

      <FormSection
        id="choose-accounts"
        title="Choose what to sync"
        description={
          provider
            ? `Connected to ${provider.name}. Your credentials were accepted and stored encrypted.`
            : "Your credentials were accepted and stored encrypted."
        }
        bodyClassName="flex flex-col gap-4"
      >
        <AccountPicker
          accounts={accounts}
          selected={selected}
          onToggle={onToggle}
          onSelectAll={onSelectAll}
        />

        {/*
          The horizon is stated, not hinted at. This branch used to test
          `historyHorizonDays === null` for a "reads your full history" case that no
          descriptor produces — the edge type is `number` and every provider declares a
          finite figure — so the test was always false and its message was unreachable.
          What replaced it says the actual number, because "as much history as this
          provider serves" withholds the one fact a trader needs before they read
          anything into their own P&L: Binance serves ninety days of funding, and a
          trader who assumes two years will draw the wrong conclusion from the gap.
        */}
        <Callout tone="info" title="How far back the first sync reads">
          {provider
            ? `${historyHorizonLabel(provider.historyHorizonDays)} — that is as far back as ${provider.name} serves. `
            : "The first sync reads as much history as this provider serves. "}
          It can take several minutes, and you can leave this page while it runs.
        </Callout>

        <div className="flex flex-wrap items-center gap-3 border-t border-outline-variant pt-4">
          <Button onClick={onStart} disabled={selected.size === 0}>
            Start the first sync
            <ArrowRight className="h-4 w-4" />
          </Button>
          <Button variant="ghost" asChild>
            {fromOnboarding ? (
              <Link to="/dashboard">Do this later</Link>
            ) : (
              <Link to="/accounts">Do this later</Link>
            )}
          </Button>
        </div>
      </FormSection>
    </div>
  );
}

/**
 * Step 8: the initial historical sync, in progress.
 *
 * The "you can leave" line is not filler. The single most common wrong belief about a
 * backfill is that closing the tab cancels it, and someone who believes that sits and
 * watches a spinner for six minutes. The work is server-side; the poll in `useSyncJobs`
 * only decides how quickly this page finds out about it.
 */
function SyncStage({
  connectionId,
  accountLabels,
  jobs,
  loading,
  syncing,
  fromOnboarding,
}: {
  connectionId: string;
  accountLabels: Record<string, string>;
  jobs: PublicSyncJob[];
  loading: boolean;
  syncing: boolean;
  fromOnboarding: boolean;
}) {
  const failedForGood = jobs.some((job) => job.status === "failed" && !job.willRetry);
  const allDone = jobs.length > 0 && !syncing;

  return (
    <div className="grid items-start gap-8 xl:grid-cols-[minmax(0,1fr)_340px]">
      <FormSection
        id="first-sync"
        title={
          syncing ? "Reading your history" : allDone ? "First sync finished" : "Starting the sync"
        }
        description={
          syncing
            ? "This runs on our servers. You can close this page and it will carry on."
            : failedForGood
              ? "Part of this needs your attention."
              : "Everything below is now stored and will stay up to date."
        }
        aside={
          syncing ? (
            <span className="inline-flex items-center gap-1.5 type-meta text-on-surface-variant">
              <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
              Syncing
            </span>
          ) : null
        }
        bodyClassName="flex flex-col gap-4"
      >
        {loading && jobs.length === 0 ? (
          <Skeleton className="h-20" />
        ) : (
          <SyncJobList
            jobs={jobs}
            accountLabels={accountLabels}
            emptyMessage="Queuing the first sync…"
          />
        )}

        <div className="flex flex-wrap items-center gap-3 border-t border-outline-variant pt-4">
          {/* Out of onboarding the primary is the dashboard, because the sync runs on our
              servers and the trader's next question is what their account looks like — not
              this connection's detail page. The detail page stays reachable; it is just not
              the thing being pushed at someone who has been signing up for four screens.
              "Back to connections" is dropped in that case: they have never been there. */}
          {fromOnboarding ? (
            <>
              <Button asChild>
                <Link to="/dashboard">
                  Go to dashboard
                  <ArrowRight className="h-4 w-4" />
                </Link>
              </Button>
              <Button variant="outline" asChild>
                <Link to="/accounts/connections/$connectionId" params={{ connectionId }}>
                  Open this connection
                </Link>
              </Button>
            </>
          ) : (
            <>
              <Button asChild>
                <Link to="/accounts/connections/$connectionId" params={{ connectionId }}>
                  Open this connection
                  <ArrowRight className="h-4 w-4" />
                </Link>
              </Button>
              <Button variant="ghost" asChild>
                <Link to="/accounts">Back to connections</Link>
              </Button>
            </>
          )}
        </div>
      </FormSection>

      <aside
        aria-labelledby="sync-next-title"
        className="min-w-0 rounded-lg border border-outline-variant bg-surface-container-lowest p-5 xl:mt-12"
      >
        <h2 id="sync-next-title">
          <SectionLabel>What happens next</SectionLabel>
        </h2>
        <ul className="mt-2 flex flex-col gap-2 type-meta text-on-surface-variant">
          <li>Later syncs read only what is new, so they finish in seconds.</li>
          <li>
            If your key stops working, the connection says so on its page and tells you whether it
            is something you need to fix.
          </li>
          <li>You can disconnect at any time, and it says exactly what that deletes first.</li>
        </ul>
      </aside>
    </div>
  );
}
