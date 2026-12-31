import { createFileRoute, Link } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import { Fragment, useState } from "react";
import { ChevronDown, NotebookPen, Plus, SearchX, Upload } from "lucide-react";
import { AppShell } from "@/components/layout/AppShell";
import { EmptyState, Frame, StatStrip, type StatTone } from "@/components/ui/report";
import { StatusPill } from "@/components/ui/status-pill";
import { Button } from "@/components/ui/button";
import { Progress } from "@/components/ui/progress";
import { journalService } from "@/lib/services";
import { journalAttributionService } from "@/lib/services/journalAttributionService";
import { JOURNAL_ATTRIBUTION_UI_ENABLED } from "@/lib/journalAttribution/flag";

const attributionFilters = ["all", "attributed", "not attributed"] as const;
import { currency, percent, rMultiple, shortDate, toneFor } from "@/lib/format";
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

const signed = (v: number): StatTone => (v > 0 ? "positive" : v < 0 ? "negative" : "neutral");

/** "November 2026" for an ISO date — the ledger's group heading. */
function monthOf(iso: string): string {
  return new Intl.DateTimeFormat(undefined, { month: "long", year: "numeric" }).format(
    new Date(iso),
  );
}

/**
 * Ledger columns, shared by the header and every row so they line up. Below `md` the row
 * folds into two lines (trade + date on the left, P&L + R on the right) and the header is
 * hidden, rather than squeezing six columns into a phone.
 */
const ROW_GRID =
  "grid grid-cols-[minmax(0,1fr)_auto_1.25rem] items-center gap-x-4 md:grid-cols-[7rem_minmax(0,1.1fr)_minmax(0,1.4fr)_6rem_5rem_7rem_1.25rem]";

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
  // SPR-08, flag on only: which trades carry an exact-version attribution.
  const [attributionFilter, setAttributionFilter] =
    useState<(typeof attributionFilters)[number]>("all");
  const { data: attributionIndex, isError: attributionFailed } = useQuery({
    queryKey: ["journal-attribution-index"],
    queryFn: () => journalAttributionService.attributionIndex(),
    enabled: JOURNAL_ATTRIBUTION_UI_ENABLED,
  });
  // Until the index is loaded nobody knows which trades are attributed, so the filter shows
  // nothing rather than calling every trade "not attributed".
  const attributionUnknown =
    JOURNAL_ATTRIBUTION_UI_ENABLED && attributionFilter !== "all" && !attributionIndex;
  const shown = attributionUnknown
    ? []
    : JOURNAL_ATTRIBUTION_UI_ENABLED && attributionFilter !== "all"
      ? (data ?? []).filter((entry) => {
          const attributed = Boolean(attributionIndex?.get(entry.id)?.versionId);
          return attributionFilter === "attributed" ? attributed : !attributed;
        })
      : (data ?? []);

  // Grouped in the order the service returns (newest first); a month's figures are the
  // sum of the rows shown under it, so they follow the outcome filter.
  const groups: { month: string; entries: NonNullable<typeof data> }[] = [];
  for (const entry of shown) {
    const month = monthOf(entry.date);
    const last = groups[groups.length - 1];
    if (last && last.month === month) last.entries.push(entry);
    else groups.push({ month, entries: [entry] });
  }

  return (
    <AppShell
      title="Trade Journal"
      action={
        <div className="flex gap-2">
          <Button asChild size="sm" variant="outline">
            {/* Icon-only on a phone, where both labels would leave no room for the title. */}
            <Link to="/journal/import" aria-label="Import">
              <Upload className="h-4 w-4" />
              <span className="hidden sm:inline">Import</span>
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
          <StatStrip
            items={[
              {
                label: "Net P&L",
                value: currency(stats.totalPnl, { sign: true }),
                tone: signed(stats.totalPnl),
              },
              { label: "Win rate", value: percent(stats.winRate) },
              { label: "Average R", value: rMultiple(stats.avgR), tone: signed(stats.avgR) },
              { label: "Logged trades", value: String(stats.trades) },
            ]}
          />
        ) : null}

        <div
          className="flex w-fit max-w-full gap-0.5 overflow-x-auto rounded-md border border-outline-variant bg-surface-container-lowest p-0.5"
          role="group"
          aria-label="Filter by outcome"
        >
          {outcomes.map((o) => (
            <button
              key={o}
              type="button"
              onClick={() => setOutcome(o)}
              aria-pressed={outcome === o}
              className={cn(
                "shrink-0 rounded-[5px] px-3 py-1 type-meta capitalize transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                outcome === o
                  ? "bg-surface-raised font-semibold text-on-surface shadow-sm"
                  : "text-on-surface-variant hover:text-on-surface",
              )}
            >
              {o}
            </button>
          ))}
        </div>

        {JOURNAL_ATTRIBUTION_UI_ENABLED ? (
          <div
            className="flex w-fit max-w-full gap-0.5 overflow-x-auto rounded-md border border-outline-variant bg-surface-container-lowest p-0.5"
            role="group"
            aria-label="Filter by strategy-version attribution"
          >
            {attributionFilters.map((f) => (
              <button
                key={f}
                type="button"
                onClick={() => setAttributionFilter(f)}
                aria-pressed={attributionFilter === f}
                className={cn(
                  "shrink-0 rounded-[5px] px-3 py-1 type-meta capitalize transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                  attributionFilter === f
                    ? "bg-surface-raised font-semibold text-on-surface shadow-sm"
                    : "text-on-surface-variant hover:text-on-surface",
                )}
              >
                {f}
              </button>
            ))}
          </div>
        ) : null}

        {isLoading || (attributionUnknown && !attributionFailed) ? (
          <Skeleton className="h-72 rounded-lg" />
        ) : attributionUnknown ? (
          <EmptyState
            icon={<SearchX className="h-5 w-5" aria-hidden />}
            title="Attribution could not be loaded"
            action={
              <Button variant="outline" onClick={() => setAttributionFilter("all")}>
                Show all trades
              </Button>
            }
          />
        ) : !shown.length ? (
          outcome === "all" && attributionFilter === "all" ? (
            <EmptyState
              icon={<NotebookPen className="h-5 w-5" aria-hidden />}
              title="No trades logged"
              action={
                <>
                  <Button asChild>
                    <Link to="/journal/new">Log a trade</Link>
                  </Button>
                  <Button asChild variant="outline">
                    <Link to="/journal/import">Import a broker export</Link>
                  </Button>
                </>
              }
            >
              Log a trade to start measuring how closely you follow your own strategies.
            </EmptyState>
          ) : (
            <EmptyState
              icon={<SearchX className="h-5 w-5" aria-hidden />}
              title={
                attributionFilter === "all"
                  ? `No ${outcome} trades`
                  : `No ${outcome === "all" ? "" : `${outcome} `}trades ${attributionFilter === "attributed" ? "attributed to a version" : "without a version"}`
              }
              action={
                <Button
                  variant="outline"
                  onClick={() => {
                    setOutcome("all");
                    setAttributionFilter("all");
                  }}
                >
                  Show all trades
                </Button>
              }
            />
          )
        ) : (
          <Frame bodyClassName="p-0">
            <div
              aria-hidden
              className={cn(
                ROW_GRID,
                "hidden border-b border-outline-variant bg-surface-container-low px-4 py-2 md:grid",
              )}
            >
              {["Date", "Trade", "Session · strategy", "Adherence", "R", "P&L", ""].map((h, i) => (
                <span
                  key={i}
                  className={cn(
                    "label-caps text-on-surface-variant",
                    i >= 3 && i <= 5 && "text-right",
                  )}
                >
                  {h}
                </span>
              ))}
            </div>
            {groups.map((group) => {
              const monthPnl = group.entries.reduce((t, e) => t + e.pnl, 0);
              return (
                <section key={group.month} aria-label={group.month}>
                  <div className="flex items-baseline justify-between gap-3 border-b border-outline-variant bg-surface-container-lowest px-4 pb-2 pt-4">
                    <h3 className="type-value font-semibold text-on-surface">{group.month}</h3>
                    <p className="data-mono type-meta text-on-surface-variant">
                      {group.entries.length} {group.entries.length === 1 ? "trade" : "trades"} ·{" "}
                      <span className={toneFor(monthPnl)}>
                        {currency(monthPnl, { sign: true })}
                      </span>
                    </p>
                  </div>
                  <ul className="divide-y divide-outline-variant/70">
                    {group.entries.map((entry) => {
                      const open = openId === entry.id;
                      const panelId = `journal-entry-${entry.id}`;
                      const scored = entry.rulesFollowed.length > 0;
                      return (
                        <li key={entry.id}>
                          <button
                            type="button"
                            onClick={() => setOpenId(open ? null : entry.id)}
                            aria-expanded={open}
                            aria-controls={panelId}
                            className={cn(
                              ROW_GRID,
                              "w-full px-4 py-3 text-left transition-colors hover:bg-surface-container focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                              open && "bg-surface-container",
                            )}
                          >
                            <span className="hidden data-mono type-meta text-on-surface-variant md:block">
                              {shortDate(entry.date)}
                            </span>
                            <span className="min-w-0">
                              <span className="flex flex-wrap items-center gap-2">
                                <span className="data-mono type-value font-semibold text-on-surface">
                                  {entry.instrument}
                                </span>
                                <span
                                  className={cn(
                                    "label-caps",
                                    entry.direction === "long"
                                      ? "text-success"
                                      : "text-destructive",
                                  )}
                                >
                                  {entry.direction}
                                </span>
                                <StatusPill status={entry.outcome} />
                              </span>
                              <span className="mt-0.5 block truncate type-meta text-on-surface-variant md:hidden">
                                {shortDate(entry.date)} · {entry.session} · {entry.strategyName}
                              </span>
                            </span>
                            <span className="hidden min-w-0 truncate type-meta text-on-surface-variant md:block">
                              {entry.session} · {entry.strategyName}
                            </span>
                            <span className="hidden data-mono text-right type-meta text-on-surface-variant md:block">
                              {scored ? `${entry.adherenceScore}%` : "—"}
                            </span>
                            <span className="hidden data-mono text-right type-value text-on-surface-variant md:block">
                              {rMultiple(entry.rMultiple)}
                            </span>
                            <span className="text-right">
                              <span
                                className={cn(
                                  "data-mono block type-value font-semibold",
                                  toneFor(entry.pnl),
                                )}
                              >
                                {currency(entry.pnl, { sign: true })}
                              </span>
                              <span className="data-mono block type-meta text-on-surface-variant md:hidden">
                                {rMultiple(entry.rMultiple)}
                              </span>
                            </span>
                            <ChevronDown
                              aria-hidden
                              className={cn(
                                "h-4 w-4 text-on-surface-variant transition-transform",
                                open && "rotate-180",
                              )}
                            />
                          </button>

                          {open ? (
                            <div
                              id={panelId}
                              className="grid gap-6 border-t border-outline-variant/70 bg-surface-container-lowest px-4 py-5 lg:grid-cols-3"
                            >
                              <div>
                                <span className="label-caps text-on-surface-variant">
                                  Execution
                                </span>
                                <dl className="mt-3 flex flex-col gap-2 type-value">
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
                                {entry.notes ? (
                                  <p className="mt-4 type-value text-on-surface-variant">
                                    {entry.notes}
                                  </p>
                                ) : null}
                              </div>

                              <div>
                                <span className="label-caps text-on-surface-variant">
                                  Rule adherence
                                </span>
                                {!scored ? (
                                  // A trade brought in from a broker export has no checklist,
                                  // so its stored score of 0 means "not recorded". Drawing that
                                  // as an empty bar reading 0% asserts the opposite — that the
                                  // trader broke every rule they had.
                                  <p className="mt-3 type-value text-on-surface-variant">
                                    — no rule checklist on this trade, so there is no adherence
                                    score.
                                  </p>
                                ) : (
                                  <div className="mt-3 flex items-center gap-3">
                                    <Progress value={entry.adherenceScore} className="flex-1" />
                                    <span className="data-mono shrink-0 type-value text-on-surface">
                                      {entry.adherenceScore}%
                                    </span>
                                  </div>
                                )}
                                <ul className="mt-4 flex flex-col gap-2">
                                  {entry.rulesFollowed.map((rule) => (
                                    <li
                                      key={rule.rule}
                                      className="grid grid-cols-[minmax(0,1fr)_auto] gap-3 type-value"
                                    >
                                      <span className="min-w-0 truncate text-on-surface-variant">
                                        {rule.rule}
                                      </span>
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
                              </div>

                              {/*
                                Not "AI review", matching the trade detail page. reviewFor() in
                                journalService is arithmetic: it names the rules broken on this
                                trade and compares the R of rule-following against rule-breaking
                                trades in this journal, declining to quote a gap until both
                                cohorts hold three trades.
                              */}
                              <figure className="border-l-2 border-primary pl-4">
                                <figcaption className="label-caps text-primary">
                                  Rule adherence review
                                </figcaption>
                                <p className="mt-2 type-value text-on-surface-variant">
                                  {entry.aiReview}
                                </p>
                                {entry.marketConditions ? (
                                  <Fragment>
                                    <p className="label-caps mt-4 text-on-surface-variant">
                                      Market context
                                    </p>
                                    <p className="mt-1 type-meta text-on-surface-variant">
                                      {entry.marketConditions}
                                    </p>
                                  </Fragment>
                                ) : null}
                                <Button asChild variant="outline" size="sm" className="mt-4">
                                  <Link to="/journal/$entryId" params={{ entryId: entry.id }}>
                                    Open full review
                                  </Link>
                                </Button>
                              </figure>
                            </div>
                          ) : null}
                        </li>
                      );
                    })}
                  </ul>
                </section>
              );
            })}
          </Frame>
        )}
      </div>
    </AppShell>
  );
}
