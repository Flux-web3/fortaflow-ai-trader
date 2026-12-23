import { createFileRoute, Link } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import { AlertTriangle, CheckCircle2, FileQuestion } from "lucide-react";
import { AppShell } from "@/components/layout/AppShell";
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
import { Progress } from "@/components/ui/progress";
import { Skeleton } from "@/components/ui/skeleton";
import { adherenceService, journalService } from "@/lib/services";
import { currency, percent, rMultiple, shortDate } from "@/lib/format";
import { cn } from "@/lib/utils";
import { JOURNAL_ATTRIBUTION_UI_ENABLED } from "@/lib/journalAttribution/flag";
import { TradeAttributionSection } from "@/components/journal/attribution/TradeAttributionSection";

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
function scoreTone(score: number): StatTone {
  return score >= 90 ? "positive" : score >= 75 ? "warning" : "negative";
}

const signed = (v: number): StatTone => (v > 0 ? "positive" : v < 0 ? "negative" : "neutral");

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
        <EmptyState
          icon={<FileQuestion className="h-5 w-5" aria-hidden />}
          title="Trade not found"
          action={
            <Button asChild>
              <Link to="/journal">Back to journal</Link>
            </Button>
          }
        />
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
      <div className="flex flex-col gap-8">
        <PageHeader
          back={{ to: "/journal", label: "Back to journal" }}
          eyebrow="Trade review"
          title={
            <span className="inline-flex flex-wrap items-center gap-3">
              <span className="data-mono">{data.instrument}</span>
              <span
                className={cn(
                  "label-caps",
                  data.direction === "long" ? "text-success" : "text-destructive",
                )}
              >
                {data.direction}
              </span>
              <StatusPill status={data.outcome} />
            </span>
          }
          meta={
            <>
              <MetaItem>{shortDate(data.date)}</MetaItem>
              <MetaItem>{data.session} session</MetaItem>
              <MetaItem>{data.strategyName}</MetaItem>
            </>
          }
          actions={
            data.strategyId ? (
              <Button asChild variant="outline" size="sm">
                <Link to="/strategies/$strategyId" params={{ strategyId: data.strategyId }}>
                  View strategy rules
                </Link>
              </Button>
            ) : null
          }
        />

        <StatStrip
          items={[
            { label: "P&L", value: currency(data.pnl, { sign: true }), tone: signed(data.pnl) },
            { label: "R multiple", value: rMultiple(data.rMultiple), tone: signed(data.rMultiple) },
            { label: "Risk", value: percent(data.riskPct) },
            { label: "Rule adherence", value: `${overall}%`, tone: scoreTone(overall) },
          ]}
        />

        {/*
          Not "AI review". reviewFor() in journalService names which rules were broken on
          this trade and compares the R of rule-following against rule-breaking trades in
          this journal, refusing to quote the gap until both cohorts have at least three
          trades in them.
        */}
        {data.aiReview ? (
          <figure className="border-l-2 border-primary pl-4">
            <figcaption className="label-caps text-primary">Rule adherence review</figcaption>
            <p className="mt-2 max-w-4xl type-value text-on-surface">{data.aiReview}</p>
          </figure>
        ) : null}

        <div className="grid items-start gap-6 xl:grid-cols-3">
          <Frame title="Execution" bodyClassName="px-4 py-1">
            <FactList
              className="[&>div:last-child]:border-b-0"
              facts={[
                { label: "Entry", value: data.entry },
                { label: "Exit", value: data.exit },
                { label: "Position size", value: data.positionSize },
                { label: "Session", value: data.session, mono: false },
              ]}
            />
            {data.notes ? (
              <p className="border-t border-outline-variant/70 py-3 type-value text-on-surface-variant">
                {data.notes}
              </p>
            ) : null}
          </Frame>

          <Frame
            title="Rule checklist"
            meta={
              broken.length
                ? `${broken.length} rule(s) broken`
                : "Every rule followed on this trade"
            }
          >
            <div className="flex items-center gap-3">
              <Progress value={overall} className="flex-1" />
              <span className="data-mono shrink-0 type-value text-on-surface">{overall}%</span>
            </div>
            <ul className="mt-4 flex flex-col divide-y divide-outline-variant/70">
              {data.rulesFollowed.map((rule) => (
                <li
                  key={rule.rule}
                  className="grid grid-cols-[minmax(0,1fr)_auto] gap-3 py-2 type-value"
                >
                  <span className="min-w-0 text-on-surface-variant">{rule.rule}</span>
                  <span
                    className={cn(
                      "shrink-0 font-semibold",
                      rule.followed ? "text-success" : "text-destructive",
                    )}
                  >
                    {rule.followed ? "Followed" : "Broken"}
                  </span>
                </li>
              ))}
            </ul>
          </Frame>

          <Frame title="Market context">
            <p className="type-value text-on-surface-variant">
              {data.marketConditions || "No market context was recorded for this trade."}
            </p>
          </Frame>
        </div>

        {JOURNAL_ATTRIBUTION_UI_ENABLED ? <TradeAttributionSection entry={data} /> : null}

        <ReportSection
          id="adherence"
          title="Adherence breakdown"
          description="How this execution scored against each category of the plan."
          action={<StatusPill {...scorePill(overall)} />}
        >
          {adherenceLoading ? (
            <Skeleton className="h-48 rounded-lg" />
          ) : !adherence ? (
            <p className="type-value text-on-surface-variant">
              No adherence breakdown available for this trade.
            </p>
          ) : (
            <div className="flex flex-col gap-6">
              {/* A null score means the checklist had no rule in this category, so there
                  is nothing to score — a dash, not a zero and not a pass. */}
              <StatStrip
                columns={5}
                items={categories.map((c) => ({
                  label: c.label,
                  value: c.score === null ? "—" : `${c.score}%`,
                  tone: c.score === null ? "neutral" : scoreTone(c.score),
                  hint: c.score === null ? "no rule in this category" : scorePill(c.score).label,
                }))}
              />

              <div className="grid items-start gap-6 xl:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]">
                <Frame
                  title="Violations"
                  meta={adherence.violations.length ? `${adherence.violations.length}` : undefined}
                  bodyClassName="p-0"
                >
                  {adherence.violations.length ? (
                    <ul className="flex flex-col divide-y divide-outline-variant/70">
                      {adherence.violations.map((v) => (
                        <li
                          key={v.id}
                          className="relative py-3 pl-5 pr-4 before:absolute before:inset-y-2 before:left-0 before:w-[3px] before:rounded-r before:bg-destructive"
                        >
                          <div className="grid grid-cols-[minmax(0,1fr)_auto] items-start gap-3">
                            <div className="flex min-w-0 items-center gap-2">
                              <AlertTriangle
                                className="h-4 w-4 shrink-0 text-destructive"
                                aria-hidden
                              />
                              <span className="truncate type-value font-semibold text-on-surface">
                                {v.type}
                              </span>
                            </div>
                            <span className="data-mono shrink-0 type-value text-destructive">
                              {rMultiple(v.rCost)}
                            </span>
                          </div>
                          <p className="mt-1 type-meta text-on-surface-variant">
                            <span className="capitalize">{v.category}</span> · {v.rule}
                          </p>
                          <p className="mt-2 type-value text-on-surface-variant">{v.explanation}</p>
                        </li>
                      ))}
                    </ul>
                  ) : (
                    <p className="flex items-center gap-2 p-4 type-value text-on-surface-variant">
                      <CheckCircle2 className="h-4 w-4 shrink-0 text-success" aria-hidden />
                      No violations — this trade was executed by the book.
                    </p>
                  )}
                </Frame>

                <Callout title="Adherence read">{adherence.aiExplanation}</Callout>
              </div>
            </div>
          )}
        </ReportSection>
      </div>
    </AppShell>
  );
}
