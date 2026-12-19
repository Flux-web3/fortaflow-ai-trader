import { SubNav } from "@/components/ui/report";

/**
 * The three views of one stored run. They were separate pages joined only by two buttons
 * in the result header, so Monte Carlo and the stress test had no way back except the
 * browser; now each view carries the same route tabs.
 */
export function RunNav({ backtestId }: { backtestId: string }) {
  const params = { backtestId };
  return (
    <SubNav
      label="Run views"
      items={[
        { to: "/backtests/$backtestId", params, label: "Result", exact: true },
        { to: "/backtests/$backtestId/monte-carlo", params, label: "Monte Carlo" },
        { to: "/backtests/$backtestId/stress-test", params, label: "Stress test" },
      ]}
    />
  );
}
