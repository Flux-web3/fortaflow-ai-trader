import { createFileRoute, Link } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import { ArrowLeft, Sparkles } from "lucide-react";
import { AppShell } from "@/components/layout/AppShell";
import { Panel, PanelHeader } from "@/components/ui/panel";
import { MetricCard, StatRow } from "@/components/ui/metric-card";
import { StatusPill } from "@/components/ui/status-pill";
import { Button } from "@/components/ui/button";
import { Progress } from "@/components/ui/progress";
import { Skeleton } from "@/components/ui/skeleton";
import { adherenceService, journalService } from "@/lib/services";
import { currency, percent, rMultiple, shortDate } from "@/lib/format";
import { cn } from "@/lib/utils";

export const Route = createFileRoute("/journal/$entryId")({
  head: () => ({
    meta: [
      { title: "Trade Review — FortaFlow" },
      {
        name: "description",
        content:
          "Deep-dive review of a single logged trade: execution numbers, rule adherence breakdown, market context and an AI critique.",
      },
      { property: "og:title", content: "Trade Review — FortaFlow" },
      { property: "og:description", content: "How closely did you follow your own strategy on this trade?" },
    ],
  }),
  component: TradeReview,
});

function TradeReview() {
  const { entryId } = Route.useParams();
  const { data, isLoading } = useQuery({
    queryKey: ["journal-entry", entryId],
    queryFn: () => journalService.get(entryId),
  });
  const adherence = useQuery({
    queryKey: ["trade-adherence", entryId],
    queryFn: () => adherenceService.forTrade(entryId),
  });

  if (isLoading) {
    return (
      <AppShell title="Trade Review">
        <Skeleton className="h-96 rounded-lg" />
      </AppShell>
    );
  }

  if (!data) {
    return (
      <AppShell title="Trade Review">
        <Panel className="py-16 text-center">
          <h2 className="font-display text-lg font-semibold text-on-surface">Trade not found</h2>
          <Button asChild className="mt-6">
            <Link to="/journal">Back to journal</Link>
          </Button>
        </Panel>
      </AppShell>
    );
  }

  const broken = data.rulesFollowed.filter((r) => !r.followed);

  return (
    <AppShell title="Trade Review">
      <div className="flex flex-col gap-6">
        <Link
          to="/journal"
          className="inline-flex items-center gap-2 text-[13px] text-on-surface-variant hover:text-primary"
        >
          <ArrowLeft className="h-4 w-4" /> Back to journal
        </Link>

        <Panel>
          <div className="flex flex-wrap items-center gap-3">
            <h2 className="data-mono text-xl font-bold text-on-surface">{data.instrument}</h2>
            <span
              className={cn(
                "text-[11px] font-bold uppercase",
                data.direction === "long" ? "text-secondary" : "text-destructive",
              )}
            >
              {data.direction}
            </span>
            <StatusPill status={data.outcome} />
          </div>
          <p className="mt-1 text-[12px] text-on-surface-variant">
            {shortDate(data.date)} · {data.session} session · {data.strategyName}
          </p>
        </Panel>

        <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
          <MetricCard
            label="P&L"
            value={currency(data.pnl, { sign: true })}
            tone={data.pnl >= 0 ? "positive" : "negative"}
          />
          <MetricCard
            label="R multiple"
            value={rMultiple(data.rMultiple)}
            tone={data.rMultiple >= 0 ? "positive" : "negative"}
          />
          <MetricCard label="Risk" value={percent(data.riskPct)} />
          <MetricCard
            label="Rule adherence"
            value={`${data.adherenceScore}%`}
            tone={data.adherenceScore >= 90 ? "positive" : data.adherenceScore >= 70 ? "accent" : "negative"}
          />
        </div>

        {adherence.data ? (
          <section className="flex flex-col gap-4">
            <h2 className="label-caps text-on-surface-variant">Strategy adherence</h2>
            <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-5">
              {(
                [
                  ["Entry", adherence.data.entryScore],
                  ["Risk", adherence.data.riskScore],
                  ["Exit", adherence.data.exitScore],
                  ["Session", adherence.data.sessionScore],
                  ["Conditions", adherence.data.conditionScore],
                ] as [string, number][]
              ).map(([label, score]) => (
                <div
                  key={label}
                  className="flex flex-col gap-2 rounded-lg border border-outline-variant bg-surface-container p-4"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="label-caps text-on-surface-variant">{label}</span>
                    <StatusPill
                      status={score >= 90 ? "active" : score >= 70 ? "testing" : "triggered"}
                      label={score >= 90 ? "Clean" : score >= 70 ? "Minor" : "Violation"}
                      dot={false}
                    />
                  </div>
                  <span
                    className={cn(
                      "data-mono text-[20px] leading-none",
                      score >= 90 ? "text-secondary" : score >= 70 ? "text-primary" : "text-destructive",
                    )}
                  >
                    {score}%
                  </span>
                  <Progress value={score} />
                </div>
              ))}
            </div>

            <div className="grid gap-6 xl:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]">
              <Panel>
                <PanelHeader
                  title="Violations"
                  subtitle={
                    adherence.data.violations.length
                      ? `${adherence.data.violations.length} deviation(s) from the strategy definition`
                      : "No deviations detected on this trade"
                  }
                />
                {adherence.data.violations.length ? (
                  <ul className="mt-4 flex flex-col gap-3">
                    {adherence.data.violations.map((v) => (
                      <li
                        key={v.id}
                        className="rounded-lg border border-destructive/30 bg-destructive/5 px-4 py-3"
                      >
                        <div className="flex items-center justify-between gap-3">
                          <span className="text-[13px] font-medium text-on-surface">{v.type}</span>
                          <span className="data-mono shrink-0 text-[12px] text-destructive">
                            {v.rCost.toFixed(2)}R
                          </span>
                        </div>
                        <p className="mt-1 text-[12px] text-on-surface-variant">{v.explanation}</p>
                        <p className="label-caps mt-2 text-on-surface-variant">{v.category}</p>
                      </li>
                    ))}
                  </ul>
                ) : (
                  <p className="mt-4 text-[13px] text-on-surface-variant">
                    Every rule in the strategy definition was respected on this trade.
                  </p>
                )}
              </Panel>

              <Panel className="border-primary/30 bg-primary/5">
                <div className="flex items-center gap-2">
                  <Sparkles className="h-4 w-4 shrink-0 text-primary" />
                  <span className="label-caps text-primary">Adherence explanation</span>
                </div>
                <p className="mt-3 text-[13px] leading-relaxed text-on-surface-variant">
                  {adherence.data.aiExplanation}
                </p>
              </Panel>
            </div>
          </section>
        ) : null}

        <div className="grid gap-6 xl:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_minmax(0,1fr)]">
          <Panel>
            <PanelHeader title="Execution" />
            <div className="divide-y divide-outline-variant pt-2">
              <StatRow label="Entry" value={data.entry} />
              <StatRow label="Exit" value={data.exit} />
              <StatRow label="Position size" value={data.positionSize} />
              <StatRow label="Session" value={data.session} />
            </div>
            <p className="mt-4 text-[13px] leading-relaxed text-on-surface-variant">{data.notes}</p>
          </Panel>

          <Panel>
            <PanelHeader
              title="Rule adherence"
              subtitle={
                broken.length ? `${broken.length} rule(s) broken` : "Every rule followed on this trade"
              }
            />
            <div className="mt-4 flex items-center gap-3">
              <Progress value={data.adherenceScore} className="flex-1" />
              <span className="data-mono shrink-0 text-sm text-on-surface">{data.adherenceScore}%</span>
            </div>
            <ul className="mt-4 flex flex-col gap-2">
              {data.rulesFollowed.map((rule) => (
                <li key={rule.rule} className="grid grid-cols-[minmax(0,1fr)_auto] gap-3 text-[13px]">
                  <span className="min-w-0 text-on-surface-variant">{rule.rule}</span>
                  <span
                    className={cn(
                      "shrink-0 font-semibold",
                      rule.followed ? "text-secondary" : "text-destructive",
                    )}
                  >
                    {rule.followed ? "Followed" : "Broken"}
                  </span>
                </li>
              ))}
            </ul>
          </Panel>

          <div className="flex flex-col gap-6">
            <Panel className="border-primary/30 bg-primary/5">
              <div className="flex items-center gap-2">
                <Sparkles className="h-4 w-4 shrink-0 text-primary" />
                <span className="label-caps text-primary">Forta AI review</span>
              </div>
              <p className="mt-3 text-[13px] leading-relaxed text-on-surface-variant">{data.aiReview}</p>
            </Panel>
            <Panel>
              <PanelHeader title="Market context" />
              <p className="mt-3 text-[13px] leading-relaxed text-on-surface-variant">
                {data.marketConditions}
              </p>
              {data.strategyId ? (
                <Button asChild variant="outline" size="sm" className="mt-4 w-full">
                  <Link to="/strategies/$strategyId" params={{ strategyId: data.strategyId }}>
                    View strategy rules
                  </Link>
                </Button>
              ) : null}
            </Panel>
          </div>
        </div>
      </div>
    </AppShell>
  );
}
