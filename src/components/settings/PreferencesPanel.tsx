import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { AlertTriangle, Check, Loader2, RefreshCw, X } from "lucide-react";
import { toast } from "sonner";
import { Panel, PanelHeader } from "@/components/ui/panel";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Skeleton } from "@/components/ui/skeleton";
import { profileService } from "@/lib/services";
import { MARKET_INTEREST_OPTIONS, interestCoverage } from "@/lib/markets/support";
import { cn } from "@/lib/utils";
import type { TradingPreferences } from "@/lib/services/profileService";

/** The two calls this panel makes. A prop so component tests can supply a fake. */
type PreferencesService = Pick<typeof profileService, "readPreferences" | "savePreferences">;

/** The same styles onboarding offers. */
const STYLE_OPTIONS = ["Scalping", "Intraday", "Swing", "Position", "Hedging"] as const;

/**
 * Trading preferences — markets of interest, styles and default risk — editable after
 * onboarding (FFB-053, Sprint 03).
 *
 * Read strictly: a failed read shows the error and a retry, never a default presented as
 * the trader's saved answer. Saved in one statement; a failed save keeps the edits on
 * screen with the reason and a retry. Leaving with unsaved edits asks first.
 *
 * Market interest is NOT instrument support: each market chosen shows what FortaFlow can
 * actually backtest for it, and an interest in equities or futures enables nothing.
 */
export function PreferencesPanel({
  service = profileService,
  heading = true,
}: {
  service?: PreferencesService;
  /** False when the page already titles this group (Settings' split layout). */
  heading?: boolean;
} = {}) {
  const {
    data: saved,
    isLoading,
    isError,
    error,
    refetch,
    isRefetching,
  } = useQuery({
    queryKey: ["preferences"],
    queryFn: () => service.readPreferences(),
    retry: false,
  });

  return (
    <Panel>
      {heading ? (
        <PanelHeader
          title="Trading preferences"
          subtitle="What you trade and the default risk new backtests start from"
          className="mb-5"
        />
      ) : null}
      {isLoading ? (
        <div role="status" aria-live="polite">
          <span className="sr-only">Loading your trading preferences…</span>
          <Skeleton className="h-32 rounded-md" />
        </div>
      ) : isError || !saved ? (
        <div className="flex flex-wrap items-center gap-3" role="alert">
          <AlertTriangle className="h-4 w-4 shrink-0 text-destructive" aria-hidden />
          <p className="type-value text-on-surface-variant">
            {error instanceof Error ? error.message : "Could not load your trading preferences."}
          </p>
          <Button
            size="sm"
            variant="outline"
            disabled={isRefetching}
            onClick={() => void refetch()}
          >
            <RefreshCw className="mr-1.5 h-3.5 w-3.5" aria-hidden />
            Try again
          </Button>
        </div>
      ) : (
        <PreferencesForm key={JSON.stringify(saved)} saved={saved} service={service} />
      )}
    </Panel>
  );
}

const sameSet = (a: readonly string[], b: readonly string[]) =>
  a.length === b.length && a.every((x) => b.some((y) => y.toLowerCase() === x.toLowerCase()));

function PreferencesForm({
  saved,
  service,
}: {
  saved: TradingPreferences;
  service: PreferencesService;
}) {
  const queryClient = useQueryClient();
  const [markets, setMarkets] = useState<string[]>(saved.markets);
  const [styles, setStyles] = useState<string[]>(saved.styles);
  const [risk, setRisk] = useState(String(saved.riskPct));
  const [failure, setFailure] = useState<string | null>(null);

  const riskValue = Number(risk);
  const riskValid =
    risk.trim() !== "" && Number.isFinite(riskValue) && riskValue > 0 && riskValue <= 100;
  const dirty =
    !sameSet(markets, saved.markets) ||
    !sameSet(styles, saved.styles) ||
    riskValue !== saved.riskPct;

  // Unsaved edits are not lost to a closed tab or a reload without a prompt.
  useEffect(() => {
    if (!dirty) return;
    const warn = (event: BeforeUnloadEvent) => {
      event.preventDefault();
    };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [dirty]);

  const save = useMutation({
    mutationFn: () => service.savePreferences({ markets, styles, riskPct: riskValue }),
    onMutate: () => setFailure(null),
    onSuccess: async () => {
      toast.success("Trading preferences saved.");
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ["preferences"] }),
        queryClient.invalidateQueries({ queryKey: ["backtest-form-defaults"] }),
      ]);
    },
    onError: (e) =>
      setFailure(e instanceof Error ? e.message : "Your preferences could not be saved."),
  });

  const toggle = (list: string[], set: (next: string[]) => void, value: string) =>
    set(list.includes(value) ? list.filter((v) => v !== value) : [...list, value]);

  /** Markets typed in during onboarding ("Others") are kept and can be removed. */
  const customMarkets = markets.filter(
    (m) => !(MARKET_INTEREST_OPTIONS as readonly string[]).includes(m),
  );
  const knownChosen = MARKET_INTEREST_OPTIONS.filter((m) => markets.includes(m));

  return (
    // noValidate: the form validates risk itself and says why in words. Native constraint
    // validation would also block submit on a step mismatch the trader cannot see.
    <form
      noValidate
      className="flex flex-col gap-6"
      data-testid="preferences-form"
      onSubmit={(event) => {
        event.preventDefault();
        if (riskValid && dirty) save.mutate();
      }}
    >
      <fieldset className="flex flex-col gap-2" disabled={save.isPending}>
        <legend className="mb-2 text-[13px] font-medium text-on-surface">Markets you trade</legend>
        <div className="flex flex-wrap gap-2">
          {MARKET_INTEREST_OPTIONS.map((market) => (
            <Chip
              key={market}
              label={market}
              selected={markets.includes(market)}
              onClick={() => toggle(markets, setMarkets, market)}
            />
          ))}
          {customMarkets.map((market) => (
            <Chip
              key={market}
              label={market}
              selected
              removable
              onClick={() => setMarkets(markets.filter((m) => m !== market))}
            />
          ))}
        </div>
        <div className="mt-1 flex flex-col gap-1" data-testid="market-coverage">
          <p className="type-meta text-on-surface-variant">
            Your interest is saved for your profile. It does not enable instruments — this is what
            FortaFlow can backtest today:
          </p>
          {knownChosen.length === 0 && customMarkets.length === 0 ? (
            <p className="type-meta text-on-surface-variant">No markets selected.</p>
          ) : null}
          <ul className="flex flex-col gap-0.5">
            {knownChosen.map((market) => (
              <li key={market} className="type-meta text-on-surface-variant">
                <strong className="text-on-surface">{market}:</strong>{" "}
                {interestCoverage(market).summary}
              </li>
            ))}
            {customMarkets.map((market) => (
              <li key={market} className="type-meta text-on-surface-variant">
                <strong className="text-on-surface">{market}:</strong> Not a market FortaFlow
                supports for backtesting. Saved as your interest only.
              </li>
            ))}
          </ul>
        </div>
      </fieldset>

      <fieldset className="flex flex-col gap-2" disabled={save.isPending}>
        <legend className="mb-2 text-[13px] font-medium text-on-surface">How you trade</legend>
        <div className="flex flex-wrap gap-2">
          {STYLE_OPTIONS.map((style) => (
            <Chip
              key={style}
              label={style}
              selected={styles.includes(style)}
              onClick={() => toggle(styles, setStyles, style)}
            />
          ))}
        </div>
      </fieldset>

      <div className="flex flex-col gap-2">
        <Label htmlFor="preferences-risk">Default risk per trade (%)</Label>
        <Input
          id="preferences-risk"
          type="number"
          inputMode="decimal"
          min="0.01"
          max="100"
          // "any", not 0.1: with min 0.01 a 0.1 step makes 0.5 and 1.5 invalid to the browser.
          step="any"
          className="h-11 w-full sm:h-10 sm:w-32"
          value={risk}
          disabled={save.isPending}
          onChange={(e) => setRisk(e.target.value)}
          aria-invalid={!riskValid}
          aria-describedby={
            riskValid ? "preferences-risk-hint" : "preferences-risk-error preferences-risk-hint"
          }
        />
        {!riskValid ? (
          <p id="preferences-risk-error" role="alert" className="type-meta text-destructive">
            Enter a percentage above 0 and no higher than 100.
          </p>
        ) : null}
        <p id="preferences-risk-hint" className="type-meta text-on-surface-variant">
          New backtests start from this unless the strategy declares its own risk or you set one for
          the run.
        </p>
      </div>

      {failure ? (
        <div
          role="alert"
          data-testid="preferences-save-failure"
          className="rounded-lg border border-destructive/40 bg-surface-container-low p-3"
        >
          <p className="flex items-start gap-2 type-value text-on-surface">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-destructive" aria-hidden />
            <span>
              <strong>Not saved.</strong> {failure} Your changes are still here.
            </span>
          </p>
          <Button
            type="submit"
            size="sm"
            variant="outline"
            className="mt-2"
            disabled={save.isPending || !riskValid}
          >
            <RefreshCw className="mr-1.5 h-3.5 w-3.5" aria-hidden />
            Try again
          </Button>
        </div>
      ) : null}

      <div className="flex flex-wrap items-center gap-3">
        <Button type="submit" disabled={save.isPending || !riskValid || !dirty}>
          {save.isPending ? (
            <>
              <Loader2 className="animate-spin" aria-hidden />
              Saving…
            </>
          ) : (
            "Save preferences"
          )}
        </Button>
        {dirty ? (
          <>
            <Button
              type="button"
              variant="ghost"
              disabled={save.isPending}
              onClick={() => {
                setMarkets(saved.markets);
                setStyles(saved.styles);
                setRisk(String(saved.riskPct));
                setFailure(null);
              }}
            >
              Discard changes
            </Button>
            <span className="type-meta text-on-surface-variant" data-testid="preferences-dirty">
              Unsaved changes
            </span>
          </>
        ) : null}
      </div>
    </form>
  );
}

function Chip({
  label,
  selected,
  removable,
  onClick,
}: {
  label: string;
  selected: boolean;
  removable?: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      aria-pressed={removable ? undefined : selected}
      aria-label={removable ? `Remove ${label}` : undefined}
      onClick={onClick}
      className={cn(
        "inline-flex min-h-9 items-center gap-1.5 rounded-full border px-3 text-[13px] transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none",
        selected
          ? "border-primary bg-primary/10 text-on-surface"
          : "border-outline-variant text-on-surface-variant hover:text-on-surface",
      )}
    >
      {selected && !removable ? <Check className="h-3.5 w-3.5" aria-hidden /> : null}
      {label}
      {removable ? <X className="h-3.5 w-3.5" aria-hidden /> : null}
    </button>
  );
}
