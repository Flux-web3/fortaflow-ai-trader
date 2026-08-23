import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { useState, type KeyboardEvent } from "react";
import { Check, Plus, X } from "lucide-react";
import { toast } from "sonner";
import { useAuth } from "@/lib/auth/AuthProvider";
import { FortaFlowLockup } from "@/components/brand/FortaFlowLogo";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { profileService } from "@/lib/services";
import { cn } from "@/lib/utils";

export const Route = createFileRoute("/onboarding")({
  head: () => ({
    meta: [
      { title: "Set up your workspace — FortaFlow" },
      {
        name: "description",
        content: "Tell FortaFlow what you trade so your analytics start relevant.",
      },
      { property: "og:title", content: "Set up your workspace — FortaFlow" },
      {
        property: "og:description",
        content: "Choose markets, style and risk to personalise FortaFlow.",
      },
    ],
  }),
  component: Onboarding,
});

type StepKey = "markets" | "styles" | "risk";

interface StepConfig {
  key: StepKey;
  title: string;
  subtitle: string;
  options: readonly string[];
  /** Whether more than one option can be held at once. */
  multi: boolean;
  /**
   * Label of the escape-hatch option that reveals a free-text field, or null for
   * a step whose presets are genuinely exhaustive. Kept as an explicit null
   * rather than an optional key so every step has the same shape and reading
   * `step.other` never depends on which step it is.
   */
  other: string | null;
}

/**
 * The four preset risk levels, as a lookup rather than labels to be parsed back
 * into numbers. `parseFloat("0.5%")` would work today and break the first time
 * somebody writes "0,5%" or "half a percent" — the number a position is sized
 * from should not depend on how the button happens to read.
 */
const riskPresets: Record<string, number> = {
  "0.5%": 0.5,
  "1%": 1,
  "1.5%": 1.5,
  "2%": 2,
};

const OTHER_MARKETS = "Others";
const OTHER_RISK = "Other";

const steps: readonly StepConfig[] = [
  {
    key: "markets",
    title: "What do you trade?",
    subtitle: "Select every market you actively research.",
    options: ["Forex", "Crypto", "Indices", "Metals", "Equities", "Futures", OTHER_MARKETS],
    multi: true,
    other: OTHER_MARKETS,
  },
  {
    key: "styles",
    title: "How do you trade?",
    // Multi-select rather than a single choice because the honest answer usually
    // is more than one, and "Hedging" is not a holding period at all — it sits
    // alongside whichever of the other four the person also does.
    subtitle: "Select every style that applies — most traders use more than one.",
    options: ["Scalping", "Intraday", "Swing", "Position", "Hedging"],
    multi: true,
    other: null,
  },
  {
    key: "risk",
    title: "Default risk per trade",
    subtitle: "Used for position sizing in backtests and the journal.",
    options: [...Object.keys(riskPresets), OTHER_RISK],
    multi: false,
    other: OTHER_RISK,
  },
];

function Onboarding() {
  const { completeOnboarding } = useAuth();
  const navigate = useNavigate();
  const [stepIndex, setStepIndex] = useState(0);
  const [saving, setSaving] = useState(false);

  const [selected, setSelected] = useState<Record<StepKey, string[]>>({
    markets: [],
    styles: [],
    risk: [],
  });
  /** Markets typed in behind "Others", as committed pills. */
  const [customMarkets, setCustomMarkets] = useState<string[]>([]);
  /** The uncommitted contents of the "Others" field. */
  const [marketDraft, setMarketDraft] = useState("");
  /** The typed percentage behind "Other". Kept as a string so a half-typed "0." is not clobbered. */
  const [customRisk, setCustomRisk] = useState("");

  const step = steps[stepIndex]!;
  const chosen = selected[step.key];
  const otherActive = step.other !== null && chosen.includes(step.other);

  function toggle(option: string) {
    setSelected((prev) => {
      const current = prev[step.key];
      if (!step.multi) return { ...prev, [step.key]: [option] };
      return {
        ...prev,
        [step.key]: current.includes(option)
          ? current.filter((o) => o !== option)
          : [...current, option],
      };
    });
  }

  function addMarket(raw: string) {
    const value = raw.trim().replace(/\s+/g, " ");
    if (!value) return;
    setCustomMarkets((prev) =>
      // Case-insensitive so "gold" cannot be added next to "Gold"; the spelling
      // that was typed first is the one kept. savePreferences repeats this on the
      // way to the database, because pills are not the only way in.
      prev.some((m) => m.toLowerCase() === value.toLowerCase()) ? prev : [...prev, value],
    );
    setMarketDraft("");
  }

  function onMarketKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    // Comma as well as Enter: people list things with commas without being asked,
    // and swallowing the key is friendlier than letting it sit in the field.
    if (event.key === "Enter" || event.key === ",") {
      event.preventDefault();
      addMarket(marketDraft);
      return;
    }
    if (event.key === "Backspace" && !marketDraft) {
      setCustomMarkets((prev) => prev.slice(0, -1));
    }
  }

  const customRiskValue = Number(customRisk);
  const customRiskValid =
    Number.isFinite(customRiskValue) && customRiskValue > 0 && customRiskValue <= 100;

  /**
   * Whether this step has enough of an answer to move on. The escape-hatch
   * options each need their field filled in as well — selecting "Others" and
   * typing nothing is strictly less information than not selecting it.
   */
  function stepComplete(): boolean {
    if (chosen.length === 0) return false;
    if (step.key === "markets" && otherActive) {
      return customMarkets.length > 0 || marketDraft.trim().length > 0;
    }
    if (step.key === "risk" && otherActive) return customRiskValid;
    return true;
  }

  /**
   * The three answers as the database wants them.
   *
   * Takes the pending draft as an argument rather than reading it from state: on
   * the final step this runs in the same tick as the `addMarket` that commits it,
   * where `customMarkets` is still the previous array.
   */
  function resolvePreferences(pendingMarket: string) {
    const extras = [...customMarkets, pendingMarket.trim()].filter(Boolean);
    const markets = [
      ...selected.markets.filter((m) => m !== OTHER_MARKETS),
      // Only counted while "Others" is held, but not cleared when it is released —
      // an accidental toggle should not silently discard what was typed. Duplicates
      // are fine here; savePreferences collapses them.
      ...(selected.markets.includes(OTHER_MARKETS) ? extras : []),
    ];
    const picked = selected.risk[0] ?? "";
    const riskPct = picked === OTHER_RISK ? customRiskValue : (riskPresets[picked] ?? 1);
    return { markets, styles: selected.styles, riskPct };
  }

  async function next() {
    const pendingMarket = step.key === "markets" ? marketDraft : "";
    // A draft still sitting in the field is an answer the user believes they gave;
    // committing it on Continue is what they meant by typing it.
    if (pendingMarket.trim()) addMarket(pendingMarket);

    if (stepIndex < steps.length - 1) {
      setStepIndex(stepIndex + 1);
      return;
    }

    setSaving(true);
    try {
      try {
        await profileService.savePreferences(resolvePreferences(pendingMarket));
      } catch (error) {
        // Deliberately not fatal. `onboarded` has to be set or AuthGate sends the
        // user straight back here forever, so a preferences column that is missing
        // or unreachable costs them three prefilled fields in Settings — not the
        // account they just created. Says so out loud rather than failing silently.
        toast.error(
          error instanceof Error
            ? `Saved your account, but not your preferences: ${error.message}`
            : "Saved your account, but not your preferences. Set them in Settings.",
        );
      }
      await completeOnboarding();
      navigate({ to: "/dashboard", replace: true });
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Could not finish setting up");
      setSaving(false);
    }
  }

  const lastStep = stepIndex === steps.length - 1;

  return (
    <div className="flex min-h-screen items-center justify-center bg-background p-6">
      <div className="w-full max-w-lg">
        {/* This route builds its own page instead of rendering inside AppShell, so it was
            the one screen between sign-in and the dashboard with no brand on it — the user
            signs up under the tile and then, mid-signup, appears to be somewhere else.
            Tile rather than the bare mark, and at the sign-in page's own badge size,
            because this is still a page where the product is introducing itself; the bare
            mark starts at the dashboard, which is where the chrome takes over. */}
        <FortaFlowLockup
          className="mb-8"
          badge
          markClassName="h-11 w-11"
          wordmarkClassName="text-xl"
        />

        <div className="mb-8 flex gap-2">
          {steps.map((s, i) => (
            <span
              key={s.key}
              className={cn(
                "h-1 flex-1 rounded-full",
                i <= stepIndex ? "bg-primary" : "bg-surface-container-high",
              )}
            />
          ))}
        </div>

        <p className="label-caps text-on-surface-variant">
          Step {stepIndex + 1} of {steps.length}
        </p>
        <h1 className="mt-2 font-display text-3xl font-bold text-on-surface">{step.title}</h1>
        <p className="mt-2 text-sm text-on-surface-variant">{step.subtitle}</p>

        <div className="mt-8 grid grid-cols-2 gap-3">
          {step.options.map((option) => {
            const active = chosen.includes(option);
            return (
              <button
                key={option}
                type="button"
                onClick={() => toggle(option)}
                aria-pressed={active}
                className={cn(
                  "flex items-center justify-between gap-2 rounded-lg border px-4 py-3 text-sm transition-colors",
                  active
                    ? "border-primary bg-primary/10 font-semibold text-primary"
                    : "border-outline-variant bg-surface-container text-on-surface hover:border-outline",
                )}
              >
                <span className="truncate">{option}</span>
                {active ? <Check className="h-4 w-4 shrink-0" /> : null}
              </button>
            );
          })}
        </div>

        {step.key === "markets" && otherActive ? (
          <div className="mt-4 rounded-lg border border-primary/30 bg-primary/5 p-4">
            <Label htmlFor="other-markets">Which other markets?</Label>
            <p className="mt-1 text-[12px] text-on-surface-variant">
              One per line — press Enter or type a comma to add each.
            </p>
            <div className="mt-3 flex gap-2">
              <Input
                id="other-markets"
                value={marketDraft}
                onChange={(e) => setMarketDraft(e.target.value)}
                onKeyDown={onMarketKeyDown}
                placeholder="Bonds, Energies, Options…"
                autoComplete="off"
                className="h-10"
              />
              <Button
                type="button"
                variant="outline"
                size="icon"
                className="h-10 w-10 shrink-0"
                onClick={() => addMarket(marketDraft)}
                disabled={!marketDraft.trim()}
                aria-label="Add market"
              >
                <Plus className="h-4 w-4" />
              </Button>
            </div>
            {customMarkets.length ? (
              <ul className="mt-3 flex flex-wrap gap-2">
                {customMarkets.map((market) => (
                  <li key={market}>
                    <button
                      type="button"
                      onClick={() => setCustomMarkets((prev) => prev.filter((m) => m !== market))}
                      className="flex items-center gap-1.5 rounded-full border border-outline-variant bg-surface-container px-3 py-1 text-[12px] text-on-surface transition-colors hover:border-destructive/50 hover:text-destructive"
                    >
                      <span className="max-w-40 truncate">{market}</span>
                      <X className="h-3 w-3 shrink-0" />
                    </button>
                  </li>
                ))}
              </ul>
            ) : null}
          </div>
        ) : null}

        {step.key === "risk" && otherActive ? (
          <div className="mt-4 rounded-lg border border-primary/30 bg-primary/5 p-4">
            <Label htmlFor="other-risk">Your risk per trade</Label>
            <div className="mt-3 flex items-center gap-2">
              <Input
                id="other-risk"
                type="number"
                inputMode="decimal"
                min="0.01"
                max="100"
                step="0.01"
                value={customRisk}
                onChange={(e) => setCustomRisk(e.target.value)}
                placeholder="0.75"
                className="h-10 max-w-32"
              />
              <span className="data-mono text-sm text-on-surface-variant">% of account</span>
            </div>
            {customRisk && !customRiskValid ? (
              <p className="mt-2 text-[12px] text-destructive">
                Enter a percentage above 0 and no higher than 100.
              </p>
            ) : null}
          </div>
        ) : null}

        <div className="mt-10 flex items-center justify-between gap-3">
          <Button
            variant="ghost"
            onClick={() => setStepIndex((i) => Math.max(0, i - 1))}
            disabled={stepIndex === 0 || saving}
          >
            Back
          </Button>
          <Button onClick={next} disabled={!stepComplete() || saving}>
            {saving ? "Setting up…" : lastStep ? "Enter FortaFlow" : "Continue"}
          </Button>
        </div>
      </div>
    </div>
  );
}
