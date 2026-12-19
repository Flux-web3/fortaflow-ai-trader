import { Section, SectionHeading } from "./_shared";

/**
 * What is being built next — and only that.
 *
 * Every item here is (a) not available in the product today and (b) named in the
 * approved MVP positioning (Notion "4. Product Positioning", 19 Nov 2026 overlay). No
 * dates, because none are committed. The previous roadmap listed three capabilities that
 * had already shipped as unavailable; Capabilities now covers those.
 */
const ITEMS: ReadonlyArray<{ status: string; title: string; body: string }> = [
  {
    status: "In development",
    title: "Market Intelligence",
    body: "Read-only volume anomaly research for exchange-listed crypto spot and perpetual markets, with watchlists. Anomalies are evidence to investigate — not buy or sell instructions.",
  },
  {
    status: "In development",
    title: "Live alert monitoring",
    body: "Evaluating saved strategy conditions against live market data, so an alert you save today can notify you when its conditions are met.",
  },
  {
    status: "Planned",
    title: "Paper mode",
    body: "Forward-testing a strategy version in simulation only. No live orders are placed, modified or closed.",
  },
];

export function Roadmap() {
  return (
    <Section id="roadmap" labelledBy="roadmap-title">
      <div className="grid gap-12 lg:grid-cols-[minmax(0,5fr)_minmax(0,7fr)] lg:gap-16">
        <SectionHeading
          id="roadmap-title"
          eyebrow="Roadmap"
          title="What's next."
          lead="None of these are available yet, and no dates are promised. Everything above this section is in the product today."
        />

        <ol className="border-t border-outline-variant">
          {ITEMS.map((item) => (
            <li
              key={item.title}
              className="grid gap-2 border-b border-outline-variant py-6 sm:grid-cols-[9rem_minmax(0,1fr)] sm:gap-6"
            >
              <p className="pt-0.5">
                <span className="label-caps inline-flex items-center gap-1.5 rounded-full border border-dashed border-outline px-2.5 py-1 text-on-surface-variant">
                  {item.status}
                </span>
              </p>
              <div>
                <h3 className="font-display text-base font-semibold text-on-surface">
                  {item.title}
                </h3>
                <p className="mt-1.5 text-sm leading-relaxed text-pretty text-on-surface-variant">
                  {item.body}
                </p>
              </div>
            </li>
          ))}
        </ol>
      </div>
    </Section>
  );
}
