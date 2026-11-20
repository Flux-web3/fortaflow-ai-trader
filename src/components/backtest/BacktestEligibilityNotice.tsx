import type { ReactNode } from "react";
import { AlertTriangle } from "lucide-react";
import type { BacktestEligibility } from "@/lib/backtest/eligibility";

/**
 * What the backtest form says about the selected version. `confirmLink` is passed in (the
 * route gives a router Link to the strategy page) so this renders without a router.
 */
export function BacktestEligibilityNotice({
  eligibility,
  version,
  confirmLink,
}: {
  eligibility: BacktestEligibility;
  version: string | undefined;
  confirmLink: ReactNode;
}) {
  if (eligibility === "unconfirmed") {
    return (
      <div
        id="strategy-eligibility"
        tabIndex={-1}
        role="status"
        data-testid="strategy-eligibility"
        className="flex flex-wrap items-start gap-2 rounded-md border border-warning/40 p-3 focus-visible:outline-none"
      >
        <AlertTriangle className="mt-[3px] h-3.5 w-3.5 shrink-0 text-warning" aria-hidden="true" />
        <p className="type-meta text-on-surface-variant">
          Version {version} of this strategy is not confirmed, so it cannot be backtested yet.{" "}
          {confirmLink}
        </p>
      </div>
    );
  }
  if (eligibility === "confirmed") {
    return (
      <p className="type-meta text-on-surface-variant" data-testid="strategy-eligibility">
        Version {version} is confirmed and can be backtested.
      </p>
    );
  }
  if (eligibility === "checking") {
    return (
      <p
        className="type-meta text-on-surface-variant"
        role="status"
        data-testid="strategy-eligibility"
      >
        Checking whether this version is confirmed…
      </p>
    );
  }
  return null;
}
