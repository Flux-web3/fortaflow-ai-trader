import { cn } from "@/lib/utils";
import { phraseJoin, phraseOperator } from "@/lib/strategy";
import type { StrategyCondition } from "@/lib/types";

/**
 * The joiner chip. Hue sits on the border and the surface step, never on the word.
 *
 * A brand-tinted label reads as a link, and it was carrying nothing here anyway — the word
 * "WHEN" is already the entire signal that a rule group starts. What the colour is for
 * is marking the two places the shape of the logic changes: where the group opens, and
 * where its meaning branches.
 *
 * All three chips sit on container-high and separate by border alone, because the chip is
 * 40px of surface — far too little area to read a one-rung ramp step from. The condition
 * body under them is deliberately container-*low*, so the chip reads as raised against the
 * row it opens without either of them having to be tinted.
 */
const joinTone: Record<StrategyCondition["join"], string> = {
  IF: "border-primary bg-surface-container-high text-on-surface",
  AND: "border-outline-variant bg-surface-container-high text-on-surface-variant",
  OR: "border-warning bg-surface-container-high text-on-surface",
};

/*
 * The two word maps that used to live here — `joinLabel` and `operatorPhrase` — are now
 * `phraseJoin` and `phraseOperator` in `src/lib/strategy/ruleLanguage.ts`. They are domain
 * vocabulary rather than presentation: the same rule is rendered by the editor
 * (`ConditionBuilder`) and by this read-only tree, and while each held a private copy the
 * two had already drifted on `equals` and `is_true`. Only `joinTone` stays, because a
 * border colour genuinely is this component's business.
 */

/** Vertical WHEN / AND / THEN logic tree with connecting rail — the strategy read as prose. */
export function LogicTree({
  conditions,
  outcome,
  className,
}: {
  conditions: StrategyCondition[];
  outcome?: { label: string; value: string };
  className?: string;
}) {
  return (
    <div className={cn("relative", className)}>
      <div className="absolute bottom-6 left-[19px] top-3 w-px bg-outline-variant" aria-hidden />
      <ul className="flex flex-col gap-3">
        {conditions.map((condition) => (
          <li key={condition.id} className="relative flex gap-3">
            <span
              className={cn(
                "label-caps z-10 mt-0.5 flex h-10 w-10 shrink-0 items-center justify-center rounded-md border",
                joinTone[condition.join],
              )}
            >
              {phraseJoin(condition.join)}
            </span>
            <div className="min-w-0 flex-1 rounded-lg border border-outline-variant bg-surface-container-low px-4 py-3">
              <div className="label-caps text-on-surface-variant">{condition.category}</div>
              {/*
                A rule the trader wrote as a sentence is printed as that sentence, not as the
                three spans. Those spans read `subject`, `operator` and `value`, and on a
                written row the first and last are usually empty — so this tree, which is the
                read-only face of the strategy on the detail page and in every review, would
                show a category chip above a lone operator word where the trader's rule should
                be. `phraseCondition` already makes exactly this choice for the one-string
                callers; this is the same decision spelled out in markup, and only markup is
                why it has to be repeated at all.

                Where a written rule also carries an indicator reading, the sentence is still
                what is shown: it is the rule, and the triple is one testable part of it. The
                builder is where the two are seen side by side.
              */}
              {condition.text !== undefined ? (
                <p className="mt-1 type-value text-on-surface">{condition.text}</p>
              ) : (
                <p className="mt-1 type-value text-on-surface">
                  <span className="data-mono">{condition.subject}</span>{" "}
                  <span className="text-on-surface-variant">
                    {phraseOperator(condition.operator)}
                  </span>{" "}
                  <span className="data-mono">{condition.value}</span>
                </p>
              )}
              {condition.note ? (
                <p className="mt-1 type-meta text-on-surface-variant">{condition.note}</p>
              ) : null}
            </div>
          </li>
        ))}
        {outcome ? (
          <li className="relative flex gap-3">
            {/*
              The action used to be mint green, which is the colour this app uses for
              profit — so "Enter long" read as a winning trade rather than as a direction.
              A side is not a result. The row earns its emphasis by lifting off the
              condition rows instead — they sit on container-low, this one a full two rungs
              up — with the brand edge kept to the 40px chip so the conclusion is marked
              without outlining a whole block in violet. Neither uses --surface-raised: it
              is an alias of container-high in dark but collapses to near-white in light,
              and this row has to read as the conclusion in both.
            */}
            <span className="label-caps z-10 mt-0.5 flex h-10 w-10 shrink-0 items-center justify-center rounded-md border border-primary bg-surface-container-high text-on-surface">
              Then
            </span>
            <div className="min-w-0 flex-1 rounded-lg border border-outline-variant bg-surface-container-high px-4 py-3">
              <div className="label-caps text-on-surface-variant">{outcome.label}</div>
              <p className="mt-1 type-value text-on-surface">{outcome.value}</p>
            </div>
          </li>
        ) : null}
      </ul>
    </div>
  );
}
