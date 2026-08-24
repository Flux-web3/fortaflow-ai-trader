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
      <p className="text-[13px] text-on-surface-variant">
        Your credentials worked, but this provider reported no accounts on them. That usually means
        the key belongs to a sub-account with nothing enabled on it yet.
      </p>
    );
  }

  const allSelected = accounts.every((a) => selected.has(a.id));

  return (
    <div className="flex flex-col gap-3">
      <div className="flex items-center justify-between gap-3">
        <p className="text-[12px] text-on-surface-variant">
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
            className="shrink-0 text-[12px] font-medium text-primary hover:underline disabled:opacity-50"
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
        "flex w-full items-center gap-3 rounded-lg border p-3 text-left transition-colors",
        checked
          ? "border-primary bg-primary/10"
          : "border-outline-variant bg-surface-container hover:border-outline",
        disabled && "cursor-not-allowed opacity-60",
      )}
    >
      <span
        className={cn(
          "flex h-4 w-4 shrink-0 items-center justify-center rounded border",
          checked ? "border-primary bg-primary text-on-primary" : "border-outline",
        )}
      >
        {checked ? <Check className="h-3 w-3" /> : null}
      </span>

      <span className="min-w-0 flex-1">
        <span className="flex items-center gap-2">
          <span className="truncate text-[13px] font-medium text-on-surface">{account.label}</span>
          {account.environment === "live" ? null : (
            <StatusPill
              status="paused"
              label={account.environment}
              dot={false}
              className="shrink-0"
            />
          )}
        </span>
        <span className="mt-0.5 block truncate text-[11px] text-on-surface-variant">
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
