import { useState } from "react";
import { resolveRisk, type RiskResolution } from "@/lib/backtest/riskPrecedence";

/**
 * The backtest form's risk field (FFB-053): the trader's typed override, else the strategy's
 * declared risk, else the profile default, else a labelled placeholder. The value is derived
 * on every render from the latest inputs, never copied into state when a query resolves, so a
 * late profile or strategy read cannot overwrite what was typed, and switching strategy
 * keeps a typed value. `reset` clears the override.
 */
export function useRiskPrecedence(inputs: {
  strategyRisk: number | null;
  strategyName?: string;
  profileRisk: number | null;
  profilePending: boolean;
}): {
  risk: RiskResolution;
  setOverride: (value: string) => void;
  reset: () => void;
} {
  const [override, setOverride] = useState<string | null>(null);
  const risk = resolveRisk({
    override,
    strategyRisk: inputs.strategyRisk,
    ...(inputs.strategyName !== undefined ? { strategyName: inputs.strategyName } : {}),
    profileRisk: inputs.profileRisk,
    profilePending: inputs.profilePending,
  });
  return { risk, setOverride, reset: () => setOverride(null) };
}
