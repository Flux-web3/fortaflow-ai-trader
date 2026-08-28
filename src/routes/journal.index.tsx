import { createFileRoute, Link } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { Plus, Sparkles, Upload } from "lucide-react";
import { AppShell } from "@/components/layout/AppShell";
import { Panel, PanelHeader } from "@/components/ui/panel";
import { MetricCard } from "@/components/ui/metric-card";
import { StatusPill } from "@/components/ui/status-pill";
import { Button } from "@/components/ui/button";
import { Progress } from "@/components/ui/progress";
import { journalService } from "@/lib/services";
import { currency, percent, rMultiple, shortDate } from "@/lib/format";
import { cn } from "@/lib/utils";
import { Skeleton } from "@/components/ui/skeleton";

export const Route = createFileRoute("/journal/")({
  head: () => ({
    meta: [
      { title: "Trade Journal — FortaFlow" },
      {
        name: "description",
        content:
          "Log every trade with rule adherence scoring, R-multiple, market context and a review of your execution measured against your own history.",
      },
      { property: "og:title", content: "Trade Journal — FortaFlow" },
      {
        property: "og:description",
        content: "Did you actually trade your strategy? The journal scores it.",
      },
    ],
  }),
  component: JournalPage,
});

const outcomes = ["all", "win", "loss", "breakeven"] as const;

function JournalPage() {
  const [outcome, setOutcome] = useState<(typeof outcomes)[number]>("all");
  const { data, isLoading } = useQuery({
    queryKey: ["journal", outcome],
    queryFn: () => journalService.list({ outcome }),
  });
  const { data: stats } = useQuery({
    queryKey: ["journal-stats"],
    queryFn: () => journalService.stats(),
  });
  const [openId, setOpenId] = useState<string | null>(null);

  return (
    <AppShell
      title="Trade Journal"
      action={
        <div className="flex gap-2">
          <Button asChild size="sm" variant="outline">
            <Link to="/journal/import">
              <Upload className="h-4 w-4" /> Import
            </Link>
          </Button>
          <Button asChild size="sm">
            <Link to="/journal/new">
              <Plus className="h-4 w-4" /> Log trade
            </Link>
          </Button>
        </div>
      }
    >
      <div className="flex flex-col gap-6">
        {stats ? (
          <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
            <MetricCard
              label="Net P&L"
              value={currency(stats.totalPnl, { sign: true })}
              tone={stats.totalPnl >= 0 ? "positive" : "negative"}
            />
            <MetricCard label="Win rate" value={percent(stats.winRate)} tone="accent" />
            <MetricCard
              label="Average R"
              value={rMultiple(stats.avgR)}
              tone={stats.avgR >= 0 ? "positive" : "negative"}
            />
            <MetricCard label="Logged trades" value={stats.trades} />
          </div>
        ) : null}

        <div className="flex gap-2 overflow-x-auto">
          {outcomes.map((o) => (
            <button
              key={o}
              onClick={() => setOutcome(o)}
              className={cn(
                "shrink-0 rounded-full border px-3 py-1.5 text-[12px] font-medium capitalize transition-colors",
                outcome === o
                  ? "border-primary bg-primary/15 text-primary"
                  : "border-outline-variant bg-surface-container text-on-surface-variant hover:text-on-surface",
              )}
            >
              {o}
            </button>
          ))}
        </div>

        {isLoading ? (
          <Skeleton className="h-72 rounded-lg" />
        ) : (
          <div className="flex flex-col gap-4">
            {(data ?? []).map((entry) => {
              const open = openId === entry.id;
              return (
                <Panel key={entry.id}>
                  <button
                    type="button"
                    onClick={() => setOpenId(open ? null : entry.id)}
                    className="grid w-full grid-cols-[minmax(0,1fr)_auto] items-center gap-4 text-left"
                  >
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="data-mono text-sm font-semibold text-on-surface">
                          {entry.instrument}
                        </span>
                        <span
                          className={cn(
                            "text-[11px] font-bold uppercase",
                            entry.direction === "long" ? "text-secondary" : "text-destructive",
                          )}
                        >
                          {entry.direction}
                        </span>
                        <StatusPill status={entry.outcome} />
                      </div>
                      <p className="mt-1 truncate text-[12px] text-on-surface-variant">
                        {shortDate(entry.date)} · {entry.session} session · {entry.strategyName}
                      </p>
                    </div>
                    <div className="shrink-0 text-right">
                      <p
                        className={cn(
                          "data-mono text-sm",
                          entry.pnl >= 0 ? "text-secondary" : "text-destructive",
                        )}
                      >
                        {currency(entry.pnl, { sign: true })}
                      </p>
                      <p className="data-mono text-[12px] text-on-surface-variant">
                        {rMultiple(entry.rMultiple)}
                      </p>
                    </div>
                  </button>

                  {open ? (
                    <div className="mt-5 grid gap-6 border-t border-outline-variant pt-5 lg:grid-cols-3">
                      <div>
                        <span className="label-caps text-on-surface-variant">Execution</span>
                        <dl className="mt-3 flex flex-col gap-2 text-[13px]">
                          {[
                            ["Entry", entry.entry],
                            ["Exit", entry.exit],
                            ["Size", entry.positionSize],
                            ["Risk", percent(entry.riskPct)],
                          ].map(([label, value]) => (
                            <div key={String(label)} className="flex justify-between gap-3">
                              <dt className="text-on-surface-variant">{label}</dt>
                              <dd className="data-mono text-on-surface">{value}</dd>
                            </div>
                          ))}
                        </dl>
                        <p className="mt-4 text-[13px] leading-relaxed text-on-surface-variant">
                          {entry.notes}
                        </p>
                      </div>

                      <div>
                        <span className="label-caps text-on-surface-variant">Rule adherence</span>
                        {entry.rulesFollowed.length === 0 ? (
                          // A trade brought in from a broker export has no checklist, so
                          // its stored score of 0 means "not recorded". Drawing that as an
                          // empty progress bar reading 0% asserts the opposite — that the
                          // trader broke every rule they had.
                          <p className="mt-3 text-[13px] text-on-surface-variant">
                            — no rule checklist on this trade, so there is no adherence score.
                          </p>
                        ) : (
                          <div className="mt-3 flex items-center gap-3">
                            <Progress value={entry.adherenceScore} className="flex-1" />
                            <span className="data-mono shrink-0 text-sm text-on-surface">
                              {entry.adherenceScore}%
                            </span>
                          </div>
                        )}
                        <ul className="mt-4 flex flex-col gap-2">
                          {entry.rulesFollowed.map((rule) => (
                            <li
                              key={rule.rule}
                              className="grid grid-cols-[minmax(0,1fr)_auto] gap-3 text-[13px]"
                            >
                              <span className="min-w-0 truncate text-on-surface-variant">
                                {rule.rule}
                              </span>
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
                      </div>

                      <div className="rounded-lg border border-primary/30 bg-primary/5 p-4">
                        <div className="flex items-center gap-2">
                          <Sparkles className="h-4 w-4 shrink-0 text-primary" />
                          {/*
                            Not "AI review", and matching the wording already used on the
                            trade detail page. reviewFor() in journalService is arithmetic:
                            it names the rules broken on this trade and compares the R of
                            rule-following against rule-breaking trades in this journal,
                            declining to quote a gap until both cohorts hold three trades.
                          */}
                          <span className="label-caps text-primary">Rule adherence review</span>
                        </div>
                        <p className="mt-3 text-[13px] leading-relaxed text-on-surface-variant">
                          {entry.aiReview}
                        </p>
                        <p className="mt-4 text-[12px] text-on-surface-variant">
                          <span className="label-caps block text-on-surface-variant">
                            Market context
                          </span>
                          {entry.marketConditions}
                        </p>
                        <Button asChild variant="outline" size="sm" className="mt-4 w-full">
                          <Link to="/journal/$entryId" params={{ entryId: entry.id }}>
                            Open full review
                          </Link>
                        </Button>
                      </div>
                    </div>
                  ) : null}
                </Panel>
              );
            })}
            {!data?.length ? (
              <Panel className="py-16 text-center">
                <h3 className="font-display text-lg font-semibold text-on-surface">
                  No trades logged
                </h3>
                <p className="mt-2 text-[13px] text-on-surface-variant">
                  Log a trade to start measuring how closely you follow your own strategies.
                </p>
                <Button asChild className="mt-6">
                  <Link to="/journal/new">Log a trade</Link>
                </Button>
              </Panel>
            ) : null}
          </div>
        )}
      </div>
    </AppShell>
  );
}
