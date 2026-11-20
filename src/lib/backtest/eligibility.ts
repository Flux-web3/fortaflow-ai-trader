import type { Strategy } from "@/lib/types";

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
  const current = detail.versions.find((v) => v.version === detail.version);
  return current?.confirmation ? "confirmed" : "unconfirmed";
}
