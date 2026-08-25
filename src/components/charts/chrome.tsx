import { CartesianGrid } from "recharts";

/**
 * The furniture every chart draws around its data: axis text, tooltip surface, gridlines.
 *
 * These lived twice — once in the chart barrel and once re-declared verbatim in
 * MonteCarloChart.tsx, whose comment noted it could not reach the barrel's copies without
 * pulling every other chart into its bundle. A leaf module both can import costs nothing and
 * removes the drift: a change here reaches both, which is what that comment asked for.
 */

export const axisStyle = {
  fontSize: 11,
  fontFamily: "JetBrains Mono, monospace",
  fill: "var(--color-on-surface-variant)",
};

export const tooltipStyle = {
  backgroundColor: "var(--color-surface-container-high)",
  border: "1px solid var(--color-outline-variant)",
  borderRadius: 8,
  fontSize: 12,
  fontFamily: "JetBrains Mono, monospace",
  color: "var(--color-on-surface)",
};

/**
 * Horizontal rules behind the plot, defined once rather than at twelve call sites.
 *
 * Every one of those sites carried `strokeOpacity={0.4}` over `--outline-variant`, which
 * composites to roughly 1.11:1 against the panel in dark and 1.27:1 in light — under the
 * ~1.2:1 that dark dashboards conventionally give a gridline, so the rules were paying for
 * themselves in DOM and returning nothing you could actually see. At full strength the same
 * token reads 1.34:1 dark and 1.89:1 light: enough to carry the eye across to a value,
 * still quiet enough that the series stays the loudest thing in the panel.
 *
 * Deliberately not raised further. WCAG 1.4.11's 3:1 floor covers content, and the axis tick
 * labels carry the numbers here, so a gridline is decoration; taking it to `--outline` (4.63:1)
 * would give the chart the glowing-trading-terminal look the design direction rules out.
 *
 * `vertical` is off by default because a time or category axis has no meaningful position
 * between two ticks. The volatility scatter turns it on, where both axes are continuous.
 */
export function ChartGrid({ vertical = false }: { vertical?: boolean }) {
  return <CartesianGrid stroke="var(--color-outline-variant)" vertical={vertical} />;
}
