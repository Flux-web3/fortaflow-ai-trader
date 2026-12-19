import { createFileRoute, Link } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { LayoutGrid, Library, List, Plus, RefreshCw, Search, SearchX } from "lucide-react";
import { AppShell } from "@/components/layout/AppShell";
import { Callout, EmptyState, Frame } from "@/components/ui/report";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import {
  StrategyGridCard,
  StrategyListHeader,
  StrategyListRow,
} from "@/components/strategy/StrategyLibraryItem";
import { useDebouncedValue } from "@/hooks/use-debounced-value";
import { useStoredView } from "@/hooks/use-stored-view";
import { strategyService } from "@/lib/services";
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
 * The two ways to lay the library out, and which one a trader gets first.
 *
 * List is the default deliberately. A library is read by comparing — "which of these is
 * actually working" is answered by running an eye down the win-rate column — and a grid
 * makes that comparison jump around. The card view stays because it is genuinely better
 * for a small library being browsed rather than audited: it shows the description, which
 * a row cannot afford.
 *
 * The choice is remembered in a cookie rather than a URL parameter. A shared link to the
 * library should open in the layout the *recipient* prefers, not the sender's; the
 * filters are in state for the same reason and this follows them.
 */
const VIEWS = ["list", "grid"] as const;
type LibraryView = (typeof VIEWS)[number];

/**
 * Module-level so its identity is stable across renders — `useStoredView` takes this as
 * a dependency of the effect that reads the cookie, and an inline arrow would re-run it
 * on every render.
 */
function isLibraryView(value: string): value is LibraryView {
  return VIEWS.includes(value as LibraryView);
}

const VIEW_COOKIE = "fortaflow-strategy-view";

function StrategyLibrary() {
  const [query, setQuery] = useState("");
  const [status, setStatus] = useState<(typeof filters)[number]>("all");
  const { view, setView } = useStoredView<LibraryView>(VIEW_COOKIE, "list", isLibraryView);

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
          <div className="flex min-w-0 items-center gap-3">
            <div
              className="flex min-w-0 flex-1 gap-0.5 overflow-x-auto rounded-md border border-outline-variant bg-surface-container-lowest p-0.5"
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
                    "shrink-0 rounded-[5px] px-3 py-1 type-meta capitalize transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                    status === f
                      ? // Selected reads as a raised segment rather than a tinted one: on
                        // this canvas an alpha wash is nearly invisible, so weight and
                        // surface carry it, with aria-pressed for anyone not looking.
                        "bg-surface-raised font-semibold text-on-surface shadow-sm"
                      : "text-on-surface-variant hover:text-on-surface",
                  )}
                >
                  {f}
                </button>
              ))}
            </div>

            {/*
              `type="single"` with no `onValueChange` guard against "" would be a bug worth
              naming: a Radix single toggle group deselects when its active item is pressed
              again, and it reports that by emitting an empty string. Falling through would
              set the view to "" and render neither layout, so an empty value is treated as
              "they pressed the one already on" and ignored.

              A ToggleGroup rather than the filter chips' hand-rolled buttons because this
              is a genuine roving-tabindex radio group — one of two, always exactly one —
              and Radix supplies the arrow-key behaviour and `aria-pressed` that the chips
              above only approximate.
            */}
            <ToggleGroup
              type="single"
              value={view}
              onValueChange={(next) => {
                if (isLibraryView(next)) setView(next);
              }}
              variant="outline"
              size="sm"
              aria-label="Library layout"
              className="shrink-0 gap-0 rounded-md border border-outline-variant p-0.5"
            >
              <ToggleGroupItem value="list" aria-label="List view" className="border-0">
                <List className="h-4 w-4" aria-hidden />
              </ToggleGroupItem>
              <ToggleGroupItem value="grid" aria-label="Card view" className="border-0">
                <LayoutGrid className="h-4 w-4" aria-hidden />
              </ToggleGroupItem>
            </ToggleGroup>
          </div>
        </div>

        {isLoading ? (
          /*
            The placeholder follows the chosen view. A grid of tall cards standing in for
            what arrives as a list is not a loading state, it is a wrong answer that gets
            replaced — the layout visibly reflows the moment the data lands, which reads
            as a bug. Rows are `h-14` and cards `h-52` because those are roughly what the
            real things measure.
          */
          <div
            className={cn(
              view === "list" ? "flex flex-col gap-2" : "grid gap-4 md:grid-cols-2 xl:grid-cols-3",
            )}
            role="status"
            aria-live="polite"
          >
            <span className="sr-only">Loading strategies…</span>
            {Array.from({ length: 6 }).map((_, i) => (
              <Skeleton key={i} className={cn("rounded-lg", view === "list" ? "h-14" : "h-52")} />
            ))}
          </div>
        ) : isError ? (
          <Callout
            tone="danger"
            role="alert"
            title="Could not load your strategy library"
            action={
              <Button size="sm" variant="outline" onClick={() => void refetch()}>
                <RefreshCw className="h-3.5 w-3.5" /> Try again
              </Button>
            }
          >
            {error instanceof Error
              ? error.message
              : "The request for your strategies failed before it returned anything."}
          </Callout>
        ) : data?.length ? (
          view === "list" ? (
            /*
              `padded={false}` because the rows own their own padding: a row's hover
              highlight and its bottom rule both have to run the full width of the panel,
              and a panel that inset them would leave a gutter of un-highlighted surface
              on each side.
            */
            <Frame title="Strategies" meta={`${data.length} shown`} bodyClassName="p-0">
              <StrategyListHeader />
              {data.map((strategy) => (
                <StrategyListRow key={strategy.id} strategy={strategy} />
              ))}
            </Frame>
          ) : (
            <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
              {data.map((strategy) => (
                <StrategyGridCard key={strategy.id} strategy={strategy} />
              ))}
            </div>
          )
        ) : /* Two different empty states behind one condition before now. "Build a
             strategy" is the right answer to an empty library and the wrong answer
             to a search that missed — the user has strategies, they just cannot see
             the one they typed, and the way out is to clear the filter. */
        filtered ? (
          <EmptyState
            icon={<SearchX className="h-5 w-5" aria-hidden />}
            title="Nothing matches those filters"
            action={
              <Button
                variant="outline"
                onClick={() => {
                  setQuery("");
                  setStatus("all");
                }}
              >
                Clear filters
              </Button>
            }
          >
            No strategy matches
            {debouncedQuery ? ` “${debouncedQuery}”` : ""}
            {debouncedQuery && status !== "all" ? " with" : ""}
            {status !== "all" ? ` status ${status}` : ""}.
          </EmptyState>
        ) : (
          <EmptyState
            icon={<Library className="h-5 w-5" aria-hidden />}
            title="No strategies yet"
            action={
              <Button asChild>
                <Link to="/strategies/new">Build a strategy</Link>
              </Button>
            }
          >
            Build one visually, describe it in your own words, or import a Pine Script. Every route
            ends in an exact definition you review before it can be backtested.
          </EmptyState>
        )}
      </div>
    </AppShell>
  );
}
