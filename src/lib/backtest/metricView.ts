/**
 * Rendering a stored metric through its audit (FFB-012): a metric the audit marks undefined
 * or not meaningful is shown as "n/a" with the reason, never as the stand-in number stored
 * for it (0, or the 100 cap). Old runs without a stored audit get one computed on read.
 */
import type { Backtest } from "../types";
import type { MetricAuditRecord } from "../types/quant";
import { auditMetrics, type MetricKey } from "./metricAudit";

export function auditFor(backtest: Backtest): MetricAuditRecord {
  const stored = backtest.diagnostics?.metricAudit;
  if (stored) return stored;
  return auditMetrics({
    metrics: backtest.metrics,
    trades: backtest.trades,
    initialCapital: backtest.initialCapital,
    periodStart: backtest.periodStart,
    periodEnd: backtest.periodEnd,
    // Runs before engine 1.5.0 were always sized risk-normalised.
    moneyIndicative: backtest.diagnostics?.sizing?.indicative ?? true,
  });
}

export interface MetricText {
  text: string;
  /** Why it is withheld, or its caveats; null when there is nothing to add. */
  note: string | null;
  available: boolean;
}

export function metricText(
  audit: MetricAuditRecord,
  key: MetricKey,
  formatted: string,
): MetricText {
  const a = audit.metrics[key];
  if (a && a.status !== "ok") return { text: "n/a", note: a.reason, available: false };
  return { text: formatted, note: a?.caveats.length ? a.caveats.join(" ") : null, available: true };
}

/** Money in the run's account currency; USD (or unknown) uses the app's $ formatter. */
export function moneyLabel(
  value: number,
  accountCurrency: string | null | undefined,
  usd: (v: number) => string,
): string {
  if (!accountCurrency || accountCurrency === "USD") return usd(value);
  return `${value.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ${accountCurrency}`;
}
