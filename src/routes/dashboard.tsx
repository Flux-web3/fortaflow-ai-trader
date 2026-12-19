import { createFileRoute, Link } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import { AlertTriangle, ArrowUpRight, Plus, RefreshCw } from "lucide-react";
import { AppShell } from "@/components/layout/AppShell";
import { Panel, PanelHeader, SectionLabel } from "@/components/ui/panel";
import { MetricCard, StatRow } from "@/components/ui/metric-card";
import { profitFactorTone, signTone } from "@/components/ui/metric-tone";
import { StatusPill } from "@/components/ui/status-pill";
import { EquityCurveChart } from "@/components/charts";
import { Button } from "@/components/ui/button";
import { AccountSwitcher } from "@/components/integrations/AccountSwitcher";
import { ProviderSummaryTiles } from "@/components/providers/ProviderSummaryTiles";
import { ExecutionsTable } from "@/components/providers/ExecutionsTable";
import { useRecentExecutions } from "@/components/providers/queries";
import { analyticsService, alertService, journalService } from "@/lib/services";
import { currency, percent, dateTime, rMultiple, ratio, toneFor } from "@/lib/format";
import { Skeleton } from "@/components/ui/skeleton";
import { cn } from "@/lib/utils";

export const Route = createFileRoute("/dashboard")({
  head: () => ({
    meta: [
      { title: "Command Center — FortaFlow" },
      {
        name: "description",
        content:
          "Live account equity, win rate, profit factor, active alerts and what your own record shows across your trading strategies.",
      },
      { property: "og:title", content: "Command Center — FortaFlow" },
      {
        property: "og:description",
        content: "Your trading performance and what your record shows, at a glance.",
      },
    ],
  }),
  component: Dashboard,
});

function Dashboard() {
  const { data, isLoading } = useQuery({
    queryKey: ["dashboard"],
    queryFn: () => analyticsService.dashboard(),
  });
  const { data: alerts } = useQuery({
    queryKey: ["alerts", "active"],
    queryFn: () => alertService.list("active"),
  });
  const { data: journal } = useQuery({
    queryKey: ["journal"],
    queryFn: () => journalService.list(),
  });
  /*
   * The broker's own fills, which is a different set from `journal` above and not a subset
   * of it. `journal` is what the trader wrote down; this is what MetaTrader actually
   * executed. Eight rows because the panel is a glance and not the history — /accounts owns
   * the full, filterable table — and because eight is what fits beside the panels it shares
   * a row of the page with without introducing a scroll region.
   */
  const recent = useRecentExecutions(8);

  /*
   * Two absences, and they are not the same absence.
   *
   * `startingEquitySet === false` means profiles.starting_equity is still the column
   * default from migrations/0004:35 — 10000, a number nobody chose. `accountEquity` is
   * literally `10000 + sum(pnl)`, so on an untouched account it reads "$10,000" and
   * claims a balance the trader never has. Anything measured against that denominator
   * is unrenderable, not merely imprecise.
   *
   * `totalTrades === 0` is a different void: the record itself is empty, so averages,
   * streaks and win rate have nothing to average. Those figures are voided even when
   * the balance is real.
   *
   * A brand-new account that clicked "Skip for now" on onboarding has both at once, but
   * the conditions are independent — a trader can set a balance and log nothing, or
   * import a CSV without ever setting a balance. Each figure is therefore gated on the
   * condition that actually invalidates it. The single shared narrative for the empty
   * account lives in the one panel that already writes it (insightFrom() returns "Log
   * your first trade"), so the tiles stay quiet rather than repeating it four times.
   *
   * Suppression is an em dash plus a hint saying where to fix it, never a zero. $0.00 is
   * a claim about the trader's money and is exactly as false as $10,000.
   */
  const hasBalance = data?.startingEquitySet ?? false;
  const hasTrades = (data?.performanceStats.totalTrades ?? 0) > 0;

  return (
    <AppShell
      title="Command Center"
      action={
        <Button asChild size="sm" className="hidden md:inline-flex">
          <Link to="/strategies/new">
            <Plus className="h-4 w-4" /> New strategy
          </Link>
        </Button>
      }
    >
      {/*
        Outside the loading branch below, on purpose. The switcher answers "whose
        numbers am I looking at", which is a question the trader has *while* the
        figures are still arriving — replacing it with a skeleton would blank the one
        piece of context that makes the skeleton legible. It also owns its own three
        states, so it has nothing to gain from this route's.
      */}
      <div className="mb-6 max-w-2xl">
        <AccountSwitcher />
      </div>

      {/*
        THE BROKER BLOCK, AND WHY IT SITS HERE

        Above the journal figures, and outside their loading branch, for two reasons.

        Position: the broker's own state comes before the trader's record of it — balance,
        equity, open positions, and how long ago any of it was true. The journal analytics
        below are a retrospective on what the trader recorded, which is a second and slower
        question. Reading the broker's state first and the trader's own record second is
        also the order in which the two are reconciled when they disagree.

        NOT scoped to the switcher above it. `ProviderSummaryTiles` reads with no account id,
        so every figure in it is portfolio-wide across all connected accounts and changing
        the switcher's selection moves none of them. That component's SCOPE note is the
        authority on why, and it earns the wider scope by carrying a "Connected accounts"
        tile that states how many are being totalled — read it before "fixing" this block to
        follow the selection.

        Outside the branch: everything below is gated on `analyticsService.dashboard()`, a
        query against unrelated tables. Nesting the broker block inside that gate would
        blank real balances while a journal aggregate was still computing, and hide them
        entirely if it failed. Same reasoning the AccountSwitcher records above — a block
        with its own three states has nothing to gain from another query's.
      */}
      <div className="mb-6 flex flex-col gap-6">
        <ProviderSummaryTiles />

        <Panel>
          <PanelHeader
            title="Recent broker trades"
            /*
              The subtitle is load-bearing rather than decorative, twice over. There is a
              second "Recent trades" panel further down this page fed by the journal, and the
              two will disagree — a trade taken and never logged appears here only, an
              imported backtest entry appears there only. Naming the source on both is the
              §11 requirement that every metric say where it came from.

              It also has to name the SCOPE, because `useRecentExecutions(8)` passes no
              account id and `ExecutionsTable` carries no account column. A trader running a
              live and a demo account would otherwise see eight rows interleaved from both
              under a switcher reading "Live" and attribute a demo fill to the live account.
              The tiles above earn their portfolio-wide scope with a visible account count;
              this panel has no room for one, so it says so in words.
            */
            subtitle="Fills your broker reported across every connected account, newest first"
            action={
              <Link to="/accounts" className="text-[13px] text-primary hover:underline">
                View accounts
              </Link>
            }
          />
          <div className="pt-2">
            {/*
              A failed read is not a quiet week. The guard is `isError` AND no data, so a
              failed refetch leaves the last real fills on screen rather than replacing them
              with an error; only a read that never succeeded gets the alert.
            */}
            {recent.isError && recent.data === undefined ? (
              <div className="flex flex-wrap items-center gap-3 py-2" role="alert">
                <AlertTriangle className="h-4 w-4 shrink-0 text-destructive" aria-hidden="true" />
                <p className="min-w-0 flex-1 type-meta text-on-surface-variant">
                  {recent.error instanceof Error
                    ? recent.error.message
                    : "The read did not come back."}{" "}
                  This is a failed read and not an empty history.
                </p>
                <Button size="sm" variant="outline" onClick={() => void recent.refetch()}>
                  <RefreshCw className="mr-1.5 h-3.5 w-3.5" aria-hidden="true" />
                  Try again
                </Button>
              </div>
            ) : recent.data === undefined ? (
              <div className="flex flex-col gap-2">
                {Array.from({ length: 4 }).map((_, i) => (
                  <Skeleton key={i} className="h-9 rounded-md" />
                ))}
              </div>
            ) : (
              <ExecutionsTable
                executions={recent.data}
                emptyLabel="No fills imported yet. Executions appear here once your connector has pushed them."
                compact
              />
            )}
          </div>
        </Panel>
      </div>

      {isLoading || !data ? (
        <div className="grid gap-4 md:grid-cols-4">
          {Array.from({ length: 4 }).map((_, i) => (
            <Skeleton key={i} className="h-24 rounded-lg" />
          ))}
        </div>
      ) : (
        <div className="flex flex-col gap-6">
          {/*
            The heading exists because the block above it now measures the same *kinds* of
            thing from a different source. Everything from here down is derived from the
            journal — entries the trader wrote or imported — and from the starting balance
            they set in settings. None of it is what the broker says. Without the label the
            two equity figures read as a contradiction rather than as two answers to two
            questions, and §11 asks that the source of every metric be stated.

            Negative margin because the parent is a `gap-6` column and a label wants to sit
            against the thing it labels, not 24px away from it.
          */}
          <SectionLabel className="-mb-3">From your own journal</SectionLabel>
          <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
            {/* Tile kept in place under every condition so the grid never reflows between
                a set and an unset account — only the value and hint change. */}
            <MetricCard
              label="Account equity"
              value={hasBalance ? currency(data.accountEquity) : "—"}
              hint={
                hasBalance ? undefined : (
                  <Link
                    to="/settings"
                    className="underline underline-offset-2 hover:text-on-surface"
                  >
                    Set balance
                  </Link>
                )
              }
            />
            <MetricCard
              label="Net P&L (30d)"
              value={hasTrades ? currency(data.netPnl, { sign: true }) : "—"}
              /* signTone, not an inline `>= 0`. A flat 0.00 is neither a gain nor a loss,
                 and `>= 0` painted it in the colour of a gain. */
              tone={hasTrades ? signTone(data.netPnl) : "neutral"}
              hint={hasTrades ? undefined : "no trades logged"}
            />
            <MetricCard
              label="Win rate"
              value={hasTrades ? percent(data.winRate) : "—"}
              hint={hasTrades ? undefined : "no trades logged"}
            />
            {/*
              Profit factor is dimensionless, so it renders through ratio() rather than
              toFixed(2) — buildDashboard now returns POSITIVE_INFINITY when there are no
              losses and NaN on an empty journal, which ratio() prints as `∞` and `—`.
              toFixed would have printed the literal "Infinity".

              Tone is computed, not hardcoded. This tile was `tone="positive"`, which painted
              a profit factor of 0.6 — a losing system — in the colour of a gain. Break-even
              for this figure is 1.0 rather than 0, so toneFor() is the wrong helper and
              profitFactorTone() is the one that encodes it.

              The empty journal is gated ahead of that helper: NaN is non-finite, and the
              helper reads a non-finite factor as "no losing trades yet", which on an account
              with no trades at all would imply an unbroken run of winners.
            */}
            {hasTrades ? (
              <MetricCard
                label="Profit factor"
                value={ratio(data.profitFactor)}
                {...profitFactorTone(data.profitFactor)}
              />
            ) : (
              <MetricCard label="Profit factor" value="—" hint="no trades logged" />
            )}
          </div>

          <div className="grid gap-6 xl:grid-cols-[minmax(0,2fr)_minmax(0,1fr)]">
            <Panel>
              <PanelHeader
                title="Equity curve"
                subtitle="Every logged trade, all strategies"
                /*
                 * Suppressed rather than zeroed when the starting balance is unset. A
                 * percentage change is a ratio against a baseline, and this baseline is the
                 * 10000 column default — so the figure would be a real number derived from
                 * a fictional denominator. "+0.0%" would read as "flat", which is a claim;
                 * absence reads as "not measurable", which is the truth.
                 */
                action={
                  hasBalance ? (
                    <span
                      className={cn(
                        "data-mono type-value tabular-nums",
                        toneFor(data.equityChangePct),
                      )}
                    >
                      {percent(data.equityChangePct, { sign: true })}
                    </span>
                  ) : undefined
                }
              />
              <div className="pt-4">
                {data.equityCurve.length ? (
                  <>
                    <EquityCurveChart data={data.equityCurve} />
                    {/*
                      The shape of this curve is real — it is the trader's own sequence of
                      P&L. Only its vertical position is not: with no starting balance set,
                      the series begins at the 10000 default, and the Y axis is currency
                      formatted, so the gridline labels state balances the account has never
                      held. Captioned rather than suppressed, because deleting a genuine
                      performance shape to hide a wrong axis would cost more truth than it
                      buys.
                    */}
                    {hasBalance ? null : (
                      <p className="mt-3 type-meta text-on-surface-variant">
                        Anchored to a placeholder starting balance — the shape is yours, the axis
                        values are not.{" "}
                        <Link
                          to="/settings"
                          className="underline underline-offset-2 hover:text-on-surface"
                        >
                          Set your balance
                        </Link>
                        .
                      </p>
                    )}
                  </>
                ) : (
                  <div className="flex h-64 flex-col items-center justify-center gap-3 text-center">
                    <p className="type-value text-on-surface-variant">
                      The curve starts with your first logged trade.
                    </p>
                    <Button asChild size="sm" variant="outline">
                      <Link to="/journal/new">Log a trade</Link>
                    </Button>
                  </div>
                )}
              </div>
            </Panel>

            <div className="flex flex-col gap-6">
              {/*
                Emphasis is a solid primary border plus a surface step — the same pattern as
                the run-summary panel in backtests.$backtestId.tsx.

                This was `bg-primary/5`, which was two defects at once. Panel's className goes
                through cn() = twMerge(clsx(...)), so a bg-* utility passed in DELETES Panel's
                own bg-surface-container rather than layering over it: the most emphasised
                panel on the dashboard had no surface at all and read as a hole punched in the
                page. And even as an addition it would have been pointless, because an alpha
                below ~/10 produces no perceptible step on a near-black canvas. If a Panel
                ever needs a different surface, nest a div inside it instead of passing bg-*.
              */}
              <Panel className="border-primary/40 bg-surface-container-high">
                <div className="flex items-center gap-2">
                  {/*
                    "What your record shows" and not "Forta AI insight". The headline,
                    body and metrics below are computed by insightFrom() in
                    lib/analysis — it compares the sessions in the journal and reports
                    the gap it measures, with a minimum cohort size before it will
                    claim one at all. No model is involved, and labelling arithmetic as
                    AI asks for trust the arithmetic has not earned. The coach on
                    /copilot is where a model does read these figures.

                    The Sparkles icon went with the claim: a wand is the universal marker for
                    generated content, so keeping it beside honest arithmetic re-made the
                    claim the label was corrected to drop.
                  */}
                  <span className="label-caps text-on-surface-variant">What your record shows</span>
                </div>
                <h3 className="type-section-title mt-3 text-on-surface">
                  {data.aiInsight.headline}
                </h3>
                <p className="mt-2 text-[13px] leading-relaxed text-on-surface-variant">
                  {data.aiInsight.body}
                </p>
                <div className="mt-4 flex gap-6">
                  {data.aiInsight.metrics.map((m) => (
                    <div key={m.label}>
                      <p className="label-caps text-on-surface-variant">{m.label}</p>
                      <p className="data-mono mt-1 text-lg text-primary">{m.value}</p>
                    </div>
                  ))}
                </div>
                <Button asChild variant="outline" size="sm" className="mt-5">
                  <Link to="/copilot">Ask the coach about this</Link>
                </Button>
              </Panel>

              <Panel>
                <PanelHeader title="Performance stats" />
                {/*
                  Every row here is an aggregate over closed trades, so with none logged the
                  list rendered $0.00 / $0.00 / 0.00R / 0.0% / 0 / 0 — six figures that look
                  measured and are not. mean([]) is not 0, it is undefined; the zeros were an
                  artefact of the reduce, and a trader reading "Average loss $0.00" would
                  conclude they have never lost money.

                  Replaced by one sentence rather than six em dashes: at this density a column
                  of dashes is harder to read than the absence itself, and the tiles above
                  already carry the per-figure suppression where the grid has to hold shape.
                */}
                {hasTrades ? (
                  <div className="divide-y divide-outline-variant pt-2">
                    <StatRow
                      label="Average win"
                      value={currency(data.performanceStats.avgWin)}
                      tone="positive"
                    />
                    <StatRow
                      label="Average loss"
                      value={currency(data.performanceStats.avgLoss)}
                      tone="negative"
                    />
                    <StatRow label="Average R" value={rMultiple(data.avgR)} />
                    {/*
                      Drawdown is a percentage of the running equity peak, and that peak is
                      seeded by the starting balance — so the same £500 loss reads as 5% of a
                      placeholder £10,000 or 25% of a real £2,000. The row stays, because its
                      absence is itself informative, but the number does not.
                    */}
                    <StatRow
                      label="Max drawdown"
                      value={hasBalance ? percent(data.maxDrawdownPct) : "—"}
                      tone={hasBalance ? "negative" : "neutral"}
                    />
                    <StatRow
                      label="Longest win streak"
                      value={data.performanceStats.longestWinStreak}
                    />
                    <StatRow label="Total trades" value={data.performanceStats.totalTrades} />
                  </div>
                ) : (
                  <p className="type-value pt-3 text-on-surface-variant">
                    Averages, streaks and drawdown are measured over closed trades. Nothing is shown
                    here yet because nothing has been logged.
                  </p>
                )}
              </Panel>
            </div>
          </div>

          <div className="grid gap-6 xl:grid-cols-3">
            <Panel>
              <PanelHeader
                title="Top strategies"
                action={
                  <Link to="/strategies" className="text-[13px] text-primary hover:underline">
                    View all
                  </Link>
                }
              />
              <ul className="flex flex-col divide-y divide-outline-variant pt-1">
                {data.topStrategies.map((strategy) => (
                  <li key={strategy.id}>
                    <Link
                      to="/strategies/$strategyId"
                      params={{ strategyId: strategy.id }}
                      className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-3 py-3 transition-colors hover:text-primary"
                    >
                      <div className="min-w-0">
                        <p className="truncate text-sm font-medium text-on-surface">
                          {strategy.name}
                        </p>
                        <p className="text-[12px] text-on-surface-variant">
                          {strategy.trades} trades · {strategy.winRate}% win rate
                        </p>
                      </div>
                      <span
                        className={`data-mono shrink-0 text-sm ${strategy.netPnl >= 0 ? "text-secondary" : "text-destructive"}`}
                      >
                        {currency(strategy.netPnl, { sign: true })}
                      </span>
                    </Link>
                  </li>
                ))}
                {!data.topStrategies.length ? (
                  <li className="py-6 text-center text-[13px] text-on-surface-variant">
                    Ranked once your journal has trades tagged to a strategy.
                  </li>
                ) : null}
              </ul>
            </Panel>

            <Panel>
              <PanelHeader
                title="Active alerts"
                action={
                  <Link to="/alerts" className="text-[13px] text-primary hover:underline">
                    Manage
                  </Link>
                }
              />
              <ul className="flex flex-col divide-y divide-outline-variant pt-1">
                {(alerts ?? []).slice(0, 4).map((alert) => (
                  <li
                    key={alert.id}
                    className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-3 py-3"
                  >
                    <div className="min-w-0">
                      <p className="truncate text-sm text-on-surface">{alert.name}</p>
                      <p className="data-mono text-[12px] text-on-surface-variant">
                        {alert.instrument} · {alert.timeframe}
                      </p>
                    </div>
                    <StatusPill status={alert.status} />
                  </li>
                ))}
                {!alerts?.length ? (
                  <li className="py-6 text-center text-[13px] text-on-surface-variant">
                    No active alerts yet.
                  </li>
                ) : null}
              </ul>
            </Panel>

            <Panel>
              <PanelHeader
                title="Recent trades"
                /*
                  Named, because there is now a broker-fed panel at the top of this page
                  with a nearly identical heading. These are entries the trader wrote or
                  imported; those are fills MetaTrader executed. Neither is a subset of the
                  other and they are expected to diverge, so each says which it is.
                */
                subtitle="Trades you logged yourself"
                action={
                  <Link to="/journal" className="text-[13px] text-primary hover:underline">
                    Open journal
                  </Link>
                }
              />
              <ul className="flex flex-col divide-y divide-outline-variant pt-1">
                {(journal ?? []).slice(0, 4).map((entry) => (
                  <li
                    key={entry.id}
                    className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-3 py-3"
                  >
                    <div className="min-w-0">
                      <p className="data-mono truncate text-sm text-on-surface">
                        {entry.instrument}{" "}
                        <span className="uppercase text-on-surface-variant">{entry.direction}</span>
                      </p>
                      <p className="text-[12px] text-on-surface-variant">{dateTime(entry.date)}</p>
                    </div>
                    <span
                      className={`data-mono shrink-0 text-sm ${entry.pnl >= 0 ? "text-secondary" : "text-destructive"}`}
                    >
                      {rMultiple(entry.rMultiple)}
                    </span>
                  </li>
                ))}
                {!journal?.length ? (
                  <li className="py-6 text-center text-[13px] text-on-surface-variant">
                    No trades logged yet.
                  </li>
                ) : null}
              </ul>
            </Panel>
          </div>

          <Link
            to="/analytics"
            className="flex items-center justify-between gap-3 rounded-lg border border-outline-variant bg-surface-container px-5 py-4 text-sm text-on-surface transition-colors hover:border-primary/50 hover:text-primary"
          >
            <span className="min-w-0 truncate">
              Dig into session, volatility and time-of-day performance
            </span>
            <ArrowUpRight className="h-4 w-4 shrink-0" />
          </Link>
        </div>
      )}
    </AppShell>
  );
}
