import { createFileRoute, Link } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { Plus, RefreshCw, Search, TriangleAlert } from "lucide-react";
import { AppShell } from "@/components/layout/AppShell";
import { Panel } from "@/components/ui/panel";
import { StatusPill } from "@/components/ui/status-pill";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useDebouncedValue } from "@/hooks/use-debounced-value";
import { strategyService } from "@/lib/services";
import { count, percent, ratio, shortDate, toneFor } from "@/lib/format";
import { cn } from "@/lib/utils";
import { Skeleton } from "@/components/ui/skeleton";

export const Route = createFileRoute("/strategies/")({
  head: () => ({
    meta: [
      { title: "Strategy Library — FortaFlow" },
      {
        name: "description",
        content:
          "Browse every structured trading strategy with win rate, profit factor, expectancy and version history.",
      },
      { property: "og:title", content: "Strategy Library — FortaFlow" },
      {
        property: "og:description",
        content: "All your structured strategies, versioned and measured.",
      },
    ],
  }),
  component: StrategyLibrary,
});

const filters = ["all", "active", "testing", "draft", "archived"] as const;

/**
 * Below this many trades a card's three figures describe a sample, not a strategy.
 *
 * 30 is the floor `src/lib/backtest/summary.ts` and the backtest routes already use for
 * the same judgement, so the library agrees with the run pages a trader clicks through
 * to rather than presenting nine trades as settled and then hedging one screen later.
 */
const MEANINGFUL_SAMPLE = 30;

function StrategyLibrary() {
  const [query, setQuery] = useState("");
  const [status, setStatus] = useState<(typeof filters)[number]>("all");

  /*
   * The input stays controlled on `query` so typing is immediate; only the query
   * key trails it. 280ms is above the ~200ms gap between characters at a normal
   * typing speed — so a whole word costs one request instead of one per letter —
   * and below the ~400ms where the results feel detached from the keyboard.
   */
  const debouncedQuery = useDebouncedValue(query, 280);
  const filtered = debouncedQuery.trim() !== "" || status !== "all";
  const { data, isLoading, isError, error, refetch } = useQuery({
    queryKey: ["strategies", debouncedQuery, status],
    queryFn: () => strategyService.list({ query: debouncedQuery, status }),
  });

  return (
    <AppShell
      title="Strategy Library"
      action={
        <Button asChild size="sm">
          <Link to="/strategies/new">
            <Plus className="h-4 w-4" /> New
          </Link>
        </Button>
      }
    >
      <div className="flex flex-col gap-5">
        <div className="grid gap-3 md:grid-cols-[minmax(0,1fr)_auto] md:items-center">
          <div className="relative min-w-0">
            <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-on-surface-variant" />
            <Input
              type="search"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Search strategies, tags or descriptions"
              aria-label="Search strategies"
              className="pl-9"
            />
          </div>
          <div
            className="flex shrink-0 gap-2 overflow-x-auto"
            role="group"
            aria-label="Filter by status"
          >
            {filters.map((f) => (
              <button
                key={f}
                type="button"
                onClick={() => setStatus(f)}
                aria-pressed={status === f}
                className={cn(
                  "shrink-0 rounded-full border px-3 py-1.5 type-meta capitalize transition-colors",
                  status === f
                    ? // Selected reads as a raised, bordered chip rather than a tinted
                      // one: on this canvas an alpha wash is nearly invisible, and a
                      // coloured label would be the only signal — so weight and surface
                      // carry it, with aria-pressed carrying it for anyone not looking.
                      "border-outline bg-surface-raised font-semibold text-on-surface"
                    : "border-outline-variant bg-surface-container text-on-surface-variant hover:text-on-surface",
                )}
              >
                {f}
              </button>
            ))}
          </div>
        </div>

        {isLoading ? (
          <div
            className="grid gap-4 md:grid-cols-2 xl:grid-cols-3"
            role="status"
            aria-live="polite"
          >
            <span className="sr-only">Loading strategies…</span>
            {Array.from({ length: 6 }).map((_, i) => (
              <Skeleton key={i} className="h-52 rounded-lg" />
            ))}
          </div>
        ) : isError ? (
          <Panel className="py-16 text-center">
            <h3 className="type-section-title text-on-surface">
              Could not load your strategy library
            </h3>
            <p className="mx-auto mt-2 max-w-md type-value text-on-surface-variant">
              {error instanceof Error
                ? error.message
                : "The request for your strategies failed before it returned anything."}
            </p>
            <Button variant="outline" className="mt-6" onClick={() => void refetch()}>
              <RefreshCw className="h-4 w-4" /> Try again
            </Button>
          </Panel>
        ) : data?.length ? (
          <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
            {data.map((strategy) => (
              <Link
                key={strategy.id}
                to="/strategies/$strategyId"
                params={{ strategyId: strategy.id }}
                className="group"
              >
                {/* Hover lifts the border to the solid outline token, not a
                    half-alpha brand tint. Flat and architectural: the card gains
                    an edge, it does not light up. */}
                <Panel className="flex h-full flex-col transition-colors group-hover:border-outline">
                  <div className="grid grid-cols-[minmax(0,1fr)_auto] items-start gap-3">
                    <div className="min-w-0">
                      <h3 className="truncate type-section-title text-on-surface">
                        {strategy.name}
                      </h3>
                      <p className="data-mono mt-1 type-meta text-on-surface-variant">
                        {strategy.instruments.join(", ")} · {strategy.timeframe} · v
                        {strategy.version}
                      </p>
                    </div>
                    <StatusPill status={strategy.status} />
                  </div>

                  <p className="mt-3 line-clamp-2 type-value text-on-surface-variant">
                    {strategy.description}
                  </p>

                  <div className="mt-4 grid grid-cols-3 gap-2 border-t border-outline-variant pt-4">
                    <div>
                      <p className="label-caps text-on-surface-variant">Win rate</p>
                      <p className="data-mono mt-1 type-value text-on-surface">
                        {strategy.stats.trades ? percent(strategy.stats.winRate) : "—"}
                      </p>
                    </div>
                    <div>
                      <p className="label-caps text-on-surface-variant">PF</p>
                      <p className="data-mono mt-1 type-value text-on-surface">
                        {strategy.stats.trades ? ratio(strategy.stats.profitFactor) : "—"}
                      </p>
                    </div>
                    <div>
                      <p className="label-caps text-on-surface-variant">Net</p>
                      <p
                        className={cn(
                          "data-mono mt-1 type-value",
                          toneFor(strategy.stats.netReturnPct),
                        )}
                      >
                        {strategy.stats.trades
                          ? percent(strategy.stats.netReturnPct, { sign: true })
                          : "—"}
                      </p>
                    </div>
                  </div>

                  <p className="mt-4 type-meta text-on-surface-variant">
                    Updated {shortDate(strategy.updatedAt)}
                  </p>

                  {/*
                    The three figures above are arithmetic on however many trades the
                    strategy has, and the card gives no clue how many that is. A 78% win
                    rate over nine trades and one over four hundred render identically, so
                    the sample size is stated wherever it is too small to carry them —
                    beside the numbers, not one screen deeper. The icon is decorative; the
                    sentence is the whole signal, so colour is not doing this alone.
                  */}
                  {strategy.stats.trades > 0 && strategy.stats.trades < MEANINGFUL_SAMPLE ? (
                    <p className="mt-3 flex items-start gap-2 border-t border-outline-variant pt-3 type-meta text-warning">
                      <TriangleAlert className="mt-px h-3.5 w-3.5 shrink-0" aria-hidden />
                      <span>
                        {count(strategy.stats.trades)}{" "}
                        {strategy.stats.trades === 1 ? "trade" : "trades"} so far — under{" "}
                        {MEANINGFUL_SAMPLE} these figures describe the sample, not the rules.
                      </span>
                    </p>
                  ) : null}
                </Panel>
              </Link>
            ))}
          </div>
        ) : (
          /* Two different empty states behind one condition before now. "Build a
             strategy" is the right answer to an empty library and the wrong answer
             to a search that missed — the user has strategies, they just cannot see
             the one they typed, and the way out is to clear the filter. */
          <Panel className="py-16 text-center">
            {filtered ? (
              <>
                <h3 className="type-section-title text-on-surface">
                  Nothing matches those filters
                </h3>
                <p className="mx-auto mt-2 max-w-md type-value text-on-surface-variant">
                  No strategy matches
                  {debouncedQuery ? ` “${debouncedQuery}”` : ""}
                  {debouncedQuery && status !== "all" ? " with" : ""}
                  {status !== "all" ? ` status ${status}` : ""}.
                </p>
                <Button
                  variant="outline"
                  className="mt-6"
                  onClick={() => {
                    setQuery("");
                    setStatus("all");
                  }}
                >
                  Clear filters
                </Button>
              </>
            ) : (
              <>
                <h3 className="type-section-title text-on-surface">No strategies yet</h3>
                <p className="mt-2 type-value text-on-surface-variant">
                  Describe a setup in plain English and the conditions it recognises will be
                  structured for you.
                </p>
                <Button asChild className="mt-6">
                  <Link to="/strategies/new">Build a strategy</Link>
                </Button>
              </>
            )}
          </Panel>
        )}
      </div>
    </AppShell>
  );
}
