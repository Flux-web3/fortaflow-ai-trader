import type { Strategy } from "../types";
import { currentVersionRow } from "../strategy/versionLabel";

/**
 * Whether the selected strategy's CURRENT version may be backtested (migration 0022):
 * only a version the trader explicitly confirmed. Pure, so the form and its tests agree.
 * The service and the database refuse an unconfirmed run regardless; this is the UI saying
 * so before anything is fetched.
 */
export type BacktestEligibility = "none" | "checking" | "confirmed" | "unconfirmed";

export function backtestEligibility(
  strategyId: string,
  detail: Pick<Strategy, "version" | "versions"> | undefined,
  loading: boolean,
): BacktestEligibility {
  if (strategyId === "") return "none";
  if (loading || !detail) return "checking";
  // By label under the one rule, never by position; no single current row = not eligible.
  const current = currentVersionRow(detail);
  return current.ok && current.row.confirmation ? "confirmed" : "unconfirmed";
}
