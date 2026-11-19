import type { ReactNode } from "react";
import { RefreshCw, TriangleAlert } from "lucide-react";
import { Panel, PanelHeader, SectionLabel } from "@/components/ui/panel";
import { StatusPill, type StatusTone } from "@/components/ui/status-pill";
import { StatRow } from "@/components/ui/metric-card";
import { signTone } from "@/components/ui/metric-tone";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { ExecutionsTable } from "@/components/providers/ExecutionsTable";
import { PositionsTable } from "@/components/providers/PositionsTable";
import { SyncFreshness } from "@/components/providers/SyncFreshness";
import {
  useDeals,
  useOpenPositions,
  useProviderAccountSummary,
  useProviderAccounts,
  useProviderSyncStatus,
} from "@/components/providers/queries";
import { amount, currency, percent } from "@/lib/format";
import type {
  ProviderAccountWithConnection,
  ProviderConnectionStatus,
  ProviderEnvironment,
} from "@/lib/types/providers";

/**
 * §7's account surface: what one connected trading account actually holds.
 *
 * Connected · Last sync · Balance · Equity · Open positions · Recent executions, read
 * straight out of Postgres under the trader's own JWT through the hooks in `./queries`.
 *
 * WHY THIS SITS BESIDE THE PAIRING FLOW RATHER THAN REPLACING ANYTHING
 * /accounts already owns two things: `IntegrationsSection` (the connections surface and
 * the device-pairing entry point) and the legacy MetaTrader/cTrader form with its own
 * connection cards. Neither is touched here and neither should be. This component adds
 * no control of any kind — there is no form, no field, no connect and no disconnect in
 * this file, and there must never be one. It is a read surface: it answers "what does my
 * account look like right now", which is a question the pairing flow was never trying to
 * answer and which the legacy cards answer only for the legacy tables.
 *
 * WHY IT OVERLAPS `integrations/AccountDataPanel` ON PURPOSE
 * That component reads balances and positions for a connection through the `integrations`
 * Edge Function; this one reads the `provider_*` tables directly. Two paths, two backends,
 * deliberately parallel — the same split `IntegrationsSection` documents. Collapsing them
 * is not a tidy-up, it is a migration, and it is not this phase's job.
 *
 * WHY NOTHING HERE MAY BE CALLED LIVE
 * The connector is a process on the trader's own PC pushing on a ~60-second loop. There is
 * no server-side scheduler and no channel back into this browser, so the freshest figure on
 * screen is one poll behind one push behind the broker. `connectionStatus` is worse than
 * that: it is frozen at whatever connect or verify last wrote, so a connector that died a
 * week ago still reads `connected`. Every caveat that follows exists because of those two
 * facts, and removing one of them would turn a stale number into a claim about live money.
 *
 * WHY NULL IS RENDERED AND NEVER FILLED IN
 * Every money field on `ProviderAccount` is `number | null`, where null means the provider
 * did not report it. `$0.00` is a statement about a trader's money and is exactly as false
 * as an invented figure, so there is no `?? 0` anywhere in this file and there must not be
 * one added. Nulls render as an em dash, with the reason spelled out once beneath the block.
 */

/**
 * How many fills the executions panel asks for.
 *
 * A page-level cap rather than everything the account has ever done: this is the "what has
 * happened lately" panel on a screen whose job is the account's current shape, and the full
 * history belongs to a screen that can paginate it. The number is named so the heading and
 * the query cannot drift apart — the subtitle below tells the trader exactly what the limit
 * is, which is the difference between a truncated list and a list that looks complete.
 */
const RECENT_EXECUTION_LIMIT = 25;

/**
 * Environment to a pill.
 *
 * The single highest-value fact on this screen. Every figure below is either real money or
 * play money, and there is no way to tell them apart from the numbers themselves — a demo
 * account reports a balance in exactly the same shape a funded one does. So the environment
 * gets the header slot rather than a row in a list, and demo and sandbox take the warning
 * tone: not because either is an error, but because they are a caveat on everything else in
 * the panel. The label carries the meaning on its own, so nothing here depends on colour
 * (SC 1.4.1) — the tone only decides how hard it is to skim past.
 */
const environmentPill: Record<ProviderEnvironment, { tone: StatusTone; label: string }> = {
  live: { tone: "active", label: "Live" },
  demo: { tone: "warning", label: "Demo" },
  sandbox: { tone: "warning", label: "Sandbox" },
};

/**
 * Connection status to a pill.
 *
 * Deliberately the same tones and the same words as `statusPill` in `routes/accounts.index`,
 * which maps the legacy `BrokerConnectionStatus` over the identical five states. The two
 * vocabularies are separate types over separate tables, but a trader looking at one page
 * sees one product, and `pending` reading as "Starting up" in one card and "Pending" in the
 * one below it is the product talking to itself. `error` is "Needs attention" for the reason
 * that file records: it is a state the trader can usually fix, not a crash.
 */
const connectionPill: Record<ProviderConnectionStatus, { tone: StatusTone; label: string }> = {
  pending: { tone: "queued", label: "Starting up" },
  connected: { tone: "active", label: "Connected" },
  syncing: { tone: "running", label: "Syncing" },
  error: { tone: "failed", label: "Needs attention" },
  disconnected: { tone: "paused", label: "Disconnected" },
};

/**
 * A broker account number, masked to its last four digits.
 *
 * `ProviderAccount.login` is not a credential — it is the number the trader reads off their
 * own terminal, and it authorises nothing on its own — but it is still the identifier a
 * broker's support desk asks for, and this panel is the single most screenshotted view in
 * the product. Four digits is enough for its only job here, which is telling two connected
 * accounts apart.
 *
 * `types/providers.ts:86` already names a `maskLogin` helper as though it were shared. It is
 * not: nothing in `src/` defines that symbol today, so this is the implementation and the
 * doc comment there is describing an intent rather than an import. If a shared one lands
 * later, this should collapse onto it rather than the two drifting.
 *
 * A login of four characters or fewer is returned whole, because its last four digits *are*
 * the whole login — a row of dots there would hide nothing and identify no account at all.
 */
function maskLogin(login: string | null): string | null {
  const trimmed = login?.trim() ?? "";
  if (trimmed === "") return null;
  if (trimmed.length <= 4) return trimmed;
  return `••••${trimmed.slice(-4)}`;
}

/**
 * The name to put at the top of the card.
 *
 * The catch is that the connector defaults `label` to the login, so an account nobody has
 * renamed carries its own account number as its label — and printing that verbatim would
 * publish in the heading exactly what `maskLogin` strips out of the line underneath. So a
 * label that is merely the login is discarded in favour of the masked form.
 */
function accountTitle(entry: ProviderAccountWithConnection): string {
  const label = entry.account.label.trim();
  const login = entry.account.login?.trim() ?? "";
  if (label !== "" && label !== login) return label;
  return maskLogin(entry.account.login) ?? (entry.connectionLabel.trim() || "Trading account");
}

/**
 * An amount in the account's own denomination, or with no denomination at all.
 *
 * `currency` defaults to USD, so a EUR account whose code is dropped would render €12,430.55
 * as $12,430.55 — the same mistake the legacy cards on this page record having made. That
 * default is correct for the rest of the app, where a missing code means a missing code and
 * the figure really is dollars; it is wrong for broker data, where a missing code means the
 * provider never told us what the account is denominated in. Guessing produces a plausible
 * number in a currency the trader does not hold, which is worse than an honest bare figure.
 *
 * So a null code drops the symbol rather than inheriting one. This panel is a stat list, not
 * a lone tile: the rows share a block, the block names the account, and "Currency —" is
 * stated four rows down, so an unadorned figure here reads as a figure whose unit is
 * unreported. `ProviderSummaryTiles` makes the opposite call for the same reason — a single
 * dashboard tile has no neighbours to supply that context, so it withholds the number.
 */
function money(value: number, code: string | null, sign = false): string {
  return code === null ? amount(value, { sign }) : currency(value, { sign, code });
}

/**
 * A figure the provider did not report.
 *
 * The dash is hidden from the accessibility tree and replaced with words, because a screen
 * reader announcing "dash" for a balance is indistinguishable from a formatting artefact.
 * The written reason lives once under the block rather than on every row: repeated eight
 * times it becomes wallpaper, and wallpaper is not read.
 */
function Unreported() {
  return (
    <>
      <span aria-hidden="true">—</span>
      <span className="sr-only">not reported</span>
    </>
  );
}

/**
 * `signTone`'s answer, narrowed to the three tones `StatRow` accepts.
 *
 * `StatRow` predates `MetricTone` and takes a subset of it, so the shared helper's return
 * type does not fit its prop. Narrowing here rather than writing the comparison inline
 * keeps the "flat is neither a gain nor a loss" rule in the one place that owns it —
 * `metric-card.tsx` already records that three route files each grew a private copy of that
 * comparison and each got it slightly wrong. `accent` is unreachable from `signTone`; it
 * collapses to neutral because that is what `accent` renders as anyway.
 */
function statTone(value: number): "neutral" | "positive" | "negative" {
  const tone = signTone(value);
  return tone === "positive" || tone === "negative" ? tone : "neutral";
}

function errorMessage(error: unknown, fallback: string): string {
  return error instanceof Error ? error.message : fallback;
}

function RetryButton({ onRetry }: { onRetry: () => void }) {
  return (
    <Button size="sm" variant="outline" onClick={onRetry}>
      <RefreshCw className="mr-1.5 h-3.5 w-3.5" aria-hidden="true" />
      Try again
    </Button>
  );
}

/**
 * A read that could not run, said out loud.
 *
 * `providerService.ts:51-56` is explicit that an error is not an empty list: a broker
 * outage rendered as a flat, confident "no open positions" is the one reading a trader must
 * not be given, because it is indistinguishable from a real answer and invites them to act
 * on it. So a failed read gets its own state, with the service's own message rather than a
 * generic apology — "Could not load your trade history: JWT expired" tells someone what to
 * do next, and "Something went wrong" does not.
 */
function ReadError({ message, onRetry }: { message: string; onRetry: () => void }) {
  return (
    <div className="flex flex-wrap items-center gap-3 px-5 pb-5">
      <TriangleAlert className="h-4 w-4 shrink-0 text-warning" aria-hidden="true" />
      <p className="min-w-0 type-meta text-on-surface-variant">{message}</p>
      <RetryButton onRetry={onRetry} />
    </div>
  );
}

/**
 * A read that failed while older rows are still on screen.
 *
 * The other half of the same rule, and the half that is easy to get backwards. Once a poll
 * has succeeded, TanStack keeps the rows it returned; when a later poll fails, throwing them
 * away in favour of an error page destroys information that is true and was true a minute
 * ago. Keeping them and saying the refresh failed is strictly more honest than either
 * alternative — the numbers stay, and the claim that they are current is withdrawn.
 */
function StaleNotice({ message, onRetry }: { message: string; onRetry: () => void }) {
  return (
    <div
      className="mx-5 mb-4 flex flex-wrap items-center gap-3 rounded-lg border border-warning bg-surface-container-high p-3"
      role="status"
    >
      <TriangleAlert className="h-4 w-4 shrink-0 text-warning" aria-hidden="true" />
      <p className="min-w-0 type-meta text-on-surface-variant">
        {message} These figures are from the last successful read and are no longer being refreshed.
      </p>
      <RetryButton onRetry={onRetry} />
    </div>
  );
}

/**
 * Loading, failed and loaded, kept apart in one place.
 *
 * Written once rather than inlined per panel because the branch order is the part that
 * carries the meaning, and two copies of it are two chances to put `isError` after the
 * empty check and turn an outage back into a confident zero. `data === undefined` is the
 * loading test rather than `isLoading`, because that is the condition the render actually
 * depends on: a query can be pending without fetching, and every path below needs rows.
 */
function ReadState<T>({
  data,
  isError,
  error,
  onRetry,
  fallbackMessage,
  children,
}: {
  data: T | undefined;
  isError: boolean;
  error: unknown;
  onRetry: () => void;
  fallbackMessage: string;
  children: (data: T) => ReactNode;
}) {
  if (data === undefined) {
    if (isError)
      return <ReadError message={errorMessage(error, fallbackMessage)} onRetry={onRetry} />;
    return (
      <div className="px-5 pb-5">
        <Skeleton className="h-28 rounded-lg" />
      </div>
    );
  }

  return (
    <>
      {isError ? (
        <StaleNotice message={errorMessage(error, fallbackMessage)} onRetry={onRetry} />
      ) : null}
      {children(data)}
    </>
  );
}

/** The panel's own heading, reused by its loading and failure states so the page keeps its shape. */
const PANEL_TITLE = "Trading account";
const PANEL_SUBTITLE =
  "Balances, open positions and executions imported from your connected account.";

export interface ProviderAccountPanelProps {
  /** Narrow to one account, or omit for every synced account. */
  accountId?: string;
}

export function ProviderAccountPanel({ accountId }: ProviderAccountPanelProps) {
  const summary = useProviderAccountSummary(accountId);
  const accounts = useProviderAccounts();

  if (accounts.data === undefined || summary.data === undefined) {
    if (accounts.isError || summary.isError) {
      const message = accounts.isError
        ? errorMessage(accounts.error, "Could not load your trading accounts.")
        : errorMessage(summary.error, "Could not load your trading accounts.");
      return (
        <Panel>
          <PanelHeader title={PANEL_TITLE} subtitle={PANEL_SUBTITLE} />
          <div className="mt-4 flex flex-wrap items-center gap-3">
            <TriangleAlert className="h-4 w-4 shrink-0 text-warning" aria-hidden="true" />
            <p className="min-w-0 type-meta text-on-surface-variant">{message}</p>
            <RetryButton
              onRetry={() => {
                void accounts.refetch();
                void summary.refetch();
              }}
            />
          </div>
        </Panel>
      );
    }

    return (
      <Panel>
        <PanelHeader title={PANEL_TITLE} subtitle={PANEL_SUBTITLE} />
        <div className="mt-4 flex flex-col gap-3">
          <Skeleton className="h-36 rounded-lg" />
          <Skeleton className="h-24 rounded-lg" />
        </div>
      </Panel>
    );
  }

  /*
   * WHY `hasAccount` AND NOT A LENGTH OR A COUNT
   * "Nothing is connected" and "the connected account is genuinely flat" both bottom out in
   * zeroes, and only this discriminator separates them (`types/providers.ts:266-273`). It is
   * also the service's own answer to the question rather than this component's inference
   * from a list it happens to hold, so if what counts as an account ever changes, it changes
   * in `getAccountSummary` and this stays correct.
   *
   * WHY THE EMPTY CASE RENDERS NOTHING AT ALL
   * /accounts already carries two "you have not connected anything" states: the dashed box
   * inside `IntegrationsSection`, immediately above this panel, and the "No accounts
   * connected yet" Panel further down for the legacy broker cards. A third one saying the
   * same thing in different words would be the page contradicting itself about how many
   * things a trader has failed to connect, and the invitation to connect belongs with the
   * button that does it — which is the one in `IntegrationsSection`. So this component's
   * empty state is deferring to that one, and rendering null is that decision rather than an
   * oversight.
   */
  if (!summary.data.hasAccount) return null;

  const scoped =
    accountId === undefined
      ? accounts.data
      : accounts.data.filter((entry) => entry.account.id === accountId);

  // A named account that is not in the list is not an error and not an empty account: it is
  // an id that matched no row this trader can see. The surrounding route owns whatever it
  // wants to say about that; inventing a card for it here would be worse than silence.
  if (scoped.length === 0) return null;

  return (
    <div className="flex flex-col gap-5">
      {scoped.map((entry) => (
        <AccountSections key={entry.account.id} entry={entry} />
      ))}
    </div>
  );
}

/**
 * One account's three panels.
 *
 * A component per account rather than a loop in the parent because the positions, executions
 * and freshness reads are all per-account hooks, and hooks cannot be called from inside a
 * map. Each account therefore owns its own queries and its own three states, which is also
 * what keeps one broker's failed read from blanking another broker's rows.
 */
function AccountSections({ entry }: { entry: ProviderAccountWithConnection }) {
  const account = entry.account;
  const positions = useOpenPositions(account.id);
  const executions = useDeals(account.id, RECENT_EXECUTION_LIMIT);
  const sync = useProviderSyncStatus(account.id);

  const environment = environmentPill[account.environment];
  const connection = connectionPill[entry.connectionStatus];
  const code = account.currency;

  // Provider name, masked login and broker server, in the one line that identifies which
  // account this card is about. `providerName` is `''` when the provider did not name
  // itself, and `login` and `server` are both nullable, so absent parts drop out rather than
  // leaving " ·  · " behind. The server name is shown in full: MetaQuotes publishes them,
  // and it is the fastest way to tell a demo server from a live one at a glance.
  const identity = [
    account.providerName.trim() || entry.provider,
    maskLogin(account.login),
    account.server,
  ]
    .filter((part): part is string => part !== null && part !== "")
    .join(" · ");

  return (
    <div className="flex flex-col gap-4">
      <Panel>
        <PanelHeader
          title={accountTitle(entry)}
          subtitle={identity}
          action={<StatusPill status={environment.tone} label={environment.label} />}
        />

        <div className="mt-4 grid gap-x-6 md:grid-cols-2">
          <div className="divide-y divide-outline-variant border-t border-outline-variant">
            <StatRow
              label="Balance"
              value={account.balance === null ? <Unreported /> : money(account.balance, code)}
            />
            <StatRow
              label="Equity"
              value={account.equity === null ? <Unreported /> : money(account.equity, code)}
            />
            <StatRow
              label="Unrealised P&L"
              value={
                account.unrealisedPnl === null ? (
                  <Unreported />
                ) : (
                  money(account.unrealisedPnl, code, true)
                )
              }
              // Tone only where the figure itself carries a sign, which `money(…, true)`
              // forces — so the gain or the loss survives greyscale (SC 1.4.1).
              tone={account.unrealisedPnl === null ? "neutral" : statTone(account.unrealisedPnl)}
            />
            <StatRow label="Currency" value={code ?? <Unreported />} />
          </div>

          <div className="divide-y divide-outline-variant border-t border-outline-variant">
            <StatRow
              label="Margin used"
              value={account.marginUsed === null ? <Unreported /> : money(account.marginUsed, code)}
            />
            <StatRow
              label="Free margin"
              value={account.marginFree === null ? <Unreported /> : money(account.marginFree, code)}
            />
            <StatRow
              label="Margin level"
              value={account.marginLevel === null ? <Unreported /> : percent(account.marginLevel)}
            />
            <StatRow
              // `1:500`, not `500`. A bare number here reads as a multiplier on the wrong
              // side of the ratio, and the legacy cards on this page already spell it out.
              label="Leverage"
              value={account.leverage === null ? <Unreported /> : `1:${account.leverage}`}
            />
          </div>
        </div>

        <p className="mt-3 type-meta text-on-surface-variant">
          A dash means your broker did not report that figure. It is never a zero — an unreported
          balance and an empty account are different facts about your money.
        </p>

        <div className="mt-5 grid gap-5 border-t border-outline-variant pt-4 md:grid-cols-2">
          <div>
            <SectionLabel>Connected</SectionLabel>
            <div className="mt-2">
              <StatusPill status={connection.tone} label={connection.label} />
            </div>
            <p className="mt-2 type-meta text-on-surface-variant">
              The status stored when this connection was last set up or verified. Nothing updates it
              while the connector runs, so it is not a sign that data is arriving — a connector that
              stopped days ago still reads as connected. Last sync is the signal to trust.
            </p>
          </div>

          <div>
            <SectionLabel>Last sync</SectionLabel>
            <div className="mt-2">
              {sync.data === undefined && sync.isError ? (
                <p className="type-meta text-on-surface-variant">
                  {errorMessage(sync.error, "Could not read when this account last synced.")}
                </p>
              ) : (
                <SyncFreshness status={sync.data} />
              )}
            </div>
            <p className="mt-2 type-meta text-on-surface-variant">
              When the connector on your own machine last wrote for this account. It pushes about
              once a minute while it is running, so nothing on this screen is live.
            </p>
          </div>
        </div>
      </Panel>

      <Panel padded={false}>
        <div className="p-5">
          <PanelHeader
            title="Open positions"
            subtitle="What this account was holding as at the last sync above."
          />
        </div>
        <ReadState
          data={positions.data}
          isError={positions.isError}
          error={positions.error}
          onRetry={() => void positions.refetch()}
          fallbackMessage="Could not load your open positions."
        >
          {(rows) => (
            <div className="overflow-x-auto">
              {/*
                `currencyCode` is this account's own denomination and may be null, which the
                table renders as an unlabelled number rather than guessing a symbol. Per
                account it is never "mixed" — that case only arises when a caller aggregates
                several accounts, which this one deliberately does not.
              */}
              <PositionsTable
                positions={rows}
                currencyCode={code}
                emptyLabel="No open positions on this account as at the last sync."
              />
            </div>
          )}
        </ReadState>
      </Panel>

      <Panel padded={false}>
        <div className="p-5">
          <PanelHeader
            title="Recent executions"
            subtitle={`The last ${RECENT_EXECUTION_LIMIT} fills imported for this account, newest first.`}
          />
        </div>
        <ReadState
          data={executions.data}
          isError={executions.isError}
          error={executions.error}
          onRetry={() => void executions.refetch()}
          fallbackMessage="Could not load your recent executions."
        >
          {(rows) => (
            <div className="overflow-x-auto">
              {/*
                Full columns rather than `compact`: this is the account's own detail view and
                it has the width for them. Commission and swap are the two figures a trader
                cannot reconstruct from anywhere else on the screen, and both are null on
                rows ingested before migration 0014 — which the table renders as a dash,
                because "not stored" is not "free".
              */}
              <ExecutionsTable
                executions={rows}
                emptyLabel="No executions imported for this account yet."
              />
            </div>
          )}
        </ReadState>
      </Panel>
    </div>
  );
}
