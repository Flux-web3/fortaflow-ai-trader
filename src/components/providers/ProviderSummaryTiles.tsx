import { Link } from "@tanstack/react-router";
import { AlertTriangle, RefreshCw } from "lucide-react";
import { Button } from "@/components/ui/button";
import { MetricCard } from "@/components/ui/metric-card";
import { signTone } from "@/components/ui/metric-tone";
import { Panel, SectionLabel } from "@/components/ui/panel";
import { Skeleton } from "@/components/ui/skeleton";
import { currency } from "@/lib/format";
import type { ProviderAccountSummary } from "@/lib/types/providers";
import { useProviderAccountSummary, useProviderSyncStatus } from "./queries";
import { SyncFreshness } from "./SyncFreshness";

/**
 * The dashboard's broker-reported tiles — §6 of the provider read surface.
 *
 * WHAT THESE MEASURE, AND WHY IT IS NOT WHAT THE TILES BELOW THEM MEASURE
 * Everything here comes from rows a connector wrote out of the trader's own MetaTrader
 * terminal: the broker's balance, the broker's open positions, the broker's fills. The
 * dashboard's other tiles come from `analyticsService.dashboard()`, which reads the
 * journal — trades the trader typed in or imported. The two disagree routinely and both
 * are right when they do: a trade taken and not logged shows here and not there, a
 * backtest-era entry shows there and not here, and a starting balance set in settings has
 * nothing to do with what the broker says is in the account. That is why the two blocks
 * carry different headings rather than being merged into one grid of eight; a trader who
 * reads "Account equity $10,000" beside "Current equity $4,212.88" needs to be able to
 * tell which number came from where before they conclude the app is broken.
 *
 * WHY THIS READS ITS OWN DATA RATHER THAN TAKING PROPS
 * The route it sits in is gated on `analyticsService.dashboard()`, an unrelated query
 * against unrelated tables. Threading this data through the route would tie a broker read
 * to a journal read's loading state, so a slow journal query would blank the balances and
 * a failed one would hide them entirely. Same reasoning `AccountSwitcher` records for
 * sitting outside the route's loading branch: a block that owns its own three states has
 * nothing to gain from somebody else's.
 *
 * SCOPE: EVERY CONNECTED ACCOUNT, NOT THE SWITCHER'S SELECTION
 * `useProviderAccountSummary()` is called with no account id, so these are portfolio-wide
 * figures even though an `AccountSwitcher` sits directly above them on /dashboard. That is
 * deliberate — the dashboard's question is "where do I stand", which is asked of the whole
 * book — but it is only honest because the "Connected accounts" tile is present to say how
 * many accounts are being totalled. Do not remove that tile to make room for another one.
 */

/**
 * Why a money figure is missing, in the trader's terms.
 *
 * `getAccountSummary` (`@/lib/services/providerService.ts:389-408`) nulls the money block
 * in two distinct situations and the hint has to name the right one, because the two have
 * different fixes. The first is incommensurability: with more than one account in scope
 * the summary carries a single `balance` and a single `currency`, so a USD account plus a
 * EUR one would produce a number that is not a quantity of anything, and the service
 * withholds it. The second is a provider that simply did not report the field, which
 * `sumReported` turns into null rather than into a zero.
 *
 * The first case is detectable from the summary shape: with two or more accounts and no
 * agreed currency, the service cannot have totalled them. The residual ambiguity — two
 * accounts neither of which named a currency — lands on the same wording, which is
 * imprecise but points at the same missing fact and the same fix.
 */
function moneyHint(summary: ProviderAccountSummary): string {
  return summary.connectedAccounts > 1 && summary.currency === null
    ? "mixed currencies"
    : "not reported";
}

export function ProviderSummaryTiles() {
  const summary = useProviderAccountSummary();
  const sync = useProviderSyncStatus();

  const data = summary.data;

  /*
   * The heading and the freshness line render in every state, including the skeleton one.
   * They are the two pieces of context that make the rest legible — what these numbers are
   * and how old they are — and replacing them with placeholders would blank exactly the
   * labels a reader needs while the figures are still arriving.
   */
  const header = (
    <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
      <SectionLabel>What your broker reports</SectionLabel>
      <span className="flex flex-wrap items-center gap-2">
        {/*
          Freshness sits in the section header rather than in a seventh tile because it
          qualifies every figure below it rather than standing beside them as a peer. A
          balance is worth exactly as much as the age of the push that carried it, so the
          age belongs to the block. It would also have rendered badly as a tile: MetricCard
          puts its value in `type-metric`, which is sized for six digits and not for
          "Last sync 14 minutes ago".
        */}
        <SectionLabel>Last sync</SectionLabel>
        {/*
          A failed freshness read is said out loud rather than left shimmering.

          `SyncFreshness` renders a skeleton whenever `status` is undefined, and undefined is
          also where a query that failed outright comes to rest — so without this branch the
          one element on /dashboard that qualifies every figure beneath it pulses forever
          beside real balances, reading as "still arriving" when nothing further is coming.
          The component's own doc comment delegates exactly this case to its caller;
          `ProviderAccountPanel` already honours that and this block did not.

          `isError` AND no data, matching the summary branch below: TanStack keeps the last
          good payload through a failed refetch, and a slightly stale timestamp is a better
          answer than an error where one exists.

          The wording is fixed rather than the thrown message. This sits inside a wrapping
          flex header measured for "14 minutes ago", and an unbounded technical string would
          break the line it lives on; the message a trader can act on is "this timestamp is
          not trustworthy right now", which is what it says.
        */}
        {sync.isError && sync.data === undefined ? (
          <span className="type-meta text-warning" role="status">
            read failed — age unknown
          </span>
        ) : (
          <SyncFreshness status={sync.data} />
        )}
      </span>
    </div>
  );

  /*
   * A failed read renders as a failure and never as an empty account.
   *
   * The condition is `isError` AND no data, not `isError` alone, because TanStack keeps the
   * last successful payload through a failed refetch. Those cached figures were true when
   * they were fetched and are the best answer available, so they stay on screen and the
   * failure is reported as a line in the header instead (below). Replacing real balances
   * with an error card because one poll timed out would be its own kind of lie.
   */
  if (summary.isError && data === undefined) {
    return (
      <div className="flex flex-col gap-3">
        {header}
        <Panel>
          <div className="flex flex-wrap items-center gap-3" role="alert">
            <AlertTriangle className="h-4 w-4 shrink-0 text-destructive" aria-hidden="true" />
            <div className="min-w-0 flex-1">
              <p className="type-value font-medium text-on-surface">
                Could not read your broker data
              </p>
              <p className="type-meta text-on-surface-variant">
                {summary.error instanceof Error
                  ? summary.error.message
                  : "The read did not come back."}{" "}
                This is a failed read and not an empty account — nothing has been closed and nothing
                has been lost.
              </p>
            </div>
            <Button size="sm" variant="outline" onClick={() => void summary.refetch()}>
              <RefreshCw className="mr-1.5 h-3.5 w-3.5" aria-hidden="true" />
              Try again
            </Button>
          </div>
        </Panel>
      </div>
    );
  }

  if (data === undefined) {
    return (
      <div className="flex flex-col gap-3">
        {header}
        <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
          {Array.from({ length: 6 }).map((_, i) => (
            <Skeleton key={i} className="h-24 rounded-lg" />
          ))}
        </div>
      </div>
    );
  }

  /*
   * The empty state is chosen on `hasAccount` and never on a zero count.
   *
   * A trader with nothing connected and a trader whose account is genuinely flat both
   * produce `connectedAccounts: 0`-shaped arithmetic downstream, and only this flag
   * separates them. Reading the counts instead would tell somebody who is flat between
   * setups that they have no broker connected, and would put "0 open positions" under the
   * heading of an account that does not exist.
   */
  if (!data.hasAccount) {
    return (
      <div className="flex flex-col gap-3">
        {header}
        <Panel>
          <div className="flex flex-col items-start gap-3">
            <p className="type-section-title text-on-surface">No trading account connected</p>
            <p className="type-value text-on-surface-variant">
              Connect MetaTrader 5 to begin importing positions, executions and account data.
            </p>
            <Button asChild size="sm" variant="outline">
              <Link to="/accounts">Connect an account</Link>
            </Button>
          </div>
        </Panel>
      </div>
    );
  }

  /*
   * A currency is half of a monetary figure, so a balance whose denomination was never
   * reported is not renderable as money.
   *
   * `currency()` defaults to USD when given no code, which is correct for the rest of the
   * app and wrong here: it would stamp a dollar sign on a euro account that failed to name
   * itself, producing a plausible number in a currency the trader does not hold. There is
   * no "shape" to preserve by rendering it anyway — unlike the equity curve further down
   * this page, which is captioned rather than suppressed because its line is genuinely the
   * trader's own — a lone scalar under the wrong unit carries nothing a trader can act on.
   * So the amount is withheld and the reason is named.
   */
  const code = data.currency;
  const money = (value: number | null, opts: { sign?: boolean } = {}) =>
    value === null || code === null ? "—" : currency(value, { ...opts, code });

  const missingHint = code === null ? "currency not reported" : moneyHint(data);

  return (
    <div className="flex flex-col gap-3">
      {header}

      {/*
        A refetch failed but earlier figures are still on screen. Said out loud, because
        the freshness line above is derived from `lastSyncedAt` — when the connector last
        wrote — and cannot move when it is our own read that broke. Without this the tiles
        would go quietly out of date behind a label that still looks healthy.
      */}
      {summary.isError ? (
        <p className="type-meta text-warning" role="status">
          The last read failed, so these figures are the previous ones. Retrying automatically.
        </p>
      ) : null}

      <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
        {/*
          The three counts are genuine integers rather than suppressed values, and the
          difference from the money tiles is not an inconsistency. A count is derived from
          rows we hold: `openPositions` is the length of the very list the positions screen
          renders, and `executionsToday` is a count over the caller's local day. With
          `hasAccount` true, zero means zero. A null balance means the broker never told us,
          which is not a number at all.
        */}
        <MetricCard label="Connected accounts" value={data.connectedAccounts} />
        <MetricCard label="Open positions" value={data.openPositions} />
        <MetricCard label="Today's executions" value={data.executionsToday} />
        <MetricCard
          label="Current balance"
          value={money(data.balance)}
          hint={data.balance === null || code === null ? missingHint : undefined}
        />
        <MetricCard
          label="Current equity"
          value={money(data.equity)}
          hint={data.equity === null || code === null ? missingHint : undefined}
        />
        {/*
          Signed and toned, in that order of importance. `sign: true` forces the leading +
          so the direction survives greyscale and a colour-blind reading (SC 1.4.1), and
          `signTone` supplies the colour on top of it — strictly greater and strictly less,
          so a flat 0.00 stays neutral instead of being painted in the colour of a gain.

          The tone is gated on the value being a number at all: `signTone(null)` does not
          typecheck, but the shape of the mistake it prevents is the one this page keeps
          having to guard against — an absent figure inheriting the appearance of a
          measured one.
        */}
        <MetricCard
          label="Unrealised P&L"
          value={money(data.unrealisedPnl, { sign: true })}
          tone={
            data.unrealisedPnl === null || code === null ? "neutral" : signTone(data.unrealisedPnl)
          }
          hint={data.unrealisedPnl === null || code === null ? missingHint : undefined}
        />
      </div>
    </div>
  );
}
