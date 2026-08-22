import {
  Area,
  Bar,
  BarChart,
  CartesianGrid,
  Cell,
  ComposedChart,
  Line,
  ReferenceLine,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import type { MonteCarloBand, MonteCarloBucket } from "@/lib/types";
import { compactCurrency, percent } from "@/lib/format";

/* The chart barrel owns these two constants, but a component outside it cannot import them
 * without editing the barrel and colliding with the other agents working in this tree, so
 * they are re-declared verbatim here. Any change to the barrel's version belongs here too. */
const axisStyle = {
  fontSize: 11,
  fontFamily: "JetBrains Mono, monospace",
  fill: "var(--color-on-surface-variant)",
};

const tooltipStyle = {
  backgroundColor: "var(--color-surface-container-high)",
  border: "1px solid var(--color-outline-variant)",
  borderRadius: 8,
  fontSize: 12,
  fontFamily: "JetBrains Mono, monospace",
  color: "var(--color-on-surface)",
};

/**
 * Recharts hands a ranged <Area> its raw [low, high] tuple rather than a scalar, so a plain
 * number formatter would render "12000,48000" into the tooltip. Collapsing the tuple to a
 * spread also keeps the internal `outer`/`inner` dataKeys out of the user's view — each series
 * carries a `name` in plain words and this returns that name unchanged.
 */
const fanTooltipFormatter = (
  value: number | (number | string)[],
  name: string,
): [string, string] => {
  if (Array.isArray(value)) {
    const low = value[0];
    const high = value[1];
    if (low === undefined || high === undefined) return ["—", name];
    return [`${compactCurrency(Number(low))} – ${compactCurrency(Number(high))}`, name];
  }
  return [compactCurrency(value), name];
};

/**
 * The p5–p95 spread, the two reference lines and the median all have to fit, and recharts'
 * "dataMin"/"dataMax" only look at the plotted series — a starting balance or an observed
 * result outside the simulated cloud would be clipped off the axis and silently disappear.
 */
const fanDomain = (bands: MonteCarloBand[], ...marks: number[]): [number, number] => {
  const values = [...marks];
  for (const band of bands) values.push(band.p5, band.p95);
  const low = Math.min(...values);
  const high = Math.max(...values);
  const pad = (high - low) * 0.06 || Math.abs(high) * 0.05 || 1;
  return [low - pad, high + pad];
};

export function MonteCarloFanChart({
  bands,
  startingEquity,
  observedFinalEquity,
  height = 320,
}: {
  bands: MonteCarloBand[];
  startingEquity: number;
  observedFinalEquity: number;
  height?: number;
}) {
  /* Ranged areas (a [low, high] tuple per row) rather than stacked segment heights: the
   * stacked fallback needs an invisible p5 baseline and turns every tooltip value into a
   * segment height, which then has to be added back up to mean anything. */
  const rows = bands.map((band) => ({
    trade: band.trade,
    outer: [band.p5, band.p95],
    inner: [band.p25, band.p75],
    median: band.p50,
  }));

  return (
    <ResponsiveContainer width="100%" height={height}>
      <ComposedChart data={rows} margin={{ top: 8, right: 8, left: 0, bottom: 0 }}>
        <CartesianGrid stroke="var(--color-outline-variant)" strokeOpacity={0.4} vertical={false} />
        <XAxis dataKey="trade" tick={axisStyle} tickLine={false} axisLine={false} minTickGap={32} />
        <YAxis
          tick={axisStyle}
          tickLine={false}
          axisLine={false}
          width={58}
          domain={fanDomain(bands, startingEquity, observedFinalEquity)}
          tickFormatter={(value: number) => compactCurrency(value)}
        />
        <Tooltip
          contentStyle={tooltipStyle}
          formatter={fanTooltipFormatter}
          labelFormatter={(label: number) =>
            label === 0 ? "Starting balance" : `After ${label} trades`
          }
        />
        <Area
          type="monotone"
          dataKey="outer"
          name="5th–95th"
          stroke="none"
          fill="var(--color-primary)"
          fillOpacity={0.1}
          isAnimationActive={false}
        />
        <Area
          type="monotone"
          dataKey="inner"
          name="25th–75th"
          stroke="none"
          fill="var(--color-primary)"
          fillOpacity={0.22}
          isAnimationActive={false}
        />
        <Line
          type="monotone"
          dataKey="median"
          name="Median"
          dot={false}
          strokeWidth={2}
          stroke="var(--color-primary)"
          isAnimationActive={false}
        />
        <ReferenceLine
          y={startingEquity}
          stroke="var(--color-outline)"
          strokeDasharray="4 4"
          label={{
            value: "Break even",
            position: "insideBottomLeft",
            fill: "var(--color-on-surface-variant)",
            fontSize: 11,
          }}
        />
        <ReferenceLine
          y={observedFinalEquity}
          stroke="var(--color-warning)"
          strokeDasharray="2 3"
          label={{
            value: "The run that happened",
            position: "insideTopLeft",
            fill: "var(--color-warning)",
            fontSize: 11,
          }}
        />
      </ComposedChart>
    </ResponsiveContainer>
  );
}

/** Losing buckets have to read as losing, so return tone colours by the bucket's lower edge. */
const bucketFill = (bucket: MonteCarloBucket, tone: "return" | "drawdown" | "neutral") => {
  if (tone === "drawdown") return "var(--color-destructive)";
  if (tone === "neutral") return "var(--color-primary)";
  return bucket.from >= 0 ? "var(--color-secondary)" : "var(--color-destructive)";
};

export function MonteCarloDistributionChart({
  data,
  height = 220,
  tone = "neutral",
}: {
  data: MonteCarloBucket[];
  height?: number;
  tone?: "return" | "drawdown" | "neutral";
}) {
  /* The axis can only carry each bucket's lower edge — twelve full ranges will not fit — so the
   * tooltip rebuilds the closed range from `from`/`to`, and carries the raw path count because a
   * tidy share of 10,000 paths hides how few paths it actually stands for. Keyed by label since
   * that is what recharts hands back as the category. */
  const bucketByLabel = new Map(data.map((bucket) => [bucket.label, bucket]));

  return (
    <ResponsiveContainer width="100%" height={height}>
      <BarChart data={data} margin={{ top: 8, right: 8, left: 0, bottom: 0 }}>
        <CartesianGrid stroke="var(--color-outline-variant)" strokeOpacity={0.4} vertical={false} />
        <XAxis dataKey="label" tick={axisStyle} tickLine={false} axisLine={false} />
        <YAxis
          tick={axisStyle}
          tickLine={false}
          axisLine={false}
          width={40}
          tickFormatter={(value: number) => `${value}%`}
        />
        <Tooltip
          cursor={{ fill: "var(--color-surface-container-high)" }}
          contentStyle={tooltipStyle}
          formatter={(value: number) => [percent(value), "Share of paths"]}
          labelFormatter={(label: string) => {
            const bucket = bucketByLabel.get(label);
            if (!bucket) return label;
            return `${bucket.from}% to ${bucket.to}% · ${bucket.paths.toLocaleString()} paths`;
          }}
        />
        <Bar dataKey="sharePct" radius={[3, 3, 0, 0]} isAnimationActive={false}>
          {data.map((bucket) => (
            <Cell key={bucket.label} fill={bucketFill(bucket, tone)} />
          ))}
        </Bar>
      </BarChart>
    </ResponsiveContainer>
  );
}

export function WorstStreakChart({
  data,
  observed,
  height = 220,
}: {
  data: { length: number; probabilityPct: number }[];
  observed: number;
  height?: number;
}) {
  return (
    <ResponsiveContainer width="100%" height={height}>
      <BarChart data={data} margin={{ top: 8, right: 8, left: 0, bottom: 0 }}>
        <CartesianGrid stroke="var(--color-outline-variant)" strokeOpacity={0.4} vertical={false} />
        <XAxis
          dataKey="length"
          tick={axisStyle}
          tickLine={false}
          axisLine={false}
          tickFormatter={(value: number) => `${value}`}
        />
        <YAxis
          tick={axisStyle}
          tickLine={false}
          axisLine={false}
          width={40}
          tickFormatter={(value: number) => `${value}%`}
        />
        <Tooltip
          cursor={{ fill: "var(--color-surface-container-high)" }}
          contentStyle={tooltipStyle}
          formatter={(value: number) => [percent(value), "Chance"]}
          labelFormatter={(label: number) => `${label} ${label === 1 ? "loss" : "losses"} in a row`}
        />
        {/* The single highlighted bar is the reason this chart exists: it places the streak the
         * trader actually lived through inside the distribution of ordinary outcomes. An observed
         * length outside the plotted range highlights nothing, which is the honest result. */}
        <Bar dataKey="probabilityPct" radius={[3, 3, 0, 0]} isAnimationActive={false}>
          {data.map((row) => (
            <Cell
              key={row.length}
              fill={row.length === observed ? "var(--color-warning)" : "var(--color-outline)"}
            />
          ))}
        </Bar>
      </BarChart>
    </ResponsiveContainer>
  );
}
