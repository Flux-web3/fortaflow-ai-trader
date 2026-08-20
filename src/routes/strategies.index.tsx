import { createFileRoute, Link } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { Plus, Search } from "lucide-react";
import { AppShell } from "@/components/layout/AppShell";
import { Panel } from "@/components/ui/panel";
import { StatusPill } from "@/components/ui/status-pill";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { strategyService } from "@/lib/services";
import { percent, shortDate } from "@/lib/format";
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

function StrategyLibrary() {
  const [query, setQuery] = useState("");
  const [status, setStatus] = useState<(typeof filters)[number]>("all");
  const { data, isLoading } = useQuery({
    queryKey: ["strategies", query, status],
    queryFn: () => strategyService.list({ query, status }),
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
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Search strategies, tags or descriptions"
              className="pl-9"
            />
          </div>
          <div className="flex shrink-0 gap-2 overflow-x-auto">
            {filters.map((f) => (
              <button
                key={f}
                onClick={() => setStatus(f)}
                className={cn(
                  "shrink-0 rounded-full border px-3 py-1.5 text-[12px] font-medium capitalize transition-colors",
                  status === f
                    ? "border-primary bg-primary/15 text-primary"
                    : "border-outline-variant bg-surface-container text-on-surface-variant hover:text-on-surface",
                )}
              >
                {f}
              </button>
            ))}
          </div>
        </div>

        {isLoading ? (
          <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
            {Array.from({ length: 6 }).map((_, i) => (
              <Skeleton key={i} className="h-52 rounded-lg" />
            ))}
          </div>
        ) : data?.length ? (
          <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
            {data.map((strategy) => (
              <Link
                key={strategy.id}
                to="/strategies/$strategyId"
                params={{ strategyId: strategy.id }}
                className="group"
              >
                <Panel className="flex h-full flex-col transition-colors group-hover:border-primary/50">
                  <div className="grid grid-cols-[minmax(0,1fr)_auto] items-start gap-3">
                    <div className="min-w-0">
                      <h3 className="truncate font-display text-base font-semibold text-on-surface">
                        {strategy.name}
                      </h3>
                      <p className="data-mono mt-1 text-[12px] text-on-surface-variant">
                        {strategy.instruments.join(", ")} · {strategy.timeframe} · v
                        {strategy.version}
                      </p>
                    </div>
                    <StatusPill status={strategy.status} />
                  </div>

                  <p className="mt-3 line-clamp-2 text-[13px] text-on-surface-variant">
                    {strategy.description}
                  </p>

                  <div className="mt-4 grid grid-cols-3 gap-2 border-t border-outline-variant pt-4">
                    <div>
                      <p className="label-caps text-on-surface-variant">Win rate</p>
                      <p className="data-mono mt-1 text-sm text-on-surface">
                        {strategy.stats.trades ? percent(strategy.stats.winRate) : "—"}
                      </p>
                    </div>
                    <div>
                      <p className="label-caps text-on-surface-variant">PF</p>
                      <p className="data-mono mt-1 text-sm text-on-surface">
                        {strategy.stats.trades ? strategy.stats.profitFactor.toFixed(2) : "—"}
                      </p>
                    </div>
                    <div>
                      <p className="label-caps text-on-surface-variant">Net</p>
                      <p
                        className={cn(
                          "data-mono mt-1 text-sm",
                          strategy.stats.netReturnPct >= 0 ? "text-secondary" : "text-destructive",
                        )}
                      >
                        {strategy.stats.trades
                          ? percent(strategy.stats.netReturnPct, { sign: true })
                          : "—"}
                      </p>
                    </div>
                  </div>

                  <p className="mt-4 text-[11px] text-on-surface-variant">
                    Updated {shortDate(strategy.updatedAt)}
                  </p>
                </Panel>
              </Link>
            ))}
          </div>
        ) : (
          <Panel className="py-16 text-center">
            <h3 className="font-display text-lg font-semibold text-on-surface">
              No strategies found
            </h3>
            <p className="mt-2 text-[13px] text-on-surface-variant">
              Describe a setup in plain English and Forta AI will structure it for you.
            </p>
            <Button asChild className="mt-6">
              <Link to="/strategies/new">Build a strategy</Link>
            </Button>
          </Panel>
        )}
      </div>
    </AppShell>
  );
}
