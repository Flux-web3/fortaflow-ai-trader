import { AlertTriangle, CheckCircle2, CircleHelp, PencilLine } from "lucide-react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { clarityLabel, type AmbiguityKind, type AmbiguityReport } from "@/lib/strategy";

/**
 * The gaps between what a trader wrote and what can be tested, with the question
 * that closes each one.
 *
 * This panel exists because the builder used to be silent. The parser recognised
 * some clauses, dropped the rest, and drew a tidy logic tree of the survivors — so
 * the screen said "here is your strategy" while holding two thirds of one. Every
 * number a backtest then produced was labelled with the name of the whole idea.
 *
 * So the findings are shown as questions rather than errors. "Untestable condition"
 * tells a trader they did something wrong; "which level gets swept, and on which
 * side?" tells them the one thing to type next. Nothing here is phrased as a failure
 * to be dismissed, because the aim is a second pass at the description, not a
 * cleared badge.
 */

/**
 * Findings, grouped the way a trader would sort them.
 *
 * Grouped rather than listed flat because the kinds call for different actions, and a
 * flat list of nine items reads as nine chores. "Filled in for you" needs a glance to
 * confirm; "needs a number" needs a decision; "cannot be tested" needs the trader to
 * choose between rewording the rule and accepting a looser backtest. Sorting them by
 * what they ask of the reader is what makes nine items feel like three.
 */
const GROUPS: { title: string; hint: string; kinds: AmbiguityKind[] }[] = [
  {
    title: "Nothing to test yet",
    hint: "A backtest needs at least one entry rule it can measure.",
    kinds: ["no-entry"],
  },
  {
    title: "Cannot be measured from price",
    hint: "These stay out of the backtest, so the result will be looser than how you trade.",
    kinds: ["untestable-rule", "unmeasurable-term", "unsupported-time-rule"],
  },
  {
    title: "Needs a number",
    hint: "Worded this way the rule cannot be tested the same way twice.",
    kinds: ["vague-term", "missing-threshold"],
  },
  {
    title: "Said, but not carried into the logic",
    hint: "You named these — no rule implements them.",
    kinds: ["dropped-phrase"],
  },
  {
    title: "Filled in for you",
    hint: "You did not say, so a default was used. Worth confirming.",
    kinds: ["assumed-instrument", "assumed-timeframe"],
  },
  {
    title: "Not stated",
    hint: "The exit decides most of the result.",
    kinds: ["no-exit", "no-stop"],
  },
];

function scoreTone(score: number): string {
  if (score >= 90) return "text-success";
  if (score >= 70) return "text-secondary";
  if (score >= 40) return "text-warning";
  return "text-destructive";
}

export function ClarificationPanel({
  report,
  onRefine,
  className,
}: {
  report: AmbiguityReport;
  /** Send the trader back to the description with the cursor in it. */
  onRefine: () => void;
  className?: string;
}) {
  const blocking = report.findings.filter((f) => f.severity === "blocking").length;

  if (report.findings.length === 0) {
    return (
      /*
        Verdict panels carry their state on a surface step plus a solid border, not on a
        `bg-success/5` wash. This sits inside a Panel (--surface-container, 0.195), so
        --surface-container-high at 0.235 is a step a reader can actually see; a 5% success
        tint over a 0.13-family canvas composited to within noise of the panel it sat on, so
        "everything parsed" and "one rule is unusable" rendered as the same rectangle. The
        border is solid for the same reason — at /30 it was carrying the entire signal at
        three tenths strength.
      */
      <div
        className={cn(
          "rounded-lg border border-success bg-surface-container-high px-4 py-3",
          className,
        )}
      >
        <p className="flex items-center gap-2 type-value text-success">
          <CheckCircle2 className="h-4 w-4 shrink-0" />
          Every rule you wrote can be tested — all {report.statedRules} of them.
        </p>
      </div>
    );
  }

  return (
    <div
      className={cn(
        // Same reasoning as the all-clear panel above: the severity is a solid border over a
        // real surface step, because the blocking and non-blocking cases previously differed
        // only by a destructive-vs-warning hue at 5% alpha — a distinction that survives in
        // the icon and the heading colour but never survived in the fill.
        "rounded-lg border bg-surface-container-high px-4 py-4",
        blocking > 0 ? "border-destructive" : "border-warning",
        className,
      )}
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h3
            className={cn(
              "flex items-center gap-2 text-sm font-semibold",
              blocking > 0 ? "text-destructive" : "text-warning",
            )}
          >
            {blocking > 0 ? (
              <AlertTriangle className="h-4 w-4 shrink-0" />
            ) : (
              <CircleHelp className="h-4 w-4 shrink-0" />
            )}
            Needs clarification
          </h3>
          {/*
            The spec's own readout — "7 conditions identified. 1 requires
            clarification." — kept close to its wording, because it is the sentence
            the product promised and it is the one a trader can act on. The clarity
            percentage beside it is this app's addition and stays secondary: the spec
            defines no parse score, so leading with a number nobody specified would
            invite it to be read as a grade to farm rather than a summary.

            Announced rather than silent: the panel is redrawn under the same heading
            every time the description is re-parsed, so a screen reader user who
            edits and converts again would otherwise have no signal that the verdict
            moved.
          */}
          <p className="mt-1 text-[12px] text-on-surface-variant" aria-live="polite">
            {report.statedRules} {report.statedRules === 1 ? "condition" : "conditions"} identified.{" "}
            {report.findings.length} {report.findings.length === 1 ? "requires" : "require"}{" "}
            clarification.{" "}
            <span className={scoreTone(report.clarityScore)}>
              {clarityLabel(report.clarityScore)}, {report.clarityScore}%
            </span>
          </p>
        </div>
        <Button variant="outline" size="sm" onClick={onRefine}>
          <PencilLine className="h-3.5 w-3.5" />
          Refine description
        </Button>
      </div>

      <div className="mt-4 flex flex-col gap-4">
        {GROUPS.map((group) => {
          const items = report.findings.filter((f) => group.kinds.includes(f.kind));
          if (items.length === 0) return null;
          return (
            <section key={group.title}>
              <h4 className="label-caps text-on-surface-variant">{group.title}</h4>
              <p className="mt-0.5 text-[12px] text-on-surface-variant">{group.hint}</p>
              <ul className="mt-2 flex flex-col gap-2">
                {items.map((finding) => (
                  <li
                    key={`${finding.kind}:${finding.conditionId ?? finding.subject}`}
                    className="rounded-md border border-outline-variant bg-surface-container-low px-3 py-2"
                  >
                    <p className="data-mono text-[12px] text-on-surface">{finding.subject}</p>
                    <p className="mt-1 text-[12px] text-on-surface-variant">{finding.detail}</p>
                    <p className="mt-1.5 text-[12px] font-medium text-primary">
                      {finding.question}
                    </p>
                    {/*
                      Rendered as plain text, not as buttons.

                      A button implies clicking it applies the definition, and nothing
                      here can do that — the rule is a sentence in a description, and
                      turning "a candle closes beyond the previous swing" into a
                      condition means the trader rewording their own text and
                      converting again. A control that looks like it acts and only
                      fills in a suggestion is the kind of small lie that costs more
                      trust than the convenience is worth. When the rule editor from
                      §16 of the spec exists, these become its options.
                    */}
                    {finding.options ? (
                      <ul className="mt-1.5 flex flex-col gap-1 border-l border-outline-variant pl-2.5">
                        {finding.options.map((option) => (
                          <li key={option} className="text-[12px] text-on-surface-variant">
                            {option}
                          </li>
                        ))}
                      </ul>
                    ) : null}
                  </li>
                ))}
              </ul>
            </section>
          );
        })}
      </div>
    </div>
  );
}
