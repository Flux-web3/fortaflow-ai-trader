import { useState } from "react";
import { Link } from "@tanstack/react-router";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Bell, Copy, Dna, Loader2, MoreVertical, Pencil, PlayCircle, Trash2 } from "lucide-react";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { strategyService } from "@/lib/services";
import {
  invalidateAfterStrategyChange,
  invalidateAfterStrategyDelete,
} from "@/lib/queryInvalidation";
import { cn } from "@/lib/utils";
import type { Strategy, StrategyStatus } from "@/lib/types";
import { toast } from "sonner";

/**
 * The four library states, in the order a strategy usually travels through them.
 *
 * Listed here rather than derived from the type so the menu has a stable order —
 * a union has no order, and "archived" belongs last whatever the declaration says.
 * The words match the filter chips on the library and the StatusPill, because a
 * trader who sets "Testing" here then filters by "Testing" should not have to work
 * out that they are the same thing.
 */
const STATUSES = ["active", "testing", "draft", "archived"] as const;

type Props = {
  strategy: Strategy;
  /**
   * Where the menu was opened from.
   *
   * Only decides whether "Open" and "Edit rules" are offered: both navigate to the
   * detail page, so from the detail page itself they would be links to here.
   */
  context: "library" | "detail";
  align?: "start" | "end";
  className?: string;
  /**
   * Called after the strategy is gone.
   *
   * The library wants nothing — the row leaves on its own when the list refetches.
   * The detail page has to navigate, because it is rendering a strategy that no
   * longer exists and its own query is about to resolve to undefined.
   */
  onDeleted?: () => void;
};

/**
 * Delete, duplicate, re-file and navigate, from one menu shared by every surface
 * that lists a strategy.
 *
 * Shared rather than written twice because the destructive half has to be identical
 * in both places. The list row, the grid card and the detail header all reach the
 * same `strategyService.remove`, and a confirmation that spelled the consequences
 * out accurately in one place and loosely in another would be worse than having
 * only one entry point.
 *
 * The mutations live here, not in the callers, for the same reason: the cache keys a
 * delete invalidates are a property of the delete, not of the screen it was started
 * from.
 */
export function StrategyActions({ strategy, context, align = "end", className, onDeleted }: Props) {
  const queryClient = useQueryClient();
  const [confirming, setConfirming] = useState(false);

  /**
   * `invalidateAfterStrategyChange` covers the lists and the dashboard; the detail
   * page's own key is a sibling of ["strategies"] rather than a child, so a prefix
   * match does not reach it. The strategy detail route already pairs the two the
   * same way when it saves a version.
   */
  async function refresh() {
    await invalidateAfterStrategyChange(queryClient);
    await queryClient.invalidateQueries({ queryKey: ["strategy", strategy.id] });
  }

  function report(error: unknown, fallback: string) {
    toast.error(error instanceof Error ? error.message : fallback);
  }

  const setStatus = useMutation({
    mutationFn: (status: StrategyStatus) => strategyService.setStatus(strategy.id, status),
    onSuccess: async (updated) => {
      toast.success(`Filed as ${updated.status}`);
      await refresh();
    },
    onError: (error) => report(error, "Could not change the status"),
  });

  const duplicate = useMutation({
    mutationFn: () => strategyService.duplicate(strategy.id),
    onSuccess: async (copy) => {
      // Deliberately no navigation. Duplicating is usually the first step of "try a
      // variation of this", and jumping to the copy would take the trader away from
      // the row they were working through. The toast names it so it can be found.
      toast.success(`Copied to "${copy.name}" as a draft`);
      await refresh();
    },
    onError: (error) => report(error, "Could not duplicate the strategy"),
  });

  const remove = useMutation({
    mutationFn: () => strategyService.remove(strategy.id),
    onSuccess: async () => {
      toast.success(`Deleted "${strategy.name}"`);
      setConfirming(false);
      await invalidateAfterStrategyDelete(queryClient, strategy.id);
      onDeleted?.();
    },
    onError: (error) => report(error, "Could not delete the strategy"),
  });

  const busy = setStatus.isPending || duplicate.isPending || remove.isPending;

  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger
          disabled={busy}
          className={cn(
            "inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-md border border-transparent text-on-surface-variant transition-colors",
            "hover:border-outline-variant hover:bg-surface-container-high hover:text-on-surface",
            "focus-visible:ring-1 focus-visible:ring-ring focus-visible:outline-none",
            "data-[state=open]:border-outline-variant data-[state=open]:bg-surface-container-high",
            "disabled:pointer-events-none disabled:opacity-50",
            className,
          )}
          // Named, not "More options". A library of twelve strategies renders twelve of
          // these, and an accessible name that does not say which row it belongs to
          // gives a screen reader twelve identical buttons.
          aria-label={`Actions for ${strategy.name}`}
        >
          {busy ? (
            <Loader2 className="h-4 w-4 animate-spin" aria-hidden />
          ) : (
            <MoreVertical className="h-4 w-4" aria-hidden />
          )}
        </DropdownMenuTrigger>

        <DropdownMenuContent align={align} className="w-56">
          {context === "library" ? (
            <>
              <DropdownMenuItem asChild>
                <Link to="/strategies/$strategyId" params={{ strategyId: strategy.id }}>
                  <Pencil className="h-4 w-4" /> Open and edit rules
                </Link>
              </DropdownMenuItem>
              <DropdownMenuSeparator />
            </>
          ) : null}

          <DropdownMenuItem asChild>
            <Link to="/backtests/new" search={{ strategyId: strategy.id }}>
              <PlayCircle className="h-4 w-4" /> Run a backtest
            </Link>
          </DropdownMenuItem>
          <DropdownMenuItem asChild>
            <Link to="/alerts/new" search={{ strategyId: strategy.id }}>
              <Bell className="h-4 w-4" /> Create an alert
            </Link>
          </DropdownMenuItem>
          <DropdownMenuItem asChild>
            <Link to="/strategies/$strategyId/dna" params={{ strategyId: strategy.id }}>
              <Dna className="h-4 w-4" /> Strategy DNA
            </Link>
          </DropdownMenuItem>

          <DropdownMenuSeparator />

          <DropdownMenuItem onSelect={() => duplicate.mutate()}>
            <Copy className="h-4 w-4" /> Duplicate as a draft
          </DropdownMenuItem>

          <DropdownMenuSeparator />

          {/*
            "Library status", not "Status", and the word is load-bearing. Nothing in
            the app branches on this value — it filters and sorts the library, colours
            the pill, and gets mentioned when the coach describes a strategy. Marking
            one active does not arm it, place an order or start evaluating alerts,
            because there is no evaluator. Calling the group what it actually governs
            is cheaper than a disclaimer and harder to misread.
          */}
          <DropdownMenuLabel className="label-caps text-on-surface-variant">
            Library status
          </DropdownMenuLabel>
          <DropdownMenuRadioGroup
            value={strategy.status}
            onValueChange={(next) => {
              // Found rather than cast, so a value Radix did not get from STATUSES
              // cannot reach the database as a status. Re-selecting the current one is
              // a no-op instead of a write that changes nothing.
              const status = STATUSES.find((candidate) => candidate === next);
              if (status && status !== strategy.status) setStatus.mutate(status);
            }}
          >
            {STATUSES.map((status) => (
              <DropdownMenuRadioItem key={status} value={status} className="capitalize">
                {status}
              </DropdownMenuRadioItem>
            ))}
          </DropdownMenuRadioGroup>

          <DropdownMenuSeparator />

          <DropdownMenuItem
            onSelect={() => setConfirming(true)}
            className="text-destructive focus:text-destructive"
          >
            <Trash2 className="h-4 w-4" /> Delete permanently
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>

      <AlertDialog
        open={confirming}
        onOpenChange={(next) => {
          // Same contract as ConnectorPanel and DisconnectDialog: the dialog will not
          // dismiss itself out from under a request that is still running.
          if (remove.isPending) return;
          if (!next) setConfirming(false);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete &ldquo;{strategy.name}&rdquo;?</AlertDialogTitle>
            {/*
              The cascade is spelled out because it is much larger than the row on
              screen and a trader has no way to know that. `backtests` cascades from
              `strategies` and `backtest_trades` cascades from `backtests`, so the
              measured history goes with the definition; `alerts` and `journal_entries`
              are `on delete set null`, so those survive and merely stop pointing
              anywhere. "Are you sure?" would not have answered the only question
              worth asking here, which is whether this destroys their results.
            */}
            <AlertDialogDescription>
              Its rules, its whole version history and every backtest you have run on it are deleted
              — including each trade inside those runs. Alerts and journal trades that referenced it
              are kept exactly as they are, but they stop pointing at a strategy. None of this can
              be undone. If you only want it out of the way, close this and file it as archived
              instead.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={remove.isPending}>Keep it</AlertDialogCancel>
            <AlertDialogAction
              disabled={remove.isPending}
              onClick={(event) => {
                // The request has to outlive the dialog's own dismissal, so this owns
                // both the mutation and when the dialog closes.
                event.preventDefault();
                remove.mutate();
              }}
              className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
            >
              {remove.isPending ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : null}
              Delete it and its backtests
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}
