import { usePresentationEvent } from "@/hooks/use-presentation-event";
import { Frame } from "@/components/ui/report";
import {
  NOT_CHECKED,
  PVA_VERSION,
  type CheckResult,
  type CheckStatus,
  type PvaResult,
} from "@/lib/journalAttribution/plannedVsActual";
import { cn } from "@/lib/utils";

const STATUS_TEXT: Record<CheckStatus, string> = {
  matched: "Matched",
  deviated: "Deviated",
  "not-evaluable": "Not evaluable",
  "not-applicable": "Not applicable",
};

const STATUS_CLASS: Record<CheckStatus, string> = {
  matched: "text-success",
  deviated: "text-destructive",
  "not-evaluable": "text-on-surface-variant",
  "not-applicable": "text-on-surface-variant",
};

const DEVIATION_TEXT: Record<NonNullable<CheckResult["deviation"]>, string> = {
  "above-plan": "above plan",
  "below-plan": "below plan",
  wider: "wider",
  tighter: "tighter",
  other: "",
};

/** pva-1 for one trade: what was planned, what happened, and the verdict per check. */
export function PlannedVsActualPanel({
  result,
  versionLabel,
  entryId,
}: {
  result: PvaResult;
  versionLabel: string;
  entryId?: string;
}) {
  usePresentationEvent("planned_vs_actual_viewed", entryId);
  return (
    <Frame
      title="Planned versus actual"
      meta={`against ${versionLabel} · method ${PVA_VERSION}`}
      bodyClassName="p-0"
    >
      <div className="overflow-x-auto">
        <table className="w-full min-w-[640px] text-left type-value" data-testid="pva-table">
          <thead className="label-caps text-on-surface-variant">
            <tr className="border-b border-outline-variant">
              <th className="px-4 py-2 font-medium">Check</th>
              <th className="px-4 py-2 font-medium">Planned</th>
              <th className="px-4 py-2 font-medium">Actual</th>
              <th className="px-4 py-2 font-medium">Result</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-outline-variant/70">
            {result.checks.map((check) => (
              <tr key={check.id} data-check={check.id} data-status={check.status}>
                <td className="px-4 py-2 text-on-surface">{check.label}</td>
                <td className="px-4 py-2 data-mono text-on-surface-variant">{check.planned}</td>
                <td className="px-4 py-2 data-mono text-on-surface-variant">{check.actual}</td>
                <td className="px-4 py-2">
                  <span className={cn("font-semibold", STATUS_CLASS[check.status])}>
                    {STATUS_TEXT[check.status]}
                    {check.deviation && DEVIATION_TEXT[check.deviation]
                      ? ` (${DEVIATION_TEXT[check.deviation]})`
                      : ""}
                  </span>
                  {check.detail ? (
                    <p className="mt-0.5 type-meta text-on-surface-variant">{check.detail}</p>
                  ) : null}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <details className="border-t border-outline-variant px-4 py-3 type-meta text-on-surface-variant">
        <summary className="cursor-pointer">What this does not check</summary>
        <ul className="mt-2 list-disc pl-5">
          {NOT_CHECKED.map((n) => (
            <li key={n.field}>
              <span className="text-on-surface">{n.field}</span>: {n.reason}
            </li>
          ))}
        </ul>
        <p className="mt-2">
          Exact comparisons at the precision stored, with no tolerance. Risk per trade is the plan's
          exact target, so risking less is a deviation too. Session hours are the engine's fixed UTC
          hours.
        </p>
      </details>
    </Frame>
  );
}
