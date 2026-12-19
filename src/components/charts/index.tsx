import {
  Area,
  AreaChart,
  Bar,
  BarChart,
  CartesianGrid,
  Cell,
  Line,
  LineChart,
  ResponsiveContainer,
  Scatter,
  ScatterChart,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import type { AdherenceTrendPoint, EquityPoint, RBucket } from "@/lib/types";
import { compactCurrency, shortDate } from "@/lib/format";
import { axisStyle, comparisonColors, gridProps, tooltipStyle } from "./chrome";

/**
 * Date ticks for curves whose points carry either a calendar date or a full ISO timestamp.
 * Backtest equity points are bar timestamps (`2025-03-27T22:00:00.000Z`), and printing
 * those raw filled the axis with 24-character labels. Anything that does not look like a
 * date passes through untouched, so an index-keyed curve still reads as before.
 */
const ISO_DATE = /^\d{4}-\d{2}-\d{2}/;
const dateTick = (value: unknown) =>
  typeof value === "string" && ISO_DATE.test(value) ? shortDate(value) : String(value);

export function EquityCurveChart({ data, height = 300 }: { data: EquityPoint[]; height?: number }) {
  return (
    <ResponsiveContainer width="100%" height={height}>
      <AreaChart data={data} margin={{ top: 8, right: 8, left: 0, bottom: 0 }}>
        <defs>
          <linearGradient id="equityFill" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor="var(--color-primary)" stopOpacity={0.28} />
            <stop offset="100%" stopColor="var(--color-primary)" stopOpacity={0} />
          </linearGradient>
        </defs>
        <CartesianGrid {...gridProps} />
        <XAxis
          dataKey="date"
          tick={axisStyle}
          tickLine={false}
          axisLine={false}
          minTickGap={48}
          tickFormatter={dateTick}
        />
        <YAxis
          tick={axisStyle}
          tickLine={false}
          axisLine={false}
          width={58}
          domain={["dataMin", "dataMax"]}
          tickFormatter={(v: number) => compactCurrency(v)}
        />
        <Tooltip
          contentStyle={tooltipStyle}
          labelFormatter={dateTick}
          formatter={(value: number) => [compactCurrency(value), "Equity"]}
        />
        <Area
          type="monotone"
          dataKey="equity"
          stroke="var(--color-primary)"
          strokeWidth={2}
          fill="url(#equityFill)"
        />
      </AreaChart>
    </ResponsiveContainer>
  );
}

export function DrawdownChart({ data, height = 180 }: { data: EquityPoint[]; height?: number }) {
  return (
    <ResponsiveContainer width="100%" height={height}>
      <AreaChart data={data} margin={{ top: 8, right: 8, left: 0, bottom: 0 }}>
        <defs>
          <linearGradient id="ddFill" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor="var(--color-destructive)" stopOpacity={0.05} />
            <stop offset="100%" stopColor="var(--color-destructive)" stopOpacity={0.3} />
          </linearGradient>
        </defs>
        <CartesianGrid {...gridProps} />
        <XAxis
          dataKey="date"
          tick={axisStyle}
          tickLine={false}
          axisLine={false}
          minTickGap={60}
          tickFormatter={dateTick}
        />
        <YAxis
          tick={axisStyle}
          tickLine={false}
          axisLine={false}
          width={48}
          tickFormatter={(v: number) => `${v}%`}
        />
        <Tooltip
          contentStyle={tooltipStyle}
          labelFormatter={dateTick}
          formatter={(value: number) => [`${value.toFixed(2)}%`, "Drawdown"]}
        />
        <Area
          type="monotone"
          dataKey="drawdownPct"
          stroke="var(--color-destructive)"
          strokeWidth={1.5}
          fill="url(#ddFill)"
        />
      </AreaChart>
    </ResponsiveContainer>
  );
}

export function RDistributionChart({ data, height = 200 }: { data: RBucket[]; height?: number }) {
  return (
    <ResponsiveContainer width="100%" height={height}>
      <BarChart data={data} margin={{ top: 8, right: 8, left: 0, bottom: 0 }}>
        <CartesianGrid {...gridProps} />
        <XAxis dataKey="bucket" tick={axisStyle} tickLine={false} axisLine={false} />
        <YAxis tick={axisStyle} tickLine={false} axisLine={false} width={32} />
        <Tooltip
          cursor={{ fill: "var(--color-surface-container-high)" }}
          contentStyle={tooltipStyle}
        />
        <Bar dataKey="count" radius={[3, 3, 0, 0]}>
          {data.map((entry) => (
            <Cell
              key={entry.bucket}
              fill={
                entry.bucket.startsWith("-")
                  ? "var(--color-destructive)"
                  : entry.bucket === "0R"
                    ? "var(--color-outline)"
                    : "var(--color-secondary)"
              }
            />
          ))}
        </Bar>
      </BarChart>
    </ResponsiveContainer>
  );
}

export function Sparkline({
  data,
  positive = true,
  height = 48,
}: {
  data: EquityPoint[];
  positive?: boolean;
  height?: number;
}) {
  return (
    <ResponsiveContainer width="100%" height={height}>
      <LineChart data={data} margin={{ top: 4, right: 0, left: 0, bottom: 0 }}>
        {/* Scaled to the curve's own range: from zero, a ±10% equity path is a flat line. */}
        <YAxis hide domain={["dataMin", "dataMax"]} />
        <Line
          type="monotone"
          dataKey="equity"
          dot={false}
          strokeWidth={1.5}
          stroke={positive ? "var(--color-secondary)" : "var(--color-destructive)"}
        />
      </LineChart>
    </ResponsiveContainer>
  );
}

export function MonthlyReturnsChart({
  data,
  height = 220,
}: {
  data: { month: string; returnPct: number }[];
  height?: number;
}) {
  return (
    <ResponsiveContainer width="100%" height={height}>
      <BarChart data={data} margin={{ top: 8, right: 8, left: 0, bottom: 0 }}>
        <CartesianGrid {...gridProps} />
        <XAxis dataKey="month" tick={axisStyle} tickLine={false} axisLine={false} />
        <YAxis
          tick={axisStyle}
          tickLine={false}
          axisLine={false}
          width={40}
          tickFormatter={(v: number) => `${v}%`}
        />
        <Tooltip
          cursor={{ fill: "var(--color-surface-container-high)" }}
          contentStyle={tooltipStyle}
        />
        <Bar dataKey="returnPct" radius={[3, 3, 0, 0]}>
          {data.map((d) => (
            <Cell
              key={d.month}
              fill={d.returnPct >= 0 ? "var(--color-secondary)" : "var(--color-destructive)"}
            />
          ))}
        </Bar>
      </BarChart>
    </ResponsiveContainer>
  );
}

export function VolatilityScatter({
  data,
  height = 240,
}: {
  data: { volatility: number; expectancy: number; label: string }[];
  height?: number;
}) {
  return (
    <ResponsiveContainer width="100%" height={height}>
      <ScatterChart margin={{ top: 8, right: 12, left: 0, bottom: 8 }}>
        <CartesianGrid {...gridProps} vertical />
        <XAxis
          type="number"
          dataKey="volatility"
          name="ATR percentile"
          tick={axisStyle}
          tickLine={false}
          axisLine={false}
          domain={[0, 100]}
        />
        <YAxis
          type="number"
          dataKey="expectancy"
          name="Expectancy (R)"
          tick={axisStyle}
          tickLine={false}
          axisLine={false}
          width={48}
        />
        <Tooltip contentStyle={tooltipStyle} cursor={{ strokeDasharray: "3 3" }} />
        <Scatter data={data} fill="var(--color-primary)" />
      </ScatterChart>
    </ResponsiveContainer>
  );
}

/** Overlays several equity curves normalised to % growth so runs of different sizes compare fairly. */
export function ComparisonEquityChart({
  series,
  height = 300,
}: {
  series: { key: string; name: string; points: EquityPoint[] }[];
  height?: number;
}) {
  const length = Math.max(0, ...series.map((s) => s.points.length));
  const rows = Array.from({ length }, (_, index) => {
    const row: Record<string, number | string> = { index };
    for (const s of series) {
      const base = s.points[0]?.equity ?? 0;
      const point = s.points[index];
      if (point && base) row[s.key] = Math.round(((point.equity - base) / base) * 1000) / 10;
    }
    return row;
  });

  return (
    <ResponsiveContainer width="100%" height={height}>
      <LineChart data={rows} margin={{ top: 8, right: 8, left: 0, bottom: 0 }}>
        <CartesianGrid {...gridProps} />
        <XAxis dataKey="index" tick={axisStyle} tickLine={false} axisLine={false} minTickGap={48} />
        <YAxis
          tick={axisStyle}
          tickLine={false}
          axisLine={false}
          width={52}
          tickFormatter={(v: number) => `${v}%`}
        />
        <Tooltip
          contentStyle={tooltipStyle}
          formatter={(value: number, name: string) => [`${Number(value).toFixed(1)}%`, name]}
          labelFormatter={(label) => `Trade ${label}`}
        />
        {series.map((s, i) => (
          <Line
            key={s.key}
            type="monotone"
            dataKey={s.key}
            name={s.name}
            dot={false}
            strokeWidth={2}
            connectNulls
            stroke={comparisonColors[i % comparisonColors.length]}
          />
        ))}
      </LineChart>
    </ResponsiveContainer>
  );
}

/** Signed net-R bars over an arbitrary label axis — the DNA timing grids (hour, weekday, month)
 *  all share this shape. Callers normalise to { label, netR } first rather than passing a dataKey,
 *  which keeps the axis and the Cell colouring in agreement. formatLabel defaults to identity
 *  rather than staying undefined: exactOptionalPropertyTypes rejects forwarding `T | undefined`
 *  into recharts' tickFormatter, which declares no undefined of its own. */
export function NetRBarChart({
  data,
  height = 200,
  formatLabel = (label: string) => label,
}: {
  data: { label: string; netR: number }[];
  height?: number;
  formatLabel?: (label: string) => string;
}) {
  return (
    <ResponsiveContainer width="100%" height={height}>
      <BarChart data={data} margin={{ top: 8, right: 8, left: 0, bottom: 0 }}>
        <CartesianGrid {...gridProps} />
        <XAxis
          dataKey="label"
          tick={axisStyle}
          tickLine={false}
          axisLine={false}
          tickFormatter={formatLabel}
        />
        <YAxis
          tick={axisStyle}
          tickLine={false}
          axisLine={false}
          width={44}
          tickFormatter={(v: number) => `${v}R`}
        />
        <Tooltip
          cursor={{ fill: "var(--color-surface-container-high)" }}
          contentStyle={tooltipStyle}
          formatter={(value: number) => [`${value > 0 ? "+" : ""}${value.toFixed(2)}R`, "Net R"]}
          labelFormatter={(label: string) => formatLabel(label)}
        />
        <Bar dataKey="netR" radius={[3, 3, 0, 0]}>
          {data.map((d) => (
            <Cell
              key={d.label}
              fill={d.netR >= 0 ? "var(--color-secondary)" : "var(--color-destructive)"}
            />
          ))}
        </Bar>
      </BarChart>
    </ResponsiveContainer>
  );
}

/** Rule-adherence score per logged trade, oldest to newest. Fixed 0–100 domain so the
 *  slope reads as discipline drift rather than being rescaled by the visible range. */
export function AdherenceTrendChart({
  data,
  height = 240,
}: {
  data: AdherenceTrendPoint[];
  height?: number;
}) {
  return (
    <ResponsiveContainer width="100%" height={height}>
      <LineChart data={data} margin={{ top: 8, right: 24, left: 0, bottom: 0 }}>
        <CartesianGrid {...gridProps} />
        <XAxis
          dataKey="date"
          tick={axisStyle}
          tickLine={false}
          axisLine={false}
          minTickGap={32}
          tickFormatter={(value: string) => shortDate(value)}
        />
        <YAxis
          tick={axisStyle}
          tickLine={false}
          axisLine={false}
          width={44}
          domain={[0, 100]}
          tickFormatter={(value: number) => `${value}%`}
        />
        <Tooltip
          contentStyle={tooltipStyle}
          formatter={(value: number) => [`${value}%`, "Adherence"]}
          labelFormatter={(label: string) => shortDate(label)}
        />
        {/* Straight segments: each point is one trade's score, and a smoothed curve
            would draw dips below the lowest real score between two trades. */}
        <Line
          type="linear"
          dataKey="score"
          strokeWidth={2}
          stroke="var(--color-primary)"
          dot={{ r: 3, fill: "var(--color-primary)", strokeWidth: 0 }}
        />
      </LineChart>
    </ResponsiveContainer>
  );
}

/** How many logged trades fall in each adherence band. Red below 75%, green at 85%+. */
export function AdherenceDistributionChart({
  data,
  height = 200,
}: {
  data: { bucket: string; count: number }[];
  height?: number;
}) {
  return (
    <ResponsiveContainer width="100%" height={height}>
      <BarChart data={data} margin={{ top: 8, right: 8, left: 0, bottom: 0 }}>
        <CartesianGrid {...gridProps} />
        <XAxis dataKey="bucket" tick={axisStyle} tickLine={false} axisLine={false} />
        <YAxis
          tick={axisStyle}
          tickLine={false}
          axisLine={false}
          width={32}
          allowDecimals={false}
        />
        <Tooltip
          cursor={{ fill: "var(--color-surface-container-high)" }}
          contentStyle={tooltipStyle}
          formatter={(value: number) => [value, "Trades"]}
        />
        <Bar dataKey="count" radius={[3, 3, 0, 0]}>
          {data.map((entry, i) => (
            <Cell
              key={entry.bucket}
              fill={
                i <= 1
                  ? "var(--color-destructive)"
                  : i === 2
                    ? "var(--color-outline)"
                    : "var(--color-secondary)"
              }
            />
          ))}
        </Bar>
      </BarChart>
    </ResponsiveContainer>
  );
}
