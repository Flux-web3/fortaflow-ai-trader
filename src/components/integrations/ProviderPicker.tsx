import { Building2, Landmark } from "lucide-react";
import { StatusPill } from "@/components/ui/status-pill";
import { capabilityLabels } from "@/lib/services";
import { cn } from "@/lib/utils";
import type { ProviderCapability, PublicDescriptor } from "@/lib/types";

/**
 * Step 2 of the connection flow: choose a provider.
 *
 * WHY UNCONFIGURED PROVIDERS ARE SHOWN AND NOT HIDDEN
 * `configured: false` means this deployment has no server-side secret for the
 * provider, so any credential the trader typed would fail. Hiding those makes our
 * missing configuration look like the provider being unsupported, and the trader
 * emails support asking us to build something we already built. Letting them submit
 * makes our problem look like their typo. Shown, disabled, with the reason.
 */

/** The asset-class capabilities, in the order a trader thinks about them. */
const SEGMENTS: ProviderCapability[] = ["spot", "margin", "futures", "options", "forex", "cfd"];

export function ProviderPicker({
  providers,
  selectedId,
  onSelect,
}: {
  providers: PublicDescriptor[];
  selectedId: string | null;
  onSelect: (provider: PublicDescriptor) => void;
}) {
  if (providers.length === 0) {
    return (
      <p className="text-[13px] text-on-surface-variant">
        This deployment has no exchange or broker integrations configured yet.
      </p>
    );
  }

  return (
    <ul className="grid gap-2.5 sm:grid-cols-2">
      {providers.map((provider) => (
        <li key={provider.id}>
          <ProviderOption
            provider={provider}
            selected={provider.id === selectedId}
            onSelect={onSelect}
          />
        </li>
      ))}
    </ul>
  );
}

function ProviderOption({
  provider,
  selected,
  onSelect,
}: {
  provider: PublicDescriptor;
  selected: boolean;
  onSelect: (provider: PublicDescriptor) => void;
}) {
  const segments = SEGMENTS.filter((c) => provider.capabilities.includes(c));
  const Icon = provider.kind === "exchange" ? Building2 : Landmark;

  return (
    <button
      type="button"
      disabled={!provider.configured}
      aria-pressed={selected}
      onClick={() => onSelect(provider)}
      className={cn(
        "w-full rounded-lg border p-3.5 text-left transition-colors",
        selected
          ? "border-primary bg-primary/10"
          : "border-outline-variant bg-surface-container hover:border-outline",
        !provider.configured && "cursor-not-allowed opacity-60 hover:border-outline-variant",
      )}
    >
      <div className="flex items-start justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <Icon
            className={cn(
              "h-4 w-4 shrink-0",
              selected ? "text-primary" : "text-on-surface-variant",
            )}
          />
          <span className="truncate text-[13px] font-semibold text-on-surface">
            {provider.name}
          </span>
        </div>
        {provider.configured ? (
          <span className="shrink-0 text-[10px] font-semibold uppercase tracking-wide text-on-surface-variant">
            {provider.kind}
          </span>
        ) : (
          <StatusPill status="paused" label="Unavailable" dot={false} className="shrink-0" />
        )}
      </div>

      <p className="mt-2 text-[11px] leading-relaxed text-on-surface-variant">
        {provider.configured
          ? segments.length > 0
            ? segments.map((c) => capabilityLabels[c]).join(" · ")
            : "Read-only history and balances."
          : "Not set up on this FortaFlow deployment yet, so a connection would fail. Nothing you can fix from here."}
      </p>
    </button>
  );
}
