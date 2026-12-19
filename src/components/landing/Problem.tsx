import { Section, SectionHeading } from "./_shared";

/**
 * The problem, stated once.
 *
 * Replaces two earlier sections that made the same argument twice ("The gap" and "Why
 * FortaFlow"). Each row pairs the way strategies are usually judged with what FortaFlow
 * puts in its place — so the problem and the answer are read together, and no row
 * describes a capability the product does not have. A ruled list rather than cards: three
 * short claims do not need three boxes.
 */
const ROWS: ReadonlyArray<{ before: string; after: string; detail: string }> = [
  {
    before: "Rules that live in your head",
    after: "Explicit, versioned definitions",
    detail:
      "A strategy is saved as structured rules. Each change is a new version, so a result always points at exactly what was tested.",
  },
  {
    before: "A folder of winning screenshots",
    after: "Every occurrence, over history",
    detail:
      "A backtest replays the rule over the full period — the trades you remember and the ones you don't — with its costs written down.",
  },
  {
    before: "“I think I follow my plan”",
    after: "Execution measured against the rules",
    detail:
      "Journal manual or imported trades and see how closely each one followed the version you meant to trade.",
  },
];

export function Problem() {
  return (
    <Section labelledBy="problem-title">
      <div className="grid gap-12 lg:grid-cols-[minmax(0,5fr)_minmax(0,7fr)] lg:gap-16">
        <SectionHeading
          id="problem-title"
          eyebrow="Why it exists"
          title="An idea isn't evidence."
          lead="Most strategies are judged on memory, a few saved charts and the mood of the last week. FortaFlow replaces that with a definition you can test, a result you can reproduce and a record you can check."
        />

        <ul className="border-t border-outline-variant">
          {ROWS.map((row) => (
            <li
              key={row.after}
              className="grid gap-2 border-b border-outline-variant py-6 sm:grid-cols-[minmax(0,2fr)_minmax(0,3fr)] sm:gap-8"
            >
              <p className="text-sm text-on-surface-variant line-through decoration-outline/60">
                <span className="sr-only">Instead of: </span>
                {row.before}
              </p>
              <div>
                <h3 className="font-display text-base font-semibold text-on-surface">
                  {row.after}
                </h3>
                <p className="mt-1.5 text-sm leading-relaxed text-pretty text-on-surface-variant">
                  {row.detail}
                </p>
              </div>
            </li>
          ))}
        </ul>
      </div>
    </Section>
  );
}
