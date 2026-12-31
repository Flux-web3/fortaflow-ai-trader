import { createFileRoute, Link } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import { Network, PlayCircle } from "lucide-react";
import { AppShell } from "@/components/layout/AppShell";
import { profitFactorTone } from "@/components/ui/metric-tone";
import {
  Callout,
  EmptyState,
  FactList,
  Frame,
  MetaItem,
  PageHeader,
  ReportSection,
  StatStrip,
  type StatTone,
} from "@/components/ui/report";
import { StatusPill, type StatusTone } from "@/components/ui/status-pill";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { NetRBarChart } from "@/components/charts";
import { backtestService, dnaService } from "@/lib/services";
import { count, percent, ratio, rMultiple, toneFor } from "@/lib/format";
import { cn } from "@/lib/utils";
import type { StrategyDNAProfile } from "@/lib/types";
import { combineSameBar, sameBarSentence, storedRunSameBar } from "@/lib/backtest/sameBar";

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
 * `toneFor` for `StatStrip`, whose `tone` is an enum (`StatTone`) rather than a class name.
 *
 * Same three-way branch as `toneFor`: strictly positive, strictly negative, and flat falls
 * through to neutral. The `>= 0` this replaces painted a flat 0.00R green — an expectancy of
 * exactly zero is break-even, and calling that a gain is wrong rather than approximate. This
 * is the KPI-tile twin of the bug already fixed in `numericCell` below; the tiles had kept
 * the old comparison.
 */
const metricTone = (value: number): StatTone =>
  value > 0 ? "positive" : value < 0 ? "negative" : "neutral";

/* Profit-factor tone lives in `components/ui/metric-card` beside MetricTone, because
   /dashboard needs the same rule and was hardcoding tone="positive" for want of it. A local
   duplicate that had drifted from it used to sit here and has been deleted; `git log -S` on
   the shared one, not on this file, is what finds its history. */

/*
 * Tone comes from the shared toneFor() rather than an inline ternary. Two things were
 * wrong with the copy that lived here: `text-secondary` is the brand accent role, not the
 * profit role, so a rebrand would have quietly restyled every P&L cell on the page; and
 * `>= 0` painted a flat 0.0R green, which is a win the sample did not produce. toneFor
 * treats zero as neither. Both figures in these cells come from rMultiple/perTradeR, which
 * force a leading sign, so the colour is never doing the work on its own (WCAG 1.4.1).
 */
const numericCell = (value: number) =>
  cn("data-mono type-value tabular-nums whitespace-nowrap px-4 py-3 text-right", toneFor(value));

function Th({ label, align }: { label: string; align?: string }) {
  return (
    <th
      scope="col"
      className={cn(
        "label-caps whitespace-nowrap px-4 py-2 font-normal text-on-surface-variant",
        align,
      )}
    >
      {label}
    </th>
  );
}

/**
 * A diverging bar for one bucket's net R, scaled to the largest bucket in the same table.
 *
 * It repeats the number beside it rather than adding one: the point is to make the shape
 * of the distribution (one session carrying everything, or an even spread) visible at a
 * glance. Gains grow right of the centre line and losses left, so the sign is carried by
 * position as well as colour.
 */
function NetRBar({ value, max }: { value: number; max: number }) {
  const width = max > 0 ? Math.min(50, (Math.abs(value) / max) * 50) : 0;
  return (
    <div
      aria-hidden
      className="relative h-2 w-full min-w-24 rounded-full bg-surface-container-high"
    >
      <span className="absolute inset-y-[-3px] left-1/2 w-px bg-outline-variant" />
      <span
        className={cn(
          "absolute inset-y-0 rounded-full",
          value >= 0 ? "left-1/2 bg-success/80" : "right-1/2 bg-destructive/80",
        )}
        style={{ width: `${width}%` }}
      />
    </div>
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
        <EmptyState
          icon={<Network className="h-5 w-5" aria-hidden />}
          title="Nothing to profile yet"
          action={
            <>
              <Button asChild>
                <Link to="/backtests/new" search={{ strategyId }}>
                  Run a backtest
                </Link>
              </Button>
              <Button asChild variant="outline">
                <Link to="/strategies">Back to library</Link>
              </Button>
            </>
          }
        >
          A DNA profile is measured from a strategy's own backtested trades. This one has no
          completed run with trades in it — or no longer exists.
        </EmptyState>
      </AppShell>
    );
  }

  const perf = data.performance;
  const timing = data.timing;
  const risk = data.risk;

  const runCount = (runs ?? []).filter((b) => b.trades.length).length;
  // Decision A + E: the pooled trades' same-bar count, from the same runs the profile pools.
  // Left off until the run list has loaded, like the count above.
  const sameBar = runs ? combineSameBar(runs.map(storedRunSameBar)) : null;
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

  const sessionMax = Math.max(0, ...timing.sessions.map((r) => Math.abs(r.netR)));
  const regimeMax = Math.max(0, ...data.market.map((r) => Math.abs(r.netR)));

  return (
    <AppShell title="Strategy DNA">
      <div className="flex flex-col gap-8">
        <PageHeader
          back={{
            to: "/strategies/$strategyId",
            params: { strategyId },
            label: "Back to strategy",
          }}
          eyebrow={
            <>
              <Network className="h-3.5 w-3.5" aria-hidden /> Strategy DNA
            </>
          }
          title={data.strategyName}
          meta={
            <>
              <MetaItem mono>{sampleNote}</MetaItem>
              <MetaItem>Measured from this strategy&rsquo;s own backtested trades</MetaItem>
            </>
          }
          actions={
            <Button asChild size="sm" variant="outline">
              <Link to="/backtests/new" search={{ strategyId }}>
                <PlayCircle className="h-4 w-4" /> Add a run
              </Link>
            </Button>
          }
        />

        <div className="flex flex-col gap-4">
          {/* avgR is deliberately absent: the engine sets it to the same value as expectancy,
              so showing both would invent a distinction that does not exist in the data. */}
          <StatStrip
            items={[
              {
                label: "Trades",
                value: count(perf.trades),
                tone: thinSample ? "warning" : "neutral",
                hint: thinSample ? "small sample" : "pooled",
              },
              { label: "Win rate", value: percent(perf.winRate) },
              {
                label: "Expectancy",
                value: perTradeR(perf.expectancy),
                tone: metricTone(perf.expectancy),
                hint: "per trade",
              },
              {
                label: "Profit factor",
                value: ratio(perf.profitFactor),
                // MetricTone has no "accent" use here; the three-way read maps straight across.
                tone: profitFactorTone(perf.profitFactor).tone as StatTone,
                hint: profitFactorTone(perf.profitFactor).hint,
              },
            ]}
          />

          {sameBar ? (
            <p className="text-sm text-on-surface-variant" data-testid="dna-same-bar">
              {sameBarSentence(sameBar, "the pooled trades")}
              {sameBar.affected ? " Every breakdown below counts those trades as stops." : null}
            </p>
          ) : null}

          {/*
            Placed after the figures and before the breakdowns, because it qualifies both
            and a caution below the thing it qualifies is read too late.
          */}
          {thinSample ? (
            <Callout
              tone="warning"
              title={`${count(perf.trades)} ${perf.trades === 1 ? "trade" : "trades"} is too small a sample to read a profile from.`}
            >
              Every breakdown below splits those {count(perf.trades)} results by session, hour,
              weekday and regime, so the best and worst buckets may hold one or two trades each —
              the ranking is then mostly noise. Around {MEANINGFUL_SAMPLE} trades is where these
              splits begin to describe the strategy rather than the sample.
            </Callout>
          ) : null}

          {/*
            Not "AI read". buildDNAProfile assembles this from the best session, hour, day,
            month and regime in this strategy's own backtested trades — every clause is a
            value from a chart on this page.
          */}
          <figure className="border-l-2 border-primary pl-4">
            <figcaption className="label-caps text-primary">What the sample shows</figcaption>
            <p className="mt-2 max-w-4xl type-value text-on-surface">{data.narrative}</p>
          </figure>
        </div>

        <ReportSection
          id="edge"
          title="Where the edge lives"
          description="The single strongest slice of each timing dimension."
        >
          <dl className="grid grid-cols-2 gap-px overflow-hidden rounded-lg border border-outline-variant bg-outline-variant xl:grid-cols-4">
            {bestOf.map((b) => (
              <div key={b.label} className="bg-surface-container-lowest px-4 py-3.5">
                <dt className="label-caps text-on-surface-variant">{b.label}</dt>
                <dd className="data-mono mt-1.5 type-section-title text-on-surface">{b.value}</dd>
              </div>
            ))}
          </dl>
        </ReportSection>

        <ReportSection
          id="timing"
          title="Timing"
          description="Net R contributed by each session, hour, weekday and month of the pooled sample."
        >
          <div className="flex flex-col gap-6">
            <Frame title="Sessions" meta="Ranked by net R" bodyClassName="p-0">
              <div className="overflow-x-auto">
                <table className="w-full min-w-[600px] text-left">
                  <thead className="border-b border-outline-variant bg-surface-container-low">
                    <tr>
                      <Th label="Session" />
                      <Th label="Trades" align="text-right" />
                      <Th label="Win rate" align="text-right" />
                      <Th label="Contribution" align="w-[34%]" />
                      <Th label="Net R" align="text-right" />
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-outline-variant/70">
                    {timing.sessions.map((row) => (
                      <tr key={row.session}>
                        <td className="px-4 py-3 type-value text-on-surface">{row.session}</td>
                        <td className="data-mono type-value tabular-nums px-4 py-3 text-right text-on-surface-variant">
                          {row.trades}
                        </td>
                        <td className="data-mono type-value tabular-nums px-4 py-3 text-right text-on-surface-variant">
                          {percent(row.winRate)}
                        </td>
                        <td className="px-4 py-3">
                          <NetRBar value={row.netR} max={sessionMax} />
                        </td>
                        <td className={numericCell(row.netR)}>{rMultiple(row.netR)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </Frame>

            <div className="grid gap-6 xl:grid-cols-2">
              <Frame title="By hour of day" meta={`Net R per UTC hour · ${hours.length} hours`}>
                <NetRBarChart data={hours} formatLabel={hourLabel} />
              </Frame>
              <Frame title="By weekday" meta="Net R, Monday first">
                <NetRBarChart data={days} />
              </Frame>
            </div>

            <Frame
              title="By month"
              meta={
                seasonal
                  ? "Net R per calendar month of the sample"
                  : "Not enough of a sample to read seasonality"
              }
            >
              {seasonal ? (
                <NetRBarChart data={months} />
              ) : (
                <p className="type-value text-on-surface-variant">
                  Every trade in this sample falls in {months[0]?.label ?? "a single month"}, so
                  there is no month-to-month comparison to make. Backtest a longer period to get a
                  seasonal read.
                </p>
              )}
            </Frame>
          </div>
        </ReportSection>

        <ReportSection
          id="regime"
          title="Range regime"
          description="Trades split into thirds by how far price actually moved, best first."
        >
          <Frame bodyClassName="p-0">
            <div className="overflow-x-auto">
              <table className="w-full min-w-[700px] text-left">
                <thead className="border-b border-outline-variant bg-surface-container-low">
                  <tr>
                    <Th label="Regime" />
                    <Th label="Trades" align="text-right" />
                    <Th label="Win rate" align="text-right" />
                    <Th label="Contribution" align="w-[28%]" />
                    <Th label="Net R" align="text-right" />
                    <Th label="Expectancy" align="text-right" />
                  </tr>
                </thead>
                <tbody className="divide-y divide-outline-variant/70">
                  {data.market.map((row) => (
                    <tr key={row.regime}>
                      <td className="px-4 py-3 type-value text-on-surface">{row.regime}</td>
                      <td className="data-mono type-value tabular-nums px-4 py-3 text-right text-on-surface-variant">
                        {row.trades}
                      </td>
                      <td className="data-mono type-value tabular-nums px-4 py-3 text-right text-on-surface-variant">
                        {percent(row.winRate)}
                      </td>
                      <td className="px-4 py-3">
                        <NetRBar value={row.netR} max={regimeMax} />
                      </td>
                      <td className={numericCell(row.netR)}>{rMultiple(row.netR)}</td>
                      <td className={numericCell(row.expectancy)}>{perTradeR(row.expectancy)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </Frame>
        </ReportSection>

        <ReportSection
          id="risk"
          title="Risk and execution"
          description="How deep the worst stretch went, and what imperfect fills cost the edge."
        >
          <div className="grid items-start gap-6 xl:grid-cols-2">
            <Frame title="Risk signature" bodyClassName="px-4 py-1">
              <FactList
                className="[&>div:last-child]:border-b-0"
                facts={[
                  {
                    label: "Max drawdown (R · pooled)",
                    value: rMultiple(risk.maxDrawdownR),
                    tone: "negative",
                  },
                  {
                    label: "Max drawdown (% · first run)",
                    value: percent(risk.maxDrawdownPct),
                    tone: "negative",
                  },
                  {
                    label: "Longest losing streak",
                    value: `${risk.longestLosingStreak} trades`,
                  },
                  {
                    label: "Trades to recover the deepest trough",
                    value:
                      risk.recovery.status === "recovered"
                        ? `${risk.recovery.trades} trades`
                        : risk.recovery.status === "not-recovered"
                          ? "Not recovered in this sample"
                          : "No drawdown in this sample",
                  },
                  { label: "Average loss", value: perTradeR(risk.avgLossR), tone: "negative" },
                ]}
              />
            </Frame>

            <Frame title="Execution sensitivity" meta="vs the baseline run" bodyClassName="p-0">
              {/* The pill states the sensitivity in words, so the leading rule reinforces
                  rather than carries it. */}
              <ul className="flex flex-col divide-y divide-outline-variant/70">
                {data.execution.map((row) => (
                  <li
                    key={row.label}
                    className={cn(
                      "relative py-3 pl-5 pr-4 before:absolute before:inset-y-2 before:left-0 before:w-[3px] before:rounded-r",
                      row.sensitivity === "high"
                        ? "before:bg-destructive"
                        : row.sensitivity === "medium"
                          ? "before:bg-warning"
                          : "before:bg-outline-variant",
                    )}
                  >
                    <div className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-3">
                      <span className="min-w-0 type-value text-on-surface">{row.label}</span>
                      <StatusPill {...sensitivityPill[row.sensitivity]} dot={false} />
                    </div>
                    <p className="data-mono mt-1 type-meta text-on-surface-variant">
                      {perTradeR(row.expectancy)} per trade ·{" "}
                      <span className={toneFor(row.deltaPct)}>
                        {percent(row.deltaPct, { sign: true })}
                      </span>{" "}
                      vs baseline
                    </p>
                  </li>
                ))}
              </ul>
            </Frame>
          </div>
        </ReportSection>

        <p className="border-t border-outline-variant pt-4 type-meta text-on-surface-variant">
          <span className="label-caps mr-2">Disclaimer</span>
          Derived from historical simulation only. Range regimes are this sample&rsquo;s own trades
          sorted by realised entry-to-exit distance and cut into thirds — not observed volatility
          data such as ATR. Past performance does not guarantee future results.
        </p>
      </div>
    </AppShell>
  );
}
