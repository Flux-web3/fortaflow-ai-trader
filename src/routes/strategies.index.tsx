import { createFileRoute, Link } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { LayoutGrid, List, Plus, RefreshCw, Search } from "lucide-react";
import { AppShell } from "@/components/layout/AppShell";
import { Panel } from "@/components/ui/panel";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { StrategyGridCard, StrategyListRow } from "@/components/strategy/StrategyLibraryItem";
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
              className="flex min-w-0 flex-1 gap-2 overflow-x-auto"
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
          view === "list" ? (
            /*
              `padded={false}` because the rows own their own padding: a row's hover
              highlight and its bottom rule both have to run the full width of the panel,
              and a panel that inset them would leave a gutter of un-highlighted surface
              on each side.
            */
            <Panel padded={false} className="overflow-hidden">
              {data.map((strategy) => (
                <StrategyListRow key={strategy.id} strategy={strategy} />
              ))}
            </Panel>
          ) : (
            <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
              {data.map((strategy) => (
                <StrategyGridCard key={strategy.id} strategy={strategy} />
              ))}
            </div>
          )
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
