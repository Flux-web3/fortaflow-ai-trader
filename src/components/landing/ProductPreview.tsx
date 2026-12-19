import {
  Bell,
  BookOpen,
  Bot,
  Database,
  History,
  LayoutDashboard,
  LineChart,
  Network,
} from "lucide-react";
import { EquityCurveChart } from "@/components/charts";
import { FortaFlowMark } from "@/components/brand/FortaFlowLogo";
import { StatusPill } from "@/components/ui/status-pill";
import { cn } from "@/lib/utils";
import { ProductFrame } from "./_shared";
import { RUN_ASSUMPTIONS, RUN_METRICS, RUN_TRADES, RUN_V4_EQUITY } from "./demo-data";

/**
 * The hero's product visual: a recreation of the backtest result screen, inside the
 * app's real chrome.
 *
 * Recreated from the app's own components (the real `EquityCurveChart`, `StatusPill`,
 * the app's type roles and tokens) rather than a screenshot, so it can never drift from
 * the product's current look, stays sharp at every density, themes with the page, and
 * ships no image weight. The sidebar lists the app's real destinations in their real
 * order (see src/components/layout/nav.ts) — a preview that invented navigation would
 * be advertising screens that do not exist.
 *
 * Every number is illustrative and the frame says so.
 */

const NAV = [
  { label: "Dashboard", icon: LayoutDashboard },
  { label: "Strategies", icon: Network },
  { label: "Backtests", icon: History, active: true },
  { label: "Personal data", icon: Database },
  { label: "Journal", icon: BookOpen },
  { label: "Alerts", icon: Bell },
  { label: "Analytics", icon: LineChart },
  { label: "AI Coach", icon: Bot },
] as const;

const toneClass = {
  neutral: "text-on-surface",
  positive: "text-success",
  negative: "text-destructive",
} as const;

export function ProductPreview() {
  return (
    <ProductFrame
      crumbs={["Backtests", "EMA pullback v4 · BTC/USD · H4"]}
      status={<StatusPill status="complete" label="Complete" className="hidden sm:inline-flex" />}
      bodyClassName="p-0 md:p-0"
    >
      <div className="grid md:grid-cols-[176px_minmax(0,1fr)]">
        {/* The rail. Hidden below md, where the real app swaps it for a tab bar too. */}
        <nav
          aria-label="Preview navigation (illustrative)"
          className="hidden border-r border-outline-variant bg-sidebar p-3 md:block"
        >
          <div className="mb-4 flex items-center gap-2 px-2 pt-1">
            <FortaFlowMark className="h-5 w-5" label={null} />
            <span className="font-display text-sm font-semibold text-on-surface">FortaFlow</span>
          </div>
          <ul className="space-y-0.5">
            {NAV.map(({ label, icon: Icon, ...rest }) => {
              const active = "active" in rest;
              return (
                <li
                  key={label}
                  className={cn(
                    "relative flex items-center gap-2.5 rounded-md px-2 py-1.5 type-meta",
                    active
                      ? "bg-sidebar-accent font-medium text-on-surface"
                      : "text-sidebar-foreground",
                  )}
                >
                  {active ? (
                    <span
                      aria-hidden
                      className="absolute inset-y-1.5 left-0 w-0.5 rounded-full bg-primary"
                    />
                  ) : null}
                  <Icon aria-hidden className="h-3.5 w-3.5 shrink-0" />
                  {label}
                </li>
              );
            })}
          </ul>
        </nav>

        <div className="min-w-0 p-4 md:p-5">
          {/* KPI strip: one ruled row, not four boxed cards. */}
          <dl className="grid grid-cols-2 overflow-hidden rounded-lg border border-outline-variant bg-surface-container sm:grid-cols-4">
            {RUN_METRICS.map((metric, i) => (
              <div
                key={metric.label}
                className={cn(
                  "px-4 py-3",
                  i % 2 === 1 && "border-l border-outline-variant",
                  i >= 2 && "border-t border-outline-variant sm:border-t-0",
                  i === 2 && "sm:border-l",
                )}
              >
                <dt className="label-caps text-on-surface-variant">{metric.label}</dt>
                <dd className={cn("mt-2 type-metric", toneClass[metric.tone])}>{metric.value}</dd>
              </div>
            ))}
          </dl>

          <div className="mt-4 grid gap-4 lg:grid-cols-[minmax(0,1fr)_212px]">
            <div className="min-w-0 rounded-lg border border-outline-variant bg-surface-container p-3">
              <div className="mb-1 flex items-center justify-between px-1">
                <p className="label-caps text-on-surface-variant">Equity curve</p>
                <p className="type-meta text-on-surface-variant">96 trades · 24 months</p>
              </div>
              <div aria-hidden>
                <EquityCurveChart data={RUN_V4_EQUITY} height={196} />
              </div>
            </div>

            <div className="rounded-lg border border-outline-variant bg-surface-container p-3">
              <p className="label-caps px-1 text-on-surface-variant">Run assumptions</p>
              <dl className="mt-2 divide-y divide-outline-variant">
                {RUN_ASSUMPTIONS.map((row) => (
                  <div
                    key={row.label}
                    className="flex items-center justify-between gap-3 px-1 py-2"
                  >
                    <dt className="type-meta text-on-surface-variant">{row.label}</dt>
                    <dd className="data-mono type-meta text-right text-on-surface">{row.value}</dd>
                  </div>
                ))}
              </dl>
            </div>
          </div>

          <div className="mt-4 hidden overflow-hidden rounded-lg border border-outline-variant sm:block">
            <table className="w-full text-left">
              <caption className="sr-only">Illustrative recent trades from this run</caption>
              <thead className="bg-surface-container-high">
                <tr>
                  {["Entry time", "Side", "Entry", "Exit", "Result"].map((h, i) => (
                    <th
                      key={h}
                      scope="col"
                      className={cn(
                        "label-caps px-3 py-2 font-medium text-on-surface-variant",
                        i >= 2 && "text-right",
                      )}
                    >
                      {h}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody className="divide-y divide-outline-variant bg-surface-container">
                {RUN_TRADES.map((t) => (
                  <tr key={t.time}>
                    <td className="data-mono px-3 py-2 type-meta text-on-surface-variant">
                      {t.time}
                    </td>
                    <td className="px-3 py-2 type-meta text-on-surface">{t.side}</td>
                    <td className="data-mono px-3 py-2 text-right type-meta text-on-surface">
                      {t.entry}
                    </td>
                    <td className="data-mono px-3 py-2 text-right type-meta text-on-surface">
                      {t.exit}
                    </td>
                    <td
                      className={cn(
                        "data-mono px-3 py-2 text-right type-meta font-semibold",
                        toneClass[t.tone],
                      )}
                    >
                      {t.r}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      </div>
    </ProductFrame>
  );
}
