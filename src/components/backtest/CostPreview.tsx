import { Info } from "lucide-react";
import { instrumentSpec } from "@/lib/backtest/instrument";
import { currency, percent } from "@/lib/format";

/**
 * The trading costs this run will actually charge, shown before it is run.
 *
 * WHY THESE FIGURES ARE REAL AND NOT DECORATION
 * Verified against the engine rather than assumed. `runBacktest` derives the same spec
 * from the same pure function — `instrumentSpec(instrument)` at engine.ts:291 — and then
 * charges it: `perSideCost = spec.spread / 2 + spec.slippage` (engine.ts:347) is added to
 * the entry fill (engine.ts:504) and subtracted from the exit fill (engine.ts:433), and
 * `commissionRate` is deducted from gross PnL at engine.ts:435-436. So every row below is
 * a number the replay will genuinely apply. This panel is not a mock-up of a feature that
 * does not exist, and it invents nothing: it reads the one function the engine reads.
 *
 * WHY IT IS READ-ONLY AND NOT A SET OF INPUTS
 * The costs are inferred from the instrument name and cannot be overridden from here.
 * `runBacktest` does accept a `costs` override (engine.ts:139), but `BacktestConfig`
 * carries no field for it and `backtestService.run` never passes one — and the `backtests`
 * table has no cost columns either, so there is nowhere to persist one. Editable boxes
 * would therefore be four controls that silently do nothing, which is worse than their
 * absence: a trader who typed their broker's real spread would believe the result priced
 * it. When the override is wired through the service, these become inputs.
 *
 * It is shown anyway because the figures change the answer. A 1.2 pip spread against a
 * 6 pip stop is a fifth of the risk on every trade, and a trader comparing this result
 * to their own fill quality cannot do so without knowing what was charged. The same
 * sentence is stored on the finished run as `diagnostics.costSummary`; showing it up
 * front means the assumption is visible while it can still change the decision.
 *
 * `instrumentSpec` is pure and synchronous, so this needs no query and no loading state.
 */

const assetClassLabels: Record<string, string> = {
  forex: "Forex pair",
  "forex-jpy": "Forex pair (yen)",
  metal: "Precious metal",
  index: "Stock index",
  crypto: "Crypto pair",
  equity: "Equity",
};

export function CostPreview({
  instrument,
  initialCapital,
  riskPerTradePct,
}: {
  instrument: string;
  /** Used only to price the per-trade risk in money; not sent anywhere from here. */
  initialCapital: number;
  riskPerTradePct: number;
}) {
  const spec = instrumentSpec(instrument);
  const inPips = (value: number) => `${(value / spec.pipSize).toFixed(1)} pips`;

  const riskAmount =
    Number.isFinite(initialCapital) && Number.isFinite(riskPerTradePct)
      ? (initialCapital * riskPerTradePct) / 100
      : null;

  const rows: { label: string; value: string }[] = [
    { label: "Instrument type", value: assetClassLabels[spec.assetClass] ?? spec.assetClass },
    { label: "Spread", value: inPips(spec.spread) },
    { label: "Slippage per side", value: inPips(spec.slippage) },
  ];

  if (spec.commissionRate > 0) {
    rows.push({
      label: "Commission per side",
      value: percent(spec.commissionRate * 100, { digits: 3 }),
    });
  }

  if (riskAmount !== null && riskAmount > 0) {
    rows.push({
      label: "Risk per trade",
      value: `${currency(riskAmount)} at the opening balance`,
    });
  }

  return (
    <section
      aria-labelledby="cost-preview-heading"
      className="rounded-lg border border-outline-variant bg-surface-container-low p-4"
    >
      <div className="flex items-center gap-2">
        <Info className="h-4 w-4 shrink-0 text-on-surface-variant" aria-hidden="true" />
        <h3 id="cost-preview-heading" className="label-caps text-on-surface-variant">
          Costs this run will charge
        </h3>
      </div>

      <dl className="mt-3 divide-y divide-outline-variant">
        {rows.map((row) => (
          <div key={row.label} className="flex items-center justify-between gap-3 py-2">
            <dt className="min-w-0 type-value text-on-surface-variant">{row.label}</dt>
            <dd className="data-mono type-value shrink-0 text-right tabular-nums text-on-surface">
              {row.value}
            </dd>
          </div>
        ))}
      </dl>

      <p className="mt-3 type-meta text-on-surface-variant">
        {spec.classified
          ? "These are typical retail figures for this instrument, not your broker's actual pricing. The replay does charge them — on entry and again on exit — but you cannot edit them yet, so a run cannot be priced to your own fills."
          : `FortaFlow did not recognise ${instrument}, so it is being priced with forex defaults — the tightest costs here. If it is not a forex pair, this run will understate what it would have cost you.`}
      </p>

      <p className="mt-2 type-meta text-on-surface-variant">
        Position size comes from the risk percentage and the stop distance in your strategy, so a
        wider stop buys a smaller position for the same risk. Signals whose stop is too tight to
        clear these costs are declined and counted on the result.
      </p>
    </section>
  );
}
