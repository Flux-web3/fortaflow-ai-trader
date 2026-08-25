import { createFileRoute, Link } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import { ArrowLeft, Network, Sparkles, TriangleAlert } from "lucide-react";
import { AppShell } from "@/components/layout/AppShell";
import { Panel, PanelHeader } from "@/components/ui/panel";
import { MetricCard, StatRow } from "@/components/ui/metric-card";
import type { MetricTone } from "@/components/ui/metric-card";
import { StatusPill, type StatusTone } from "@/components/ui/status-pill";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { NetRBarChart } from "@/components/charts";
import { backtestService, dnaService } from "@/lib/services";
import { count, percent, ratio, rMultiple, toneFor } from "@/lib/format";
import { cn } from "@/lib/utils";
import type { StrategyDNAProfile } from "@/lib/types";

export const Route = createFileRoute("/strategies/$strategyId_/dna")({
  head: () => ({
    meta: [
      { title: "Strategy DNA — FortaFlow" },
      {
        name: "description",
        content:
          "Derived behavioural profile of a strategy: which sessions, hours and weekdays carry the edge, how it performs per market regime, its risk signature, and how much of it survives imperfect execution.",
      },
      { property: "og:title", content: "Strategy DNA — FortaFlow" },
      {
        property: "og:description",
        content: "Where the edge actually lives, measured from the strategy's own trades.",
      },
    ],
  }),
  component: StrategyDNAPage,
});

type Sensitivity = StrategyDNAProfile["execution"][number]["sensitivity"];

const sensitivityPill: Record<Sensitivity, { status: StatusTone; label: string }> = {
  low: { status: "active", label: "Low" },
  medium: { status: "warning", label: "Medium" },
  high: { status: "failed", label: "High" },
};

/** Trading weeks read Monday-first, and the engine keys weekdays Sunday-first off whatever order
 *  trades happened to arrive in — so display order is imposed here rather than inherited. */
const weekdayOrder = "Mon Tue Wed Thu Fri Sat Sun".split(" ");
const monthOrder = "Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec".split(" ");

/**
 * Below this many pooled trades, every breakdown on this page is a slice of a slice.
 *
 * 30 is the floor `src/lib/backtest/summary.ts` and the backtest routes already use, so the
 * caution here and the run summaries a trader arrives from agree rather than contradict.
 */
const MEANINGFUL_SAMPLE = 30;

/** Per-trade R is sub-1R, so the shared helper is called with two decimals — one erases exactly
 *  the differences this page exists to show. Accumulated net R keeps the one-decimal default:
 *  it runs to tens of R, where a second decimal is noise and every other screen agrees. */
const perTradeR = (value: number) => rMultiple(value, { digits: 2 });

const hourLabel = (label: string) => `${label.padStart(2, "0")}:00`;

/**
 * `toneFor` for `MetricCard`, whose `tone` is an enum rather than a class name.
 *
 * Same three-way branch as `toneFor`: strictly positive, strictly negative, and flat falls
 * through to neutral. The `>= 0` this replaces painted a flat 0.00R green — an expectancy of
 * exactly zero is break-even, and calling that a gain is wrong rather than approximate. This
 * is the KPI-tile twin of the bug already fixed in `numericCell` below; the tiles had kept
 * the old comparison.
 */
const metricTone = (value: number): MetricTone =>
  value > 0 ? "positive" : value < 0 ? "negative" : "neutral";

/**
 * Profit factor's break-even is 1.0, not 0.0, so it cannot use `metricTone`.
 *
 * It is also unbounded: `ratio` renders a run with zero gross loss as `∞`, which is honest
 * but not a gain to colour — an infinite profit factor means nothing lost yet, on a sample
 * too small to have lost. Returns props rather than a tone so the exactly-1.0 case can drop
 * the colour and say "break-even" instead, colour never being the only carrier (WCAG 1.4.1).
 */
const profitFactorTone = (value: number): { tone: MetricTone; hint?: string } => {
  if (!Number.isFinite(value)) return { tone: "neutral", hint: "no losing trades yet" };
  if (value === 1) return { tone: "neutral", hint: "break-even" };
  return { tone: value > 1 ? "positive" : "negative" };
};

/*
 * Tone comes from the shared toneFor() rather than an inline ternary. Two things were
 * wrong with the copy that lived here: `text-secondary` is the brand accent role, not the
 * profit role, so a rebrand would have quietly restyled every P&L cell on the page; and
 * `>= 0` painted a flat 0.0R green, which is a win the sample did not produce. toneFor
 * treats zero as neither. Both figures in these cells come from rMultiple/perTradeR, which
 * force a leading sign, so the colour is never doing the work on its own (WCAG 1.4.1).
 */
const numericCell = (value: number) =>
  cn("data-mono type-value tabular-nums whitespace-nowrap px-5 py-3 text-right", toneFor(value));

function Th({ label, align }: { label: string; align?: string }) {
  return (
    <th className={cn("label-caps whitespace-nowrap px-5 py-3 text-on-surface-variant", align)}>
      {label}
    </th>
  );
}

function StrategyDNAPage() {
  const { strategyId } = Route.useParams();
  const { data, isLoading } = useQuery({
    queryKey: ["strategy-dna-profile", strategyId],
    queryFn: () => dnaService.profile(strategyId),
  });
  // Used only for the sample note. profile() returns undefined unless this strategy
  // has a run with trades in it, so by the time we get here the runs exist — this
  // query just says how many they were pooled from.
  const { data: runs } = useQuery({
    queryKey: ["backtests", strategyId],
    queryFn: () => backtestService.list(strategyId),
  });

  if (isLoading) {
    return (
      <AppShell title="Strategy DNA">
        <Skeleton className="h-96 rounded-lg" />
      </AppShell>
    );
  }

  if (!data) {
    return (
      <AppShell title="Strategy DNA">
        <Panel className="py-16 text-center">
          <h2 className="type-section-title text-on-surface">Nothing to profile yet</h2>
          <p className="mx-auto mt-2 max-w-md type-value text-on-surface-variant">
            A DNA profile is measured from a strategy's own backtested trades. This one has no
            completed run with trades in it — or no longer exists.
          </p>
          <div className="mt-6 flex flex-wrap justify-center gap-2">
            <Button asChild>
              <Link to="/backtests/new" search={{ strategyId }}>
                Run a backtest
              </Link>
            </Button>
            <Button asChild variant="outline">
              <Link to="/strategies">Back to library</Link>
            </Button>
          </div>
        </Panel>
      </AppShell>
    );
  }

  const perf = data.performance;
  const timing = data.timing;
  const risk = data.risk;

  const runCount = (runs ?? []).filter((b) => b.trades.length).length;
  // Until the run list has loaded the count is unknown, so it is left off rather
  // than guessed at.
  const sampleNote = runCount
    ? `${count(perf.trades)} trades pooled from ${runCount} backtest${runCount === 1 ? "" : "s"}`
    : `${count(perf.trades)} trades`;

  /*
   * This page slices one sample by session, hour, weekday, month and regime, so every
   * bucket holds a fraction of `perf.trades`. At 30 trades total the "best hour" is drawn
   * from perhaps two — a ranking of noise, presented with the same authority as a ranking
   * of edge. The threshold is the one the backtest routes and lib/backtest/summary.ts use.
   */
  const thinSample = perf.trades < MEANINGFUL_SAMPLE;

  const hours = timing.hours.map((h) => ({ label: String(h.hour), netR: h.netR }));
  const days = [...timing.days]
    .sort((a, b) => weekdayOrder.indexOf(a.day) - weekdayOrder.indexOf(b.day))
    .map((d) => ({ label: d.day, netR: d.netR }));
  const months = [...timing.months]
    .sort((a, b) => monthOrder.indexOf(a.month) - monthOrder.indexOf(b.month))
    .map((m) => ({ label: m.month, netR: m.netR }));

  // A single-month sample has no seasonal read in it, and "best month" would be a tautology.
  const seasonal = months.length > 1;

  const bestOf: { label: string; value: string }[] = [
    { label: "Best session", value: timing.bestSession },
    { label: "Best hour", value: `${hourLabel(String(timing.bestHour))} UTC` },
    { label: "Best weekday", value: timing.bestDay },
    ...(seasonal ? [{ label: "Best month", value: timing.bestMonth }] : []),
  ];

  return (
    <AppShell title="Strategy DNA">
      <div className="flex flex-col gap-6">
        <Link
          to="/strategies/$strategyId"
          params={{ strategyId }}
          className="inline-flex items-center gap-2 type-value text-on-surface-variant hover:text-on-surface"
        >
          <ArrowLeft className="h-4 w-4" /> Back to strategy
        </Link>

        <Panel>
          <div className="grid grid-cols-[minmax(0,1fr)_auto] items-start gap-4">
            <div className="min-w-0">
              <h2 className="truncate type-page-title text-on-surface">{data.strategyName}</h2>
              <p className="data-mono mt-1 type-meta text-on-surface-variant">{sampleNote}</p>
            </div>
            <div className="flex shrink-0 items-center gap-2">
              <Network className="h-4 w-4 text-on-surface-variant" />
              <span className="label-caps text-on-surface-variant">DNA profile</span>
            </div>
          </div>
        </Panel>

        {/* avgR is deliberately absent: the engine sets it to the same value as expectancy, so
            showing both would invent a distinction that does not exist in the data. */}
        <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
          <MetricCard label="Trades" value={count(perf.trades)} />
          <MetricCard label="Win rate" value={percent(perf.winRate)} />
          <MetricCard
            label="Expectancy"
            value={perTradeR(perf.expectancy)}
            tone={metricTone(perf.expectancy)}
            hint="per trade"
          />
          <MetricCard
            label="Profit factor"
            value={ratio(perf.profitFactor)}
            {...profitFactorTone(perf.profitFactor)}
          />
        </div>

        {/*
          Placed after the tiles and before the breakdowns, because it qualifies both and a
          caution below the thing it qualifies is read too late. The icon is decorative; the
          sentence is the signal, so nothing here depends on seeing the amber (WCAG 1.4.1).
        */}
        {thinSample ? (
          <div className="flex items-start gap-3 rounded-lg border border-warning bg-surface-container-high p-4">
            <TriangleAlert className="mt-0.5 h-4 w-4 shrink-0 text-warning" aria-hidden />
            <p className="type-value text-on-surface-variant">
              <span className="font-semibold text-on-surface">
                {count(perf.trades)} {perf.trades === 1 ? "trade" : "trades"} is too small a sample
                to read a profile from.
              </span>{" "}
              Every breakdown below splits those {count(perf.trades)} results by session, hour,
              weekday and regime, so the best and worst buckets may hold one or two trades each —
              the ranking is then mostly noise. Around {MEANINGFUL_SAMPLE} trades is where these
              splits begin to describe the strategy rather than the sample.
            </p>
          </div>
        ) : null}

        {/* Panel merges className with twMerge, so the old `bg-primary/5` deleted
            bg-surface-container and left a 5% violet wash where the panel body should be.
            The surface step is the emphasis now — one rung up the ramp separates this
            summary from its plain siblings in both schemes, without an outline that would
            glow on a flat page. */}
        <Panel className="bg-surface-container-high">
          <div className="flex items-center gap-2">
            <Sparkles className="h-4 w-4 shrink-0 text-on-surface-variant" />
            {/*
              Not "AI read". buildDNAProfile assembles this from the best session,
              hour, day, month and regime in this strategy's own backtested trades —
              every clause is a value from a chart on this page.
            */}
            <span className="label-caps text-on-surface-variant">What the sample shows</span>
          </div>
          <p className="mt-3 max-w-4xl type-value text-on-surface-variant">{data.narrative}</p>
        </Panel>

        <Panel>
          <PanelHeader
            title="Where the edge lives"
            subtitle="The single strongest slice of each timing dimension"
          />
          <div className="grid grid-cols-2 gap-x-6 gap-y-5 pt-5 xl:grid-cols-4">
            {bestOf.map((s) => (
              <div key={s.label}>
                <span className="label-caps text-on-surface-variant">{s.label}</span>
                <p className="data-mono mt-1.5 type-value text-on-surface">{s.value}</p>
              </div>
            ))}
          </div>
        </Panel>

        <Panel padded={false}>
          <div className="p-5">
            <PanelHeader
              title="Session breakdown"
              subtitle="Ranked by net R contributed to the pooled sample"
            />
          </div>
          <div className="overflow-x-auto">
            <table className="w-full min-w-[520px] text-left">
              <thead className="bg-surface-container-low">
                <tr className="border-y border-outline-variant">
                  <Th label="Session" />
                  <Th label="Trades" align="text-right" />
                  <Th label="Win rate" align="text-right" />
                  <Th label="Net R" align="text-right" />
                </tr>
              </thead>
              <tbody>
                {timing.sessions.map((row) => (
                  <tr key={row.session} className="border-b border-outline-variant last:border-0">
                    <td className="px-5 py-3 type-value text-on-surface">{row.session}</td>
                    <td className="data-mono type-value tabular-nums px-5 py-3 text-right text-on-surface-variant">
                      {row.trades}
                    </td>
                    <td className="data-mono type-value tabular-nums px-5 py-3 text-right text-on-surface-variant">
                      {percent(row.winRate)}
                    </td>
                    <td className={numericCell(row.netR)}>{rMultiple(row.netR)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Panel>

        <div className="grid gap-6 xl:grid-cols-2">
          <Panel>
            <PanelHeader
              title="By hour of day"
              subtitle={`Net R per UTC hour · ${hours.length} hours represented`}
            />
            <div className="pt-4">
              <NetRBarChart data={hours} formatLabel={hourLabel} />
            </div>
          </Panel>

          <Panel>
            <PanelHeader title="By weekday" subtitle="Net R per weekday, Monday first" />
            <div className="pt-4">
              <NetRBarChart data={days} />
            </div>
          </Panel>
        </div>

        <Panel>
          <PanelHeader
            title="By month"
            subtitle={
              seasonal
                ? "Net R per calendar month of the sample"
                : "Not enough of a sample to read seasonality"
            }
          />
          <div className="pt-4">
            {seasonal ? (
              <NetRBarChart data={months} />
            ) : (
              <p className="type-value text-on-surface-variant">
                Every trade in this sample falls in {months[0]?.label ?? "a single month"}, so there
                is no month-to-month comparison to make. Backtest a longer period to get a seasonal
                read.
              </p>
            )}
          </div>
        </Panel>

        <Panel padded={false}>
          <div className="p-5">
            <PanelHeader
              title="Range regime"
              subtitle="Trades split into thirds by how far price actually moved, best first"
            />
          </div>
          <div className="overflow-x-auto">
            <table className="w-full min-w-[620px] text-left">
              <thead className="bg-surface-container-low">
                <tr className="border-y border-outline-variant">
                  <Th label="Regime" />
                  <Th label="Trades" align="text-right" />
                  <Th label="Win rate" align="text-right" />
                  <Th label="Net R" align="text-right" />
                  <Th label="Expectancy" align="text-right" />
                </tr>
              </thead>
              <tbody>
                {data.market.map((row) => (
                  <tr key={row.regime} className="border-b border-outline-variant last:border-0">
                    <td className="px-5 py-3 type-value text-on-surface">{row.regime}</td>
                    <td className="data-mono type-value tabular-nums px-5 py-3 text-right text-on-surface-variant">
                      {row.trades}
                    </td>
                    <td className="data-mono type-value tabular-nums px-5 py-3 text-right text-on-surface-variant">
                      {percent(row.winRate)}
                    </td>
                    <td className={numericCell(row.netR)}>{rMultiple(row.netR)}</td>
                    <td className={numericCell(row.expectancy)}>{perTradeR(row.expectancy)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Panel>

        <div className="grid gap-6 xl:grid-cols-2">
          <Panel>
            <PanelHeader title="Risk signature" subtitle="Depth and shape of the worst stretch" />
            <div className="divide-y divide-outline-variant pt-2">
              <StatRow
                label="Max drawdown (R · pooled)"
                value={rMultiple(risk.maxDrawdownR)}
                tone="negative"
              />
              <StatRow
                label="Max drawdown (% · first run)"
                value={percent(risk.maxDrawdownPct)}
                tone="negative"
              />
              <StatRow label="Longest losing streak" value={`${risk.longestLosingStreak} trades`} />
              <StatRow label="Trades to recover a trough" value={risk.recoveryTrades} />
              <StatRow label="Average loss" value={perTradeR(risk.avgLossR)} tone="negative" />
            </div>
          </Panel>

          <Panel>
            <PanelHeader
              title="Execution sensitivity"
              subtitle="What imperfect fills cost this edge"
            />
            <ul className="flex flex-col gap-3 pt-5">
              {data.execution.map((row) => (
                <li
                  key={row.label}
                  /*
                    Surface step plus border, not a /5 tint on nothing. Three tinted rows
                    were indistinguishable from each other on the old canvas, so every row
                    read as the "low" row. The StatusPill on the right states the
                    sensitivity in words, so the border reinforces rather than carries it.
                  */
                  className={cn(
                    "rounded-lg border bg-surface-container-high p-4",
                    row.sensitivity === "high"
                      ? "border-destructive"
                      : row.sensitivity === "medium"
                        ? "border-warning"
                        : "border-outline-variant",
                  )}
                >
                  <div className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-3">
                    <span className="min-w-0 truncate type-value text-on-surface">{row.label}</span>
                    <StatusPill {...sensitivityPill[row.sensitivity]} dot={false} />
                  </div>
                  <p className="data-mono mt-2 type-meta text-on-surface-variant">
                    {perTradeR(row.expectancy)} per trade ·{" "}
                    <span className={toneFor(row.deltaPct)}>
                      {percent(row.deltaPct, { sign: true })}
                    </span>{" "}
                    vs baseline
                  </p>
                </li>
              ))}
            </ul>
          </Panel>
        </div>

        <div className="rounded-lg border border-outline-variant bg-surface-container-low p-4">
          <p className="type-meta text-on-surface-variant">
            <span className="label-caps mr-2 text-on-surface-variant">Disclaimer</span>
            Derived from historical simulation only. Range regimes are this sample's own trades
            sorted by realised entry-to-exit distance and cut into thirds — not observed volatility
            data such as ATR. Past performance does not guarantee future results.
          </p>
        </div>
      </div>
    </AppShell>
  );
}
