import { Check } from "lucide-react";
import { StatusPill } from "@/components/ui/status-pill";
import { cn } from "@/lib/utils";
import type { PublicAccount } from "@/lib/types";

/**
 * Steps 6 and 7: the accounts one credential turned out to cover, and which of them
 * to sync.
 *
 * WHY THIS STEP EXISTS AT ALL RATHER THAN SYNCING EVERYTHING
 * One exchange key routinely covers spot, margin, several futures wallets and an
 * earn account; one MetaTrader grant can cover a live account and three demos. A
 * trader reviewing their funded account does not want six months of demo fills
 * mixed into their statistics, and every account synced is provider rate limit spent
 * and rows stored. Defaulting to all-selected and letting them deselect is the right
 * bias — most people do want all of it — but the choice has to be visible before the
 * backfill starts, because unpicking it afterwards means deleting data.
 *
 * `account.id` is our own row id and is what `sync({ accountId })` addresses.
 * `externalId` is shown, not sent: it is the number the trader recognises from their
 * platform, and a provider's external id is not unique across providers.
 */
export function AccountPicker({
  accounts,
  selected,
  onToggle,
  onSelectAll,
  disabled = false,
}: {
  accounts: PublicAccount[];
  selected: ReadonlySet<string>;
  onToggle: (accountId: string) => void;
  onSelectAll: (all: boolean) => void;
  disabled?: boolean;
}) {
  if (accounts.length === 0) {
    return (
      <p className="type-value text-on-surface-variant">
        Your credentials worked, but this provider reported no accounts on them. That usually means
        the key belongs to a sub-account with nothing enabled on it yet.
      </p>
    );
  }

  const allSelected = accounts.every((a) => selected.has(a.id));

  return (
    <div className="flex flex-col gap-3">
      <div className="flex items-center justify-between gap-3">
        <p className="type-meta text-on-surface-variant">
          {accounts.length === 1
            ? "One account found on these credentials."
            : `${accounts.length} accounts found on these credentials.`}{" "}
          {selected.size === 0
            ? "Choose at least one to sync."
            : `${selected.size} will be synced.`}
        </p>
        {accounts.length > 1 ? (
          <button
            type="button"
            disabled={disabled}
            onClick={() => onSelectAll(!allSelected)}
            className="-mr-2 inline-flex min-h-11 shrink-0 items-center rounded-md px-2 type-meta font-medium text-on-surface underline decoration-outline underline-offset-2 transition-colors hover:decoration-on-surface focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none disabled:opacity-50"
          >
            {allSelected ? "Clear all" : "Select all"}
          </button>
        ) : null}
      </div>

      <ul className="flex flex-col gap-2">
        {accounts.map((account) => (
          <li key={account.id}>
            <AccountOption
              account={account}
              checked={selected.has(account.id)}
              disabled={disabled}
              onToggle={onToggle}
            />
          </li>
        ))}
      </ul>
    </div>
  );
}

function AccountOption({
  account,
  checked,
  disabled,
  onToggle,
}: {
  account: PublicAccount;
  checked: boolean;
  disabled: boolean;
  onToggle: (accountId: string) => void;
}) {
  return (
    <button
      type="button"
      role="checkbox"
      aria-checked={checked}
      disabled={disabled}
      onClick={() => onToggle(account.id)}
      className={cn(
        "flex min-h-11 w-full items-center gap-3 rounded-lg border p-3 text-left transition-colors",
        "focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none",
        // The base surface is unconditional and one rung above the enclosing Panel, so the
        // checked branch can only override it, never delete it via twMerge.
        "bg-surface-container-high",
        checked
          ? // Solid brand border, one further rung of the ramp, and the label goes
            // semibold. `bg-primary/10` was about a 1.1:1 lift — the row barely changed on
            // select. Deliberately not bg-surface-raised: that is byte-identical to
            // container-high in dark, so a checked row would have matched an unchecked one.
            "border-primary bg-surface-container-highest"
          : "border-outline-variant hover:border-outline",
        disabled && "cursor-not-allowed opacity-60",
      )}
    >
      <span
        className={cn(
          "flex h-4 w-4 shrink-0 items-center justify-center rounded border",
          checked ? "border-primary bg-primary text-on-primary" : "border-outline",
        )}
      >
        {checked ? <Check className="h-3 w-3" aria-hidden /> : null}
      </span>

      <span className="min-w-0 flex-1">
        <span className="flex items-center gap-2">
          {/* Weight is the third carrier of the checked state, after the filled box and
              the border — so selection survives without colour vision (SC 1.4.1). */}
          <span
            className={cn(
              "truncate type-value text-on-surface",
              checked ? "font-semibold" : "font-medium",
            )}
          >
            {account.label}
          </span>
          {account.environment === "live" ? null : (
            <StatusPill
              status="paused"
              label={account.environment}
              dot={false}
              className="shrink-0"
            />
          )}
        </span>
        <span className="mt-0.5 block truncate type-meta text-on-surface-variant">
          {[
            account.segment.replace(/_/g, " "),
            account.externalId,
            account.currency ?? account.settleAsset,
            account.server,
          ]
            .filter(Boolean)
            .join(" · ")}
        </span>
      </span>
    </button>
  );
}
