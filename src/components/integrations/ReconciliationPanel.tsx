import { CheckCircle2, CircleAlert, Info, TriangleAlert } from "lucide-react";
import { SectionLabel } from "@/components/ui/panel";
import { shortDate } from "@/lib/format";
import { cn } from "@/lib/utils";
import type { ReconciliationFinding, ReconciliationReport } from "@/lib/types";

/**
 * What a consistency check found, in a trader's words.
 *
 * WHY THE WINDOW IS ALWAYS ON SCREEN
 * A clean report over the wrong three days reads as reassurance and is the opposite of
 * it. Someone who suspects a fortnight of missing fills and sees "everything matches"
 * from a check that only looked at yesterday has been actively misled, so the period
 * checked is stated next to the verdict rather than tucked away.
 *
 * WHY `expected` AND `actual` ARE RENDERED AND NOT SUMMARISED
 * "Expected 412 fills, found 409" is something a trader can act on — they can go and
 * look for three fills. "A problem was found in fills" only tells them to worry. The
 * two numbers are the entire value of the check, which is why the wire contract
 * carries them through even though the `Public*` shapes drop everything else.
 *
 * The wire shape is deliberately not the engine's shape: `severity` here is
 * info/warning/problem, mapped from the engine's ok/warning/mismatch/skipped. This
 * component only ever sees the wire shape.
 */

const severityStyle: Record<
  ReconciliationFinding["severity"],
  { icon: typeof Info; iconClass: string; border: string }
> = {
  info: { icon: Info, iconClass: "text-on-surface-variant", border: "border-outline-variant" },
  warning: { icon: TriangleAlert, iconClass: "text-warning", border: "border-warning" },
  problem: { icon: CircleAlert, iconClass: "text-destructive", border: "border-destructive" },
};

export function ReconciliationPanel({
  report,
  className,
}: {
  report: ReconciliationReport;
  className?: string;
}) {
  const problems = report.findings.filter((f) => f.severity === "problem").length;
  const warnings = report.findings.filter((f) => f.severity === "warning").length;

  return (
    <div className={cn("flex flex-col gap-3", className)}>
      {/*
        Verdict banner: one surface step up, hue in the border and the glyph. The two `/5`
        washes were invisible against the panel behind them, so a reconciliation that
        found problems looked the same as a clean one and the summary sentence was doing
        the whole job unaided. `report.summary` plus the counts state the verdict in
        words, so the border colour is reinforcement only (SC 1.4.1).
      */}
      <div
        className={cn(
          "flex items-start gap-2.5 rounded-lg border bg-surface-container-high p-3.5",
          report.ok ? "border-secondary" : "border-warning",
        )}
      >
        {report.ok ? (
          <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-secondary" aria-hidden />
        ) : (
          <TriangleAlert className="mt-0.5 h-4 w-4 shrink-0 text-warning" aria-hidden />
        )}
        <div className="min-w-0">
          <p className="type-value font-semibold text-on-surface">{report.summary}</p>
          <p className="mt-0.5 type-meta text-on-surface-variant">
            Compared {shortDate(report.window.from)} to {shortDate(report.window.to)}
            {problems > 0 || warnings > 0
              ? ` · ${[
                  problems > 0 ? `${problems} to look at` : null,
                  warnings > 0 ? `${warnings} worth noting` : null,
                ]
                  .filter(Boolean)
                  .join(", ")}`
              : ""}
          </p>
        </div>
      </div>

      {report.findings.length > 0 ? (
        <div>
          <SectionLabel>What was checked</SectionLabel>
          <ul className="mt-2 flex flex-col gap-2">
            {report.findings.map((finding, index) => (
              <FindingRow key={`${finding.area}-${finding.asset ?? index}`} finding={finding} />
            ))}
          </ul>
        </div>
      ) : (
        <p className="type-meta text-on-surface-variant">
          Nothing to report on this account for that period.
        </p>
      )}
    </div>
  );
}

function FindingRow({ finding }: { finding: ReconciliationFinding }) {
  const style = severityStyle[finding.severity];
  const Icon = style.icon;
  const countable = finding.expected !== null && finding.actual !== null;
  const gap = countable ? (finding.actual as number) - (finding.expected as number) : null;

  return (
    <li
      className={cn(
        "flex items-start gap-2.5 rounded-lg border bg-surface-container-high p-3",
        style.border,
      )}
    >
      <Icon className={cn("mt-0.5 h-3.5 w-3.5 shrink-0", style.iconClass)} aria-hidden />
      <div className="min-w-0 flex-1">
        <p className="type-meta font-medium text-on-surface">
          {finding.area}
          {finding.asset ? (
            <span className="text-on-surface-variant"> · {finding.asset}</span>
          ) : null}
        </p>
        <p className="mt-0.5 type-meta text-on-surface-variant">{finding.detail}</p>
        {countable ? (
          <p className="data-mono mt-1 type-meta text-on-surface-variant">
            Provider says {finding.expected?.toLocaleString()} · FortaFlow holds{" "}
            {finding.actual?.toLocaleString()}
            {gap !== null && gap !== 0
              ? ` · ${gap > 0 ? `${gap.toLocaleString()} more here` : `${Math.abs(gap).toLocaleString()} missing here`}`
              : ""}
          </p>
        ) : null}
      </div>
    </li>
  );
}
