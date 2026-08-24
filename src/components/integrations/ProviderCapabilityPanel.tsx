import { CalendarClock, Check, Info, Minus } from "lucide-react";
import { SectionLabel } from "@/components/ui/panel";
import { capabilityDescriptions, capabilityLabels, historyHorizonLabel } from "@/lib/services";
import type { ProviderCapability, PublicDescriptor } from "@/lib/types";

/**
 * Step 3: what this provider supports, and what FortaFlow will read from it.
 *
 * WHY THIS IS GENERATED FROM `capabilities` AND CONTAINS NO PROVIDER NAMES
 * There is not a single `if (providerId === ...)` in this file, and there must never
 * be one. A capability list is a promise the adapter made; prose written per provider
 * is a promise a frontend developer remembered to make. Adding a seventh exchange
 * should change no code here at all, and the day one of them loses an endpoint the
 * copy stops claiming it the moment the descriptor does.
 *
 * WHY THE ABSENT CAPABILITIES ARE LISTED TOO
 * A trader connecting for tax or review purposes needs to know what will *not* arrive
 * before they build a month of work on it. "Funding payments: this provider does not
 * serve them" is a five-second disappointment now and a ruined reconciliation later.
 */

/** The datasets worth naming on this panel, in reading order. Asset classes are elsewhere. */
const READABLE: ProviderCapability[] = [
  "executions",
  "orders",
  "openOrders",
  "positions",
  "balances",
  "transactions",
  "deposits",
  "withdrawals",
  "fundingPayments",
];

export function ProviderCapabilityPanel({ provider }: { provider: PublicDescriptor }) {
  const supported = READABLE.filter((c) => provider.capabilities.includes(c));
  const missing = READABLE.filter((c) => !provider.capabilities.includes(c));
  const backfills = provider.capabilities.includes("historicalBackfill");

  return (
    <div className="flex flex-col gap-4">
      <div className="flex items-start gap-2.5 rounded-lg border border-outline-variant bg-surface-container-high p-3.5">
        <CalendarClock className="mt-0.5 h-4 w-4 shrink-0 text-on-surface-variant" />
        <div className="min-w-0">
          <p className="text-[12px] font-semibold text-on-surface">
            History: {historyHorizonLabel(provider.historyHorizonDays)}
          </p>
          <p className="mt-0.5 text-[11px] leading-relaxed text-on-surface-variant">
            {backfills
              ? "FortaFlow backfills that history once, then only reads what is new."
              : "This provider does not serve past history, so FortaFlow records your trading from the moment you connect onwards."}
          </p>
        </div>
      </div>

      <div>
        <SectionLabel>What FortaFlow will read</SectionLabel>
        <ul className="mt-2 flex flex-col gap-2">
          {supported.map((capability) => (
            <li key={capability} className="flex items-start gap-2.5">
              <Check className="mt-0.5 h-3.5 w-3.5 shrink-0 text-secondary" />
              <div className="min-w-0">
                <p className="text-[12px] font-medium text-on-surface">
                  {capabilityLabels[capability]}
                </p>
                <p className="text-[11px] leading-relaxed text-on-surface-variant">
                  {capabilityDescriptions[capability]}
                </p>
              </div>
            </li>
          ))}
          {supported.length === 0 ? (
            <li className="text-[12px] text-on-surface-variant">
              This provider has not declared any readable datasets, which is a configuration problem
              on our side rather than something you can fix.
            </li>
          ) : null}
        </ul>
      </div>

      {missing.length > 0 ? (
        <div>
          <SectionLabel>What it cannot give us</SectionLabel>
          <ul className="mt-2 flex flex-wrap gap-x-4 gap-y-1.5">
            {missing.map((capability) => (
              <li
                key={capability}
                className="flex items-center gap-1.5 text-[11px] text-on-surface-variant"
              >
                <Minus className="h-3 w-3 shrink-0" />
                {capabilityLabels[capability]}
              </li>
            ))}
          </ul>
          <p className="mt-2 text-[11px] leading-relaxed text-on-surface-variant">
            Not a fault — these are endpoints {provider.name} does not offer, so no sync can produce
            them.
          </p>
        </div>
      ) : null}

      {provider.notes ? (
        <div className="flex items-start gap-2.5 rounded-lg border border-outline-variant p-3.5">
          <Info className="mt-0.5 h-4 w-4 shrink-0 text-on-surface-variant" />
          <p className="text-[11px] leading-relaxed text-on-surface-variant">{provider.notes}</p>
        </div>
      ) : null}
    </div>
  );
}
