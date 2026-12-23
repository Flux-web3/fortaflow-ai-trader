/**
 * The furniture every chart draws around its data: axis text, tooltip surface, gridlines.
 *
 * These lived twice — once in the chart barrel and once re-declared verbatim in
 * MonteCarloChart.tsx, whose comment noted it could not reach the barrel's copies without
 * pulling every other chart into its bundle. A leaf module both can import costs nothing and
 * removes the drift: a change here reaches both, which is what that comment asked for.
 *
 * Everything here is a plain props object, and this file deliberately does not import from
 * `recharts` at all. That is a hard constraint, not a style preference — see `gridProps`.
 */

export const axisStyle = {
  fontSize: 11,
  fontFamily: "'JetBrains Mono Variable', monospace",
  fill: "var(--color-on-surface-variant)",
};

export const tooltipStyle = {
  backgroundColor: "var(--color-surface-dialog)",
  border: "1px solid var(--color-outline-variant)",
  borderRadius: 8,
  boxShadow: "var(--shadow-elevation-2)",
  padding: "8px 10px",
  fontSize: 12,
  fontFamily: "'JetBrains Mono Variable', monospace",
  color: "var(--color-on-surface)",
};

/**
 * Horizontal rules behind the plot, defined once rather than at twelve call sites.
 *
 * ── WHY THIS IS A PROPS OBJECT AND NOT A `<ChartGrid />` COMPONENT ─────────────────
 *
 * It was a component for exactly one commit, and that commit silently removed every
 * gridline from all eleven charts in the app. Recharts 2.x does not render its children;
 * it *inspects* them. `generateCategoricalChart` walks the element list and matches each
 * child against a known set by `type.displayName` — `CartesianGrid.displayName` is the
 * literal string `'CartesianGrid'` — then draws the grid itself from the axis scales it
 * has computed. A child whose type it does not recognise is not an error and not a
 * fallback render: it is dropped. So `<ChartGrid />` type-checked, linted, built, passed
 * 1012 tests, and produced charts with no grid, which only a DOM probe against the
 * deployed page could show.
 *
 * The rule this encodes: **every recharts primitive must appear as a literal JSX element,
 * directly inside its chart.** Share the props, never the element. `tests/architecture/
 * chart-grid.test.ts` holds the line.
 *
 * ── WHY FULL STROKE OPACITY ───────────────────────────────────────────────────────
 *
 * Every one of those sites used to carry `strokeOpacity={0.4}` over `--outline-variant`,
 * which composites to roughly 1.11:1 against the panel in dark and 1.27:1 in light —
 * under the ~1.2:1 that dark dashboards conventionally give a gridline, so the rules were
 * paying for themselves in DOM and returning nothing you could actually see. At full
 * strength the same token reads 1.34:1 dark and 1.89:1 light: enough to carry the eye
 * across to a value, still quiet enough that the series stays the loudest thing in the
 * panel.
 *
 * Deliberately not raised further. WCAG 1.4.11's 3:1 floor covers content, and the axis
 * tick labels carry the numbers here, so a gridline is decoration; taking it to
 * `--outline` (4.63:1) would give the chart the glowing-trading-terminal look the design
 * direction rules out.
 *
 * `vertical: false` because a time or category axis has no meaningful position between two
 * ticks. The volatility scatter overrides it with a trailing `vertical`, where both axes
 * are continuous.
 */
export const gridProps = {
  stroke: "var(--color-outline-variant)",
  vertical: false,
} as const;

/** Series colours for overlaid runs, in assignment order. */
export const comparisonColors = [
  "var(--color-primary)",
  "var(--color-secondary)",
  "var(--color-warning)",
];
