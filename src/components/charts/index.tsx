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
import type { EquityPoint, RBucket } from "@/lib/types";
import { compactCurrency } from "@/lib/format";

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
        <CartesianGrid stroke="var(--color-outline-variant)" strokeOpacity={0.4} vertical={false} />
        <XAxis dataKey="date" tick={axisStyle} tickLine={false} axisLine={false} minTickGap={48} />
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
        <CartesianGrid stroke="var(--color-outline-variant)" strokeOpacity={0.4} vertical={false} />
        <XAxis dataKey="date" tick={axisStyle} tickLine={false} axisLine={false} minTickGap={60} />
        <YAxis
          tick={axisStyle}
          tickLine={false}
          axisLine={false}
          width={48}
          tickFormatter={(v: number) => `${v}%`}
        />
        <Tooltip
          contentStyle={tooltipStyle}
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
        <CartesianGrid stroke="var(--color-outline-variant)" strokeOpacity={0.4} vertical={false} />
        <XAxis dataKey="bucket" tick={axisStyle} tickLine={false} axisLine={false} />
        <YAxis tick={axisStyle} tickLine={false} axisLine={false} width={32} />
        <Tooltip cursor={{ fill: "var(--color-surface-container-high)" }} contentStyle={tooltipStyle} />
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

export function Sparkline({ data, positive = true }: { data: EquityPoint[]; positive?: boolean }) {
  return (
    <ResponsiveContainer width="100%" height={48}>
      <LineChart data={data} margin={{ top: 4, right: 0, left: 0, bottom: 0 }}>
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
        <CartesianGrid stroke="var(--color-outline-variant)" strokeOpacity={0.4} vertical={false} />
        <XAxis dataKey="month" tick={axisStyle} tickLine={false} axisLine={false} />
        <YAxis
          tick={axisStyle}
          tickLine={false}
          axisLine={false}
          width={40}
          tickFormatter={(v: number) => `${v}%`}
        />
        <Tooltip cursor={{ fill: "var(--color-surface-container-high)" }} contentStyle={tooltipStyle} />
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
        <CartesianGrid stroke="var(--color-outline-variant)" strokeOpacity={0.4} />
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

export const comparisonColors = [
  "var(--color-primary)",
  "var(--color-secondary)",
  "var(--color-warning)",
];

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
        <CartesianGrid stroke="var(--color-outline-variant)" strokeOpacity={0.4} vertical={false} />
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

/** Adherence score over time — used on the Analytics "Adherence" tab. */
export function AdherenceTrendChart({
  data,
  height = 260,
}: {
  data: { date: string; score: number }[];
  height?: number;
}) {
  const points = data.map((d) => ({
    ...d,
    label: new Date(d.date).toLocaleDateString("en-US", { month: "short", day: "numeric" }),
  }));
  return (
    <ResponsiveContainer width="100%" height={height}>
      <LineChart data={points} margin={{ top: 8, right: 8, left: 0, bottom: 0 }}>
        <CartesianGrid stroke="var(--color-outline-variant)" strokeOpacity={0.4} vertical={false} />
        <XAxis dataKey="label" tick={axisStyle} tickLine={false} axisLine={false} minTickGap={32} />
        <YAxis
          tick={axisStyle}
          tickLine={false}
          axisLine={false}
          width={44}
          domain={[40, 100]}
          tickFormatter={(v: number) => `${v}%`}
        />
        <Tooltip contentStyle={tooltipStyle} formatter={(value: number) => [`${value}%`, "Adherence"]} />
        <Line
          type="monotone"
          dataKey="score"
          stroke="var(--color-primary)"
          strokeWidth={2}
          dot={{ r: 2, fill: "var(--color-primary)" }}
        />
      </LineChart>
    </ResponsiveContainer>
  );
}

/** Generic labelled net-R bar chart — session / weekday / month DNA views. */
export function NetRBarChart({
  data,
  height = 220,
}: {
  data: { label: string; netR: number }[];
  height?: number;
}) {
  return (
    <ResponsiveContainer width="100%" height={height}>
      <BarChart data={data} margin={{ top: 8, right: 8, left: 0, bottom: 0 }}>
        <CartesianGrid stroke="var(--color-outline-variant)" strokeOpacity={0.4} vertical={false} />
        <XAxis dataKey="label" tick={axisStyle} tickLine={false} axisLine={false} />
        <YAxis
          tick={axisStyle}
          tickLine={false}
          axisLine={false}
          width={44}
          tickFormatter={(v: number) => `${v}R`}
        />
        <Tooltip contentStyle={tooltipStyle} formatter={(value: number) => [`${value}R`, "Net R"]} />
        <Bar dataKey="netR" radius={[3, 3, 0, 0]}>
          {data.map((entry) => (
            <Cell
              key={entry.label}
              fill={entry.netR >= 0 ? "var(--color-secondary)" : "var(--color-destructive)"}
            />
          ))}
        </Bar>
      </BarChart>
    </ResponsiveContainer>
  );
}
