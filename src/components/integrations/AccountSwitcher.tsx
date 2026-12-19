import { AlertTriangle, ChevronsUpDown, Loader2, Plus, Settings2, Wallet } from "lucide-react";
import { Link } from "@tanstack/react-router";
import { toast } from "sonner";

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
import { StatusPill, type StatusTone } from "@/components/ui/status-pill";
import { useActiveAccount, useSetActiveAccount, type ActiveAccount } from "./queries";
import { currency } from "@/lib/format";
import { cn } from "@/lib/utils";
import type { ConnectionStatus, PublicAccount } from "@/lib/types";

/**
 * Which connected account the dashboard's figures are about, and how to change it.
 *
 * WHY THIS EXISTS AS A CONTROL AND NOT A SETTINGS FIELD
 * One credential grant routinely produces several accounts — an exchange key covers
 * spot, margin, futures and earn; a MetaTrader password covers a live account and the
 * demos beside it — and the trader moves between them within a single sitting. A
 * setting is where you put a decision made once; this is a decision made repeatedly,
 * so it belongs next to the numbers it changes.
 *
 * WHY IT SHOWS A BALANCE AND NOT JUST A NAME
 * A switcher that only renamed a label would be a control with nothing behind it. The
 * figure under each option is that account's own last synced equity or balance, in its
 * own denomination, which is the thing that actually differs between a funded account
 * and a demo — and it makes the consequence of switching visible before the click
 * rather than after it.
 */

/** Connection status as the pill's tone vocabulary. */
const statusTone: Record<ConnectionStatus, { tone: StatusTone; label: string }> = {
  pending: { tone: "queued", label: "Setting up" },
  connected: { tone: "active", label: "Connected" },
  syncing: { tone: "running", label: "Syncing" },
  error: { tone: "failed", label: "Needs attention" },
  disconnected: { tone: "paused", label: "Disconnected" },
};

/**
 * The account's last synced figure, in its own currency.
 *
 * Equity first, then the settlement-asset balance, because equity includes open
 * positions and is therefore the number a trader would recognise as "what the account
 * is worth right now". A cash balance is the honest fallback for a spot account that
 * has no concept of equity.
 *
 * Returns null rather than a zero when nothing was recorded. "$0.00" is a claim that
 * the account is empty, which is a different statement from "the sync has not run
 * yet", and the two must not render the same.
 */
function accountValue(account: PublicAccount): string | null {
  const denomination = account.currency ?? account.settleAsset;
  const code = denomination ? { code: denomination } : {};

  if (typeof account.equity === "number" && Number.isFinite(account.equity)) {
    return currency(account.equity, code);
  }

  const settled = denomination
    ? account.balances?.find((b) => b.asset.toUpperCase() === denomination.toUpperCase())
    : undefined;
  if (settled) return currency(settled.total, code);

  return null;
}

/** Provider · segment · environment, which is what distinguishes one option from the next. */
function accountSubtitle({ account, connection }: ActiveAccount): string {
  return [
    connection.providerName,
    account.segment.replace(/_/g, " "),
    account.environment === "live" ? null : account.environment,
  ]
    .filter(Boolean)
    .join(" · ");
}

/**
 * The escape-hatch action both fallback states carry — "Try again" on a failed read,
 * "Connect an account" on an empty one.
 *
 * Purple is fills, strokes and the mark now, so these are neutral and semibold. The
 * underline is painted at rest rather than on hover only: both sit at the end of a row of
 * grey explanatory copy, where weight alone does not read as something you can press
 * (SC 1.4.1). min-h-11 gives the 44px touch target (SC 2.5.8) that px-1 py-1 did not.
 */
const inlineAction =
  "inline-flex min-h-11 shrink-0 items-center rounded-md px-2 type-value font-medium text-on-surface underline decoration-outline underline-offset-2 transition-colors hover:decoration-on-surface focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none";

export function AccountSwitcher({ className }: { className?: string }) {
  const { active, options, isFallback, isPending, isError, error, refetch } = useActiveAccount();
  const setActive = useSetActiveAccount();

  if (isPending) {
    return (
      <div
        className={cn(
          "flex h-[58px] items-center gap-2.5 rounded-lg border border-outline-variant bg-surface-container px-4",
          className,
        )}
        // A control that is about to appear, announced rather than silently popping in.
        role="status"
        aria-live="polite"
      >
        <Loader2 className="h-4 w-4 shrink-0 animate-spin text-on-surface-variant" />
        <span className="type-value text-on-surface-variant">Loading your accounts…</span>
      </div>
    );
  }

  /*
   * A failed read is not an empty list, and rendering it as one would tell the trader
   * they have no broker connected when they may well have several. The retry is here
   * rather than a page reload because only these two queries failed.
   */
  if (isError) {
    return (
      <div
        className={cn(
          // Solid border, and the existing bg-surface-container stays as-is: this element
          // already has a real surface step, so the only defect was the /40 alpha failing
          // SC 1.4.11. A second step here would have been wrong.
          "flex flex-wrap items-center gap-x-3 gap-y-2 rounded-lg border border-destructive bg-surface-container px-4 py-3",
          className,
        )}
        role="alert"
      >
        <AlertTriangle className="h-4 w-4 shrink-0 text-destructive" aria-hidden />
        <div className="min-w-0 flex-1">
          <p className="type-value font-medium text-on-surface">Could not load your accounts</p>
          <p className="type-meta text-on-surface-variant">
            {error?.message ?? "The connections list did not come back."} Everything below is still
            your own logged history.
          </p>
        </div>
        <button type="button" onClick={refetch} className={inlineAction}>
          Try again
        </button>
      </div>
    );
  }

  /*
   * Nothing connected. Deliberately not a disabled switcher: an empty menu is a
   * control that does nothing, and the useful thing to say here is what connecting
   * would add and that the app works without it — onboarding lets this step be
   * skipped, so this is a state the product invites people into.
   */
  if (active === null) {
    return (
      <div
        className={cn(
          "flex flex-wrap items-center gap-x-4 gap-y-2 rounded-lg border border-outline-variant bg-surface-container px-4 py-3",
          className,
        )}
      >
        <Wallet className="h-4 w-4 shrink-0 text-on-surface-variant" />
        <div className="min-w-0 flex-1">
          <p className="type-value font-medium text-on-surface">No broker account connected</p>
          <p className="type-meta text-on-surface-variant">
            Connect one to measure these figures against a real balance. Strategies, backtests and
            the journal work without it.
          </p>
        </div>
        <Link to="/accounts/connect" className={inlineAction}>
          Connect an account
        </Link>
      </div>
    );
  }

  const status = statusTone[active.connection.status];
  const value = accountValue(active.account);

  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        className={cn(
          "group flex w-full items-center gap-3 rounded-lg border border-outline-variant bg-surface-container px-4 py-3 text-left transition-colors",
          "hover:border-outline focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none",
          "data-[state=open]:border-primary",
          className,
        )}
        // The trigger's visible text is a value, not a description of the control, so
        // the accessible name has to supply the latter.
        aria-label={`Active account: ${active.account.label}. Change account`}
      >
        <span className="min-w-0 flex-1">
          <span className="flex items-center gap-2">
            <span className="label-caps text-on-surface-variant">Active account</span>
            <StatusPill status={status.tone} label={status.label} className="shrink-0" />
            {/* Says outright that nothing was chosen, rather than presenting a default
                as though the trader had picked it. */}
            {isFallback && options.length > 1 ? (
              <span className="hidden type-meta text-on-surface-variant sm:inline">
                (first of {options.length})
              </span>
            ) : null}
          </span>
          <span className="mt-1 flex flex-wrap items-baseline gap-x-2.5 gap-y-0.5">
            <span className="truncate type-section-title text-on-surface">
              {active.account.label}
            </span>
            {value ? (
              <span className="data-mono shrink-0 type-value text-on-surface-variant">{value}</span>
            ) : (
              <span className="type-meta text-on-surface-variant">Not synced yet</span>
            )}
          </span>
          <span className="mt-0.5 block truncate type-meta text-on-surface-variant">
            {accountSubtitle(active)}
          </span>
        </span>
        <ChevronsUpDown
          className="h-4 w-4 shrink-0 text-on-surface-variant transition-colors group-hover:text-on-surface"
          aria-hidden
        />
      </DropdownMenuTrigger>

      <DropdownMenuContent
        align="start"
        // Matches the trigger so the open menu reads as the same object widening, and
        // so a long account label is not re-truncated at a narrower width.
        className="w-[var(--radix-dropdown-menu-trigger-width)] min-w-[18rem]"
      >
        <DropdownMenuLabel className="type-meta font-normal text-on-surface-variant">
          {options.length === 1
            ? "One account connected"
            : `${options.length} accounts across your connections`}
        </DropdownMenuLabel>
        <DropdownMenuSeparator />

        <DropdownMenuRadioGroup
          value={active.account.id}
          onValueChange={(accountId) => {
            if (accountId === active.account.id) return;
            setActive.mutate(accountId, {
              onError: (mutationError) =>
                toast.error(
                  mutationError instanceof Error
                    ? mutationError.message
                    : "Could not switch accounts.",
                ),
            });
          }}
        >
          {options.map((option) => {
            const optionValue = accountValue(option.account);
            return (
              <DropdownMenuRadioItem
                key={option.account.id}
                value={option.account.id}
                className="items-start py-2"
              >
                <span className="min-w-0 flex-1">
                  <span className="flex items-baseline justify-between gap-3">
                    <span className="truncate type-value font-medium text-on-surface">
                      {option.account.label}
                    </span>
                    <span className="data-mono shrink-0 type-meta text-on-surface-variant">
                      {optionValue ?? "—"}
                    </span>
                  </span>
                  <span className="mt-0.5 block truncate type-meta text-on-surface-variant">
                    {accountSubtitle(option)}
                  </span>
                </span>
              </DropdownMenuRadioItem>
            );
          })}
        </DropdownMenuRadioGroup>

        <DropdownMenuSeparator />
        {/* Manage and connect, both from here: "switch between accounts" and "do
            something about my accounts" are the same intent arriving a second apart,
            and sending the trader hunting through the nav for the second one is the
            friction this menu exists to remove. */}
        <DropdownMenuItem asChild>
          <Link to="/accounts" className="cursor-pointer">
            <Settings2 className="h-4 w-4" />
            Manage connections
          </Link>
        </DropdownMenuItem>
        <DropdownMenuItem asChild>
          <Link to="/accounts/connect" className="cursor-pointer">
            <Plus className="h-4 w-4" />
            Connect another account
          </Link>
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
