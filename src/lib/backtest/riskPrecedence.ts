/**
 * Which risk-per-trade a backtest run uses, and why (FFB-053, Sprint 03).
 *
 * One deterministic order, highest first:
 *   1. override  — a number the trader typed for THIS run. Kept when they switch
 *                  strategies (a deliberate choice is never silently replaced) until they
 *                  press "Use the default".
 *   2. strategy  — the selected strategy's declared risk, when it declares a valid one.
 *                  Its saved results were produced at that risk.
 *   3. profile   — the trader's default risk from onboarding / Settings.
 *   4. fallback  — the form's own placeholder, used only when none of the above exists,
 *                  and labelled as such.
 *
 * Derived, not seeded into state: a profile or strategy that resolves late can only change
 * the effective value while no override exists, so it can never overwrite what the trader
 * typed.
 */
export type RiskSource = "override" | "strategy" | "profile" | "fallback";

export const RISK_FORM_FALLBACK = 1;

export interface RiskResolution {
  value: number | null;
  /** The text in the input. An override is shown exactly as typed, even mid-edit. */
  display: string;
  source: RiskSource;
  explanation: string;
}

const valid = (n: number | null | undefined): n is number =>
  typeof n === "number" && Number.isFinite(n) && n > 0 && n <= 100;

export function resolveRisk(input: {
  override: string | null;
  strategyRisk?: number | null;
  strategyName?: string;
  profileRisk?: number | null;
  /** The profile read has not answered yet: the placeholder must not claim nothing is set. */
  profilePending?: boolean;
}): RiskResolution {
  if (input.override !== null) {
    const n = Number(input.override);
    return {
      value: input.override.trim() !== "" && valid(n) ? n : null,
      display: input.override,
      source: "override",
      explanation: "Set by you for this run.",
    };
  }
  if (valid(input.strategyRisk)) {
    return {
      value: input.strategyRisk,
      display: String(input.strategyRisk),
      source: "strategy",
      explanation: `${input.strategyName ?? "This strategy"} declares this risk — its saved results were run at it.`,
    };
  }
  if (valid(input.profileRisk)) {
    return {
      value: input.profileRisk,
      display: String(input.profileRisk),
      source: "profile",
      explanation: "Your default risk from Settings. A strategy that declares its own replaces it.",
    };
  }
  return {
    value: RISK_FORM_FALLBACK,
    display: String(RISK_FORM_FALLBACK),
    source: "fallback",
    explanation: input.profilePending
      ? "A placeholder while your default risk loads. Anything you type is kept."
      : "A placeholder: no strategy or profile risk is set. Change it to your own.",
  };
}
