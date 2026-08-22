import { createFileRoute, Link } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import { AlertTriangle, ArrowLeft, CheckCircle2, Sparkles } from "lucide-react";
import { AppShell } from "@/components/layout/AppShell";
import { Panel, PanelHeader } from "@/components/ui/panel";
import { MetricCard, StatRow } from "@/components/ui/metric-card";
import { StatusPill, type StatusTone } from "@/components/ui/status-pill";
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
      {
        property: "og:description",
        content: "How closely did you follow your own strategy on this trade?",
      },
    ],
  }),
  component: TradeReview,
});

/** Shared banding for every adherence score on this page: 90+ strong, 75+ fair, below that weak. */
function scoreTone(score: number): "positive" | "accent" | "negative" {
  return score >= 90 ? "positive" : score >= 75 ? "accent" : "negative";
}

function scorePill(score: number): { status: StatusTone; label: string } {
  if (score >= 90) return { status: "active", label: "Strong" };
  if (score >= 75) return { status: "testing", label: "Fair" };
  return { status: "failed", label: "Weak" };
}

function TradeReview() {
  const { entryId } = Route.useParams();
  const { data, isLoading } = useQuery({
    queryKey: ["journal-entry", entryId],
    queryFn: () => journalService.get(entryId),
  });
  const { data: adherence, isLoading: adherenceLoading } = useQuery({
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
  const overall = adherence?.overallScore ?? data.adherenceScore;
  const categories = adherence
    ? [
        { label: "Entry timing", score: adherence.entryScore },
        { label: "Risk", score: adherence.riskScore },
        { label: "Exit", score: adherence.exitScore },
        { label: "Session", score: adherence.sessionScore },
        { label: "Condition", score: adherence.conditionScore },
      ]
    : [];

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
          <MetricCard label="Rule adherence" value={`${overall}%`} tone={scoreTone(overall)} />
        </div>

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
              title="Rule checklist"
              subtitle={
                broken.length
                  ? `${broken.length} rule(s) broken`
                  : "Every rule followed on this trade"
              }
            />
            <div className="mt-4 flex items-center gap-3">
              <Progress value={overall} className="flex-1" />
              <span className="data-mono shrink-0 text-sm text-on-surface">{overall}%</span>
            </div>
            <ul className="mt-4 flex flex-col gap-2">
              {data.rulesFollowed.map((rule) => (
                <li
                  key={rule.rule}
                  className="grid grid-cols-[minmax(0,1fr)_auto] gap-3 text-[13px]"
                >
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
                {/*
                  Not "AI review". reviewFor() in journalService names which rules were
                  broken on this trade and compares the R of rule-following against
                  rule-breaking trades in this journal, refusing to quote the gap until
                  both cohorts have at least three trades in them.
                */}
                <span className="label-caps text-primary">Rule adherence review</span>
              </div>
              <p className="mt-3 text-[13px] leading-relaxed text-on-surface-variant">
                {data.aiReview}
              </p>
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

        <Panel>
          <PanelHeader
            title="Adherence breakdown"
            subtitle="How this execution scored against each category of the plan"
            action={<StatusPill {...scorePill(overall)} />}
          />

          {adherenceLoading ? (
            <Skeleton className="mt-5 h-48 rounded-lg" />
          ) : !adherence ? (
            <p className="mt-5 text-[13px] text-on-surface-variant">
              No adherence breakdown available for this trade.
            </p>
          ) : (
            <div className="flex flex-col gap-6 pt-5">
              <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-5">
                {categories.map((c) => (
                  <MetricCard
                    key={c.label}
                    label={c.label}
                    // A null score means the checklist had no rule in this category, so
                    // there is nothing to score — a dash, not a zero and not a pass.
                    value={c.score === null ? "—" : `${c.score}%`}
                    tone={c.score === null ? "neutral" : scoreTone(c.score)}
                    hint={
                      c.score === null ? undefined : (
                        <StatusPill {...scorePill(c.score)} dot={false} />
                      )
                    }
                  />
                ))}
              </div>

              <div className="grid gap-6 xl:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]">
                <div className="min-w-0">
                  <span className="label-caps text-on-surface-variant">
                    {adherence.violations.length
                      ? `Violations (${adherence.violations.length})`
                      : "Violations"}
                  </span>
                  {adherence.violations.length ? (
                    <ul className="mt-3 flex flex-col gap-3">
                      {adherence.violations.map((v) => (
                        <li
                          key={v.id}
                          className="rounded-lg border border-destructive/30 bg-destructive/5 p-4"
                        >
                          <div className="grid grid-cols-[minmax(0,1fr)_auto] items-start gap-3">
                            <div className="flex min-w-0 items-center gap-2">
                              <AlertTriangle className="h-4 w-4 shrink-0 text-destructive" />
                              <span className="truncate text-[13px] font-semibold text-on-surface">
                                {v.type}
                              </span>
                            </div>
                            <span className="data-mono shrink-0 text-[13px] text-destructive">
                              {rMultiple(v.rCost)}
                            </span>
                          </div>
                          <p className="mt-2 text-[12px] text-on-surface-variant">
                            <span className="capitalize">{v.category}</span> · {v.rule}
                          </p>
                          <p className="mt-3 text-[13px] leading-relaxed text-on-surface-variant">
                            {v.explanation}
                          </p>
                        </li>
                      ))}
                    </ul>
                  ) : (
                    <div className="mt-3 flex items-center gap-2 rounded-lg border border-secondary/30 bg-secondary/5 p-4">
                      <CheckCircle2 className="h-4 w-4 shrink-0 text-secondary" />
                      <span className="text-[13px] text-on-surface-variant">
                        No violations — this trade was executed by the book.
                      </span>
                    </div>
                  )}
                </div>

                <div className="rounded-lg border border-primary/30 bg-primary/5 p-4">
                  <div className="flex items-center gap-2">
                    <Sparkles className="h-4 w-4 shrink-0 text-primary" />
                    <span className="label-caps text-primary">Adherence read</span>
                  </div>
                  <p className="mt-3 text-[13px] leading-relaxed text-on-surface-variant">
                    {adherence.aiExplanation}
                  </p>
                </div>
              </div>
            </div>
          )}
        </Panel>
      </div>
    </AppShell>
  );
}
