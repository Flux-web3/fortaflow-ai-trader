import { Info } from "lucide-react";
import { costModelRecord, validateCosts, type CostInput } from "@/lib/backtest/costs";
import { instrumentSpec } from "@/lib/backtest/instrument";
import { currency } from "@/lib/format";

/**
 * The trading costs this run will actually charge, shown before it is run (FFB-010).
 *
 * Built from the same two functions the run uses: `validateCosts` turns the trader's
 * overrides into engine units and `costModelRecord` produces the record that is stored with
 * the run. So each row is exactly what the replay applies and what the reopened report will
 * show, labelled "your value" or "default estimate". Invalid input shows the defaults here;
 * the form's own validation reports the error and blocks the run.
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
  costs = {},
  accountCurrency,
}: {
  instrument: string;
  /** Used only to price the per-trade risk in money; not sent anywhere from here. */
  initialCapital: number;
  riskPerTradePct: number;
  costs?: CostInput;
  accountCurrency?: string;
}) {
  const spec = instrumentSpec(instrument);
  const checked = validateCosts(instrument, costs);
  const applied = checked.ok ? { ...spec, ...checked.overrides } : spec;
  const record = costModelRecord(instrument, applied, checked.ok ? checked.sources : {});

  const riskAmount =
    Number.isFinite(initialCapital) && Number.isFinite(riskPerTradePct)
      ? (initialCapital * riskPerTradePct) / 100
      : null;

  const labels: Record<string, string> = {
    spread: "Spread",
    slippage: "Slippage",
    commission: "Commission",
  };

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

      <dl className="mt-3 divide-y divide-outline-variant" data-testid="cost-preview">
        <div className="flex items-center justify-between gap-3 py-2">
          <dt className="min-w-0 type-value text-on-surface-variant">Instrument type</dt>
          <dd className="type-value text-right text-on-surface">
            {spec.classified
              ? (assetClassLabels[spec.assetClass] ?? spec.assetClass)
              : "Not recognised"}
          </dd>
        </div>
        {record.items.map((item) => (
          <div key={item.key} className="flex items-center justify-between gap-3 py-2">
            <dt className="min-w-0 type-value text-on-surface-variant">{labels[item.key]}</dt>
            <dd className="data-mono type-value shrink-0 text-right tabular-nums text-on-surface">
              {item.display}{" "}
              <span className="type-meta text-on-surface-variant">
                ({item.source === "user" ? "your value" : "default estimate"})
              </span>
            </dd>
          </div>
        ))}
        <div className="flex items-center justify-between gap-3 py-2">
          <dt className="min-w-0 type-value text-on-surface-variant">Overnight financing</dt>
          <dd className="type-value text-right text-on-surface">Not modelled</dd>
        </div>
        {riskAmount !== null && riskAmount > 0 ? (
          <div className="flex items-center justify-between gap-3 py-2">
            <dt className="min-w-0 type-value text-on-surface-variant">Risk per trade</dt>
            <dd className="data-mono type-value shrink-0 text-right tabular-nums text-on-surface">
              {accountCurrency && accountCurrency !== "USD"
                ? `${riskAmount.toLocaleString("en-US", { maximumFractionDigits: 2 })} ${accountCurrency}`
                : currency(riskAmount)}{" "}
              at the opening balance
            </dd>
          </div>
        ) : null}
      </dl>

      <p className="mt-3 type-meta text-on-surface-variant">
        {spec.classified
          ? `${record.defaultsBasis} Enter your own spread, slippage or commission above to replace them; the values used are stored with the run.`
          : `FortaFlow did not recognise ${instrument}, so the defaults are forex figures. Enter your own costs above if it is not a forex pair.`}{" "}
        {record.financing.note}
      </p>
    </section>
  );
}
