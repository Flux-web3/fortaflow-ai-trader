import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { useState, type KeyboardEvent } from "react";
import { AlertTriangle, Check, Loader2, Plus, RefreshCw, ShieldCheck, X } from "lucide-react";
import { useAuth } from "@/lib/auth/AuthProvider";
import { FortaFlowLockup } from "@/components/brand/FortaFlowLogo";
import { ProviderPicker } from "@/components/integrations/ProviderPicker";
import { useProviders } from "@/components/integrations/queries";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { profileService } from "@/lib/services";
import { cn } from "@/lib/utils";
import type { PublicDescriptor } from "@/lib/types";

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
        content:
          "Choose markets, style and risk, then connect a broker or exchange to personalise FortaFlow.",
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

/**
 * The last step of the wizard, which is not one of the three above.
 *
 * Connecting an account is not a chip grid: it has no `options` to toggle, no
 * `other` escape hatch, and its answer is a provider id rather than a label. Giving
 * it a StepConfig would mean inventing a fake option list for the grid to render and
 * then teaching `toggle`, `stepComplete` and `resolvePreferences` to skip it — so it
 * lives outside `steps` and `stepIndex` simply runs one past the end. Everything the
 * user sees still counts to four.
 */
const CONNECT_STEP = steps.length;
const TOTAL_STEPS = steps.length + 1;

/** Short names for the side stepper, in step order (the connect step last). */
const STEP_NAMES = ["Markets", "Trading style", "Default risk", "Connect an account"] as const;

function Onboarding() {
  const { completeOnboarding } = useAuth();
  const navigate = useNavigate();
  // Fetched on mount rather than on the last step: the list is a cheap read behind a
  // ten-minute stale time, and asking for it while the trader answers the first three
  // questions means the connect step is usually already populated when they get there.
  const providers = useProviders();
  const [stepIndex, setStepIndex] = useState(0);
  const [saving, setSaving] = useState(false);
  /**
   * Why the last attempt to finish did not complete, and which ending it was, so "Try
   * again" repeats exactly that. The answers stay in state; nothing is reset on failure.
   */
  const [saveFailure, setSaveFailure] = useState<{
    message: string;
    ending: "connect" | "skip";
  } | null>(null);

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
  /** The provider chosen on the connect step, or null while none is. */
  const [connectProviderId, setConnectProviderId] = useState<string | null>(null);

  /** True on the connect step, where `step` is deliberately undefined. */
  const onConnectStep = stepIndex === CONNECT_STEP;
  const step = steps[stepIndex];
  const chosen = step ? selected[step.key] : [];
  const otherActive = step !== undefined && step.other !== null && chosen.includes(step.other);

  function toggle(option: string) {
    if (!step) return;
    const { key, multi } = step;
    setSelected((prev) => {
      const current = prev[key];
      if (!multi) return { ...prev, [key]: [option] };
      return {
        ...prev,
        [key]: current.includes(option)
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
   *
   * Only ever asked about the three preference steps; the connect step's answer is a
   * provider id, which `canAdvance` checks instead.
   */
  function stepComplete(): boolean {
    if (!step) return false;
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

  /**
   * Write the answers, mark the account onboarded, and report whether the caller may
   * navigate. One function because both endings of the last step run it — the one that
   * goes on to connect an account and the one that skips — and the account has to be
   * left in the same state either way.
   *
   * THE ORDER IS THE WHOLE POINT
   * `completeOnboarding` has to have resolved before anything navigates. AuthGate sends
   * any signed-in user whose profile is not `onboarded` back to /onboarding, so leaving
   * for /accounts/connect first would bounce the trader straight back here with the
   * provider they picked thrown away — a loop, not a slow page.
   *
   * A FAILED PREFERENCES SAVE IS A FAILURE (FFB-053, Sprint 03)
   * It used to be swallowed with a toast and onboarding was completed anyway, so a trader
   * whose answers never reached the database was told setup had finished and then shown
   * defaults as if they were theirs. Now the save must succeed before `onboarded` is set:
   * on failure the answers stay on screen, the reason is shown in place, and "Try again"
   * repeats the same ending. Onboarding is never marked complete on a failed save.
   */
  async function finishSetup(pendingMarket: string, ending: "connect" | "skip"): Promise<boolean> {
    setSaving(true);
    setSaveFailure(null);
    try {
      await profileService.savePreferences(resolvePreferences(pendingMarket));
    } catch (error) {
      setSaveFailure({
        message: error instanceof Error ? error.message : "Your preferences could not be saved.",
        ending,
      });
      setSaving(false);
      return false;
    }
    try {
      await completeOnboarding();
      return true;
    } catch (error) {
      setSaveFailure({
        message:
          "Your preferences were saved, but setup could not be finished: " +
          (error instanceof Error ? error.message : "unknown error"),
        ending,
      });
      setSaving(false);
      return false;
    }
  }

  async function next() {
    const pendingMarket = step?.key === "markets" ? marketDraft : "";
    // A draft still sitting in the field is an answer the user believes they gave;
    // committing it on Continue is what they meant by typing it.
    if (pendingMarket.trim()) addMarket(pendingMarket);

    if (stepIndex < CONNECT_STEP) {
      setStepIndex(stepIndex + 1);
      return;
    }

    if (!(await finishSetup(pendingMarket, "connect"))) return;
    // Carries the provider so /accounts/connect opens on it, and `from` so that
    // route's exits lead to the dashboard instead of /accounts — a page this trader
    // has never seen.
    navigate({
      to: "/accounts/connect",
      replace: true,
      search: {
        from: "onboarding",
        ...(connectProviderId === null ? {} : { provider: connectProviderId }),
      },
    });
  }

  /** The other ending of the connect step: same save, straight to the dashboard. */
  async function skipConnect() {
    if (!(await finishSetup("", "skip"))) return;
    navigate({ to: "/dashboard", replace: true });
  }

  /** Whether the primary button on the step now on screen has what it needs. */
  const canAdvance = onConnectStep ? connectProviderId !== null : stepComplete();

  const heading = step
    ? { title: step.title, subtitle: step.subtitle }
    : {
        title: "Connect your broker or exchange",
        subtitle:
          "Pick where you trade and FortaFlow fills the journal and analytics with your real trades instead of an empty account.",
      };

  return (
    <div className="grid min-h-screen bg-background lg:grid-cols-[380px_minmax(0,1fr)]">
      {/*
        The side rail shows the whole route at once — four short steps, where you are, and
        what is already answered — so the wizard never feels open-ended. Below `lg` it
        collapses to the brand and a progress bar above the question; the steps are the
        same, only the overview is folded away.
      */}
      <aside className="hidden flex-col justify-between border-r border-outline-variant bg-surface-container-lowest p-10 lg:flex">
        <div>
          <FortaFlowLockup badge markClassName="h-10 w-10" wordmarkClassName="text-xl" />
          <p className="mt-10 label-caps text-on-surface-variant">Set up your workspace</p>
          <ol className="mt-5 flex flex-col">
            {STEP_NAMES.map((name, i) => {
              const done = i < stepIndex;
              const current = i === stepIndex;
              return (
                <li
                  key={name}
                  aria-current={current ? "step" : undefined}
                  className="relative flex gap-4 pb-7 last:pb-0 before:absolute before:left-[13px] before:top-8 before:bottom-1 before:w-px before:bg-outline-variant last:before:hidden"
                >
                  <span
                    className={cn(
                      "relative z-10 flex h-7 w-7 shrink-0 items-center justify-center rounded-full border text-[12px] font-semibold",
                      done
                        ? "border-primary bg-primary text-primary-foreground"
                        : current
                          ? "border-primary text-primary"
                          : "border-outline-variant text-on-surface-variant",
                    )}
                  >
                    {done ? <Check className="h-3.5 w-3.5" aria-hidden /> : i + 1}
                  </span>
                  <div className="min-w-0 pt-0.5">
                    <p
                      className={cn(
                        "type-value",
                        current ? "font-semibold text-on-surface" : "text-on-surface-variant",
                      )}
                    >
                      {name}
                    </p>
                    <p className="type-meta text-on-surface-variant">
                      {done
                        ? "Done"
                        : current
                          ? "In progress"
                          : i === CONNECT_STEP
                            ? "Optional"
                            : "Next"}
                    </p>
                  </div>
                </li>
              );
            })}
          </ol>
        </div>
        <p className="type-meta text-on-surface-variant">
          These answers set your analytics defaults and the risk your backtests and journal size
          positions with. Connecting an account is optional.
        </p>
      </aside>

      <main className="flex items-center justify-center p-6 sm:p-10">
        <div className="w-full max-w-xl">
          {/* This route builds its own page instead of rendering inside AppShell, so the brand
            is drawn here; on wide screens the side rail carries it instead. */}
          <FortaFlowLockup
            className="mb-8 lg:hidden"
            badge
            markClassName="h-11 w-11"
            wordmarkClassName="text-xl"
          />

          <div className="mb-8 flex gap-2 lg:hidden" aria-hidden>
            {Array.from({ length: TOTAL_STEPS }, (_, i) => (
              <span
                key={i}
                className={cn(
                  "h-1 flex-1 rounded-full",
                  i <= stepIndex ? "bg-primary" : "bg-surface-container-high",
                )}
              />
            ))}
          </div>

          <p className="label-caps text-primary">
            Step {stepIndex + 1} of {TOTAL_STEPS}
          </p>
          <h1 className="mt-2 font-display text-3xl font-bold tracking-tight text-on-surface">
            {heading.title}
          </h1>
          <p className="mt-2 type-value text-on-surface-variant">{heading.subtitle}</p>

          {step ? (
            <div className="mt-8 grid grid-cols-2 gap-3 sm:grid-cols-3">
              {step.options.map((option) => {
                const active = chosen.includes(option);
                return (
                  <button
                    key={option}
                    type="button"
                    onClick={() => toggle(option)}
                    aria-pressed={active}
                    className={cn(
                      "flex min-h-12 items-center justify-between gap-2 rounded-lg border px-4 py-3 text-sm transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                      /* Same selection pattern as the compare and Monte Carlo toggles: a raised
                       surface, heavier weight and the solid primary border. `bg-primary/10`
                       inverted the signal here — it replaced the surface rather than tinting
                       it, so the chosen option composited to roughly the canvas (0.13) while
                       every option left alone kept bg-surface-container at 0.195. The picked
                       answer was the darkest tile in the grid. The tick already names it. */
                      active
                        ? "border-primary bg-surface-raised font-semibold text-on-surface"
                        : "border-outline-variant bg-surface-container-lowest text-on-surface hover:border-outline",
                    )}
                  >
                    <span className="truncate">{option}</span>
                    {/* A checkbox or radio mark in both states, so the tile reads as
                      selectable before it is selected; the shape follows the step. */}
                    <span
                      aria-hidden
                      className={cn(
                        "flex h-4 w-4 shrink-0 items-center justify-center border",
                        step.multi ? "rounded-[4px]" : "rounded-full",
                        active
                          ? "border-primary bg-primary text-primary-foreground"
                          : "border-outline bg-transparent",
                      )}
                    >
                      {active ? <Check className="h-3 w-3" strokeWidth={3} /> : null}
                    </span>
                  </button>
                );
              })}
            </div>
          ) : (
            <ConnectStep
              providers={providers.data}
              loading={providers.isLoading}
              error={providers.error}
              selectedId={connectProviderId}
              onSelect={(id) => setConnectProviderId(id)}
            />
          )}

          {step?.key === "markets" && otherActive ? (
            /* This route paints straight onto bg-background (0.13 dark, 0.945 light), so the
             follow-up panel needs a surface of its own rather than a violet wash. It gets
             bg-surface-container — the same rung as the option tiles it belongs to, one below
             the raised tile that revealed it — and a solid primary border for the link back to
             that choice. The old bg-primary/5 spent the accent budget on a step nobody could
             see; the brief asks for the accent to be deliberate, not applied to every panel. */
            <div className="mt-4 rounded-lg border border-primary bg-surface-container p-4">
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

          {step?.key === "risk" && otherActive ? (
            /* Matches the "other markets" panel above — solid primary border over a real
             surface rung, no bg-primary/5. */
            <div className="mt-4 rounded-lg border border-primary bg-surface-container p-4">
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

          {saveFailure ? (
            <div
              role="alert"
              data-testid="onboarding-save-failure"
              className="mt-8 rounded-lg border border-destructive/40 bg-surface-container-low p-4"
            >
              <p className="flex items-start gap-2 text-[13.5px] text-on-surface">
                <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-destructive" aria-hidden />
                <span>
                  <strong>Setup is not finished.</strong> {saveFailure.message}
                </span>
              </p>
              <p className="mt-2 text-[12.5px] text-on-surface-variant">
                Your answers are still here. Nothing was marked complete.
              </p>
              <Button
                className="mt-3"
                size="sm"
                variant="outline"
                disabled={saving}
                onClick={() => void (saveFailure.ending === "skip" ? skipConnect() : next())}
              >
                <RefreshCw className="mr-1.5 h-3.5 w-3.5" aria-hidden />
                Try again
              </Button>
            </div>
          ) : null}

          <div className="mt-10 flex flex-wrap items-center justify-between gap-3 border-t border-outline-variant pt-6">
            <Button
              variant="ghost"
              onClick={() => setStepIndex((i) => Math.max(0, i - 1))}
              disabled={stepIndex === 0 || saving}
            >
              Back
            </Button>
            <div className="flex items-center gap-2">
              {/* Sits next to the primary rather than under it. FortaFlow is a research,
                backtesting and journalling tool first, so a trader with no live account —
                or none they want to attach on day one — is a normal user and not a
                blocked one. Hiding this behind a link they have to hunt for would make
                the connection feel mandatory when it is not. */}
              {onConnectStep ? (
                <Button variant="outline" onClick={skipConnect} disabled={saving}>
                  Skip for now
                </Button>
              ) : null}
              <Button onClick={next} disabled={!canAdvance || saving}>
                {saving ? "Setting up…" : onConnectStep ? "Connect account" : "Continue"}
              </Button>
            </div>
          </div>
        </div>
      </main>
    </div>
  );
}

/**
 * Step 4: pick where you trade.
 *
 * Only picks. The credential itself is typed on /accounts/connect, which owns the
 * whole connection flow — provider, permissions, key, account selection and the first
 * backfill. Rebuilding any of that here would mean a second copy of the one screen in
 * the product where a mistake costs the trader an API key.
 */
function ConnectStep({
  providers,
  loading,
  error,
  selectedId,
  onSelect,
}: {
  providers: PublicDescriptor[] | undefined;
  loading: boolean;
  error: unknown;
  selectedId: string | null;
  onSelect: (providerId: string) => void;
}) {
  return (
    <div className="mt-8 flex flex-col gap-4">
      {/* The tint goes on this block, which sits on bg-surface-container, rather than
          straight onto the page — the page's canvas is pure black in dark mode and a
          /5 wash over it is invisible. */}
      <div className="flex items-start gap-2.5 rounded-lg border border-outline-variant bg-surface-container-high p-4">
        <ShieldCheck className="mt-0.5 h-4 w-4 shrink-0 text-success" aria-hidden />
        <div>
          <p className="text-[13px] font-semibold text-on-surface">
            Read-only, and only the accounts you choose
          </p>
          <p className="mt-1 text-[12px] leading-relaxed text-on-surface-variant">
            FortaFlow reads your filled trades, open positions and balances, so your journal and
            analytics open with your own numbers. It never places an order and never withdraws. You
            create the key on the next screen — nothing typed here is sent to your exchange.
          </p>
        </div>
      </div>

      {loading ? (
        <p className="flex items-center gap-2 text-[13px] text-on-surface-variant">
          <Loader2 className="h-4 w-4 shrink-0 animate-spin" />
          Loading the exchanges and brokers this deployment can read from…
        </p>
      ) : error ? (
        <div className="rounded-lg border border-destructive bg-surface-container p-4">
          <p className="text-[13px] text-destructive">
            {error instanceof Error ? error.message : "Could not load the list of providers."}
          </p>
          <p className="mt-1.5 text-[12px] leading-relaxed text-on-surface-variant">
            Nothing is lost — skip this step and connect from Accounts once it loads.
          </p>
        </div>
      ) : (
        <ProviderPicker
          providers={providers ?? []}
          selectedId={selectedId}
          onSelect={(provider) => onSelect(provider.id)}
        />
      )}

      <p className="text-[12px] leading-relaxed text-on-surface-variant">
        Nothing to connect yet? Backtesting, the strategy library and the journal all work without a
        broker, and Accounts will take a connection whenever you are ready.
      </p>
    </div>
  );
}
