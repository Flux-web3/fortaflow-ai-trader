import type { LucideIcon } from "lucide-react";
import { Brain, ClipboardList, Eye } from "lucide-react";
import { Section, SectionHeading } from "./_shared";

/**
 * The problem framing — deliberately the quietest section on the page.
 *
 * The argument here is epistemic, not emotional: informal review isn't a
 * measurement. That case is stronger stated plainly than dramatised, so there is
 * no fear-mongering, no "most traders fail" statistic (we have no honest source
 * for one), and no call to action. The reader should arrive at the next section
 * already wanting a repeatable test.
 */

type Gap = {
  icon: LucideIcon;
  title: string;
  body: string;
};

const GAPS: ReadonlyArray<Gap> = [
  {
    icon: Brain,
    title: "Recall is not a record",
    body: "Memory over-weights the most recent trade and the most dramatic one. A logged history weights every trade equally, which is the only condition under which an average means anything.",
  },
  {
    icon: Eye,
    title: "A screenshot is one sample",
    body: "A folder of good charts describes the times a rule worked. It says nothing about how that same rule behaved across every occurrence, including the ones nobody screenshots.",
  },
  {
    icon: ClipboardList,
    title: "Unwritten rules can't be tested",
    body: "If the entry condition exists only as a feeling, there is nothing to run over history, nothing to measure, and no way to tell a small adjustment from a different strategy.",
  },
];

export function Problem({ tone }: { tone?: "base" | "alt" | undefined }) {
  return (
    <Section labelledBy="problem-title" {...(tone ? { tone } : {})}>
      <SectionHeading
        id="problem-title"
        eyebrow="The gap"
        title="An idea isn't evidence."
        lead="Most strategies are judged on memory, a handful of saved screenshots and the mood of the last few trades. That is a recollection, not a measurement — and a recollection can't tell you whether a rule works or whether you simply remember the times it did. FortaFlow replaces that with a test you can repeat."
      />

      <ul className="mt-12 grid gap-6 md:grid-cols-3">
        {GAPS.map(({ icon: Icon, title, body }) => (
          <li
            key={title}
            className="rounded-xl border border-outline-variant bg-surface-container-low p-5 md:p-6"
          >
            <span
              aria-hidden
              className="inline-flex rounded-lg bg-surface-container p-2 text-primary"
            >
              <Icon className="h-5 w-5" strokeWidth={1.75} />
            </span>
            <h3 className="mt-4 font-display text-base font-semibold text-on-surface">{title}</h3>
            <p className="mt-2 text-sm leading-relaxed text-on-surface-variant">{body}</p>
          </li>
        ))}
      </ul>
    </Section>
  );
}
