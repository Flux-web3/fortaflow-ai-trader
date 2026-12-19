import { FileCheck2 } from "lucide-react";
import { Frame } from "@/components/ui/report";
import { StatRow } from "@/components/ui/metric-card";
import { shortDate } from "@/lib/format";
import type { BacktestDiagnostics } from "@/lib/types";

/**
 * Everything a reader needs to reproduce or distrust this run (FFB-007..FFB-012): the
 * sizing and its currency, each cost with its source, the fill model, the input
 * fingerprint and whether the evaluated data can be retrieved, data quality, and the
 * versions of every model. Rendered from the records stored with the run; a run that
 * predates them says so instead of showing today's defaults.
 */
export function RunAssumptions({ diagnostics: d }: { diagnostics: BacktestDiagnostics }) {
  const m = d.manifest;
  if (!d.sizing || !d.costModel || !d.fillModel || !d.input) {
    return (
      <Frame title="Reproducibility">
        <p className="type-value text-on-surface-variant" data-testid="assumptions-legacy">
          This run was produced by engine {d.engineVersion ?? "(unrecorded)"}, before cost, fill,
          sizing and input-fingerprint records were stored. Its money values were sized
          risk-normalised and are indicative; the data it evaluated cannot be verified.
        </p>
      </Frame>
    );
  }
  const s = d.sizing;
  const conversion = s.conversion;
  return (
    <Frame title="Reproducibility" meta="Sizing, costs, fills and the data evaluated">
      <p className="mb-3 max-w-4xl type-meta text-on-surface-variant">
        {m?.disclosure ?? "A historical simulation under the recorded assumptions."}
      </p>
      <div className="grid gap-x-8 md:grid-cols-2" data-testid="run-assumptions">
        <div className="divide-y divide-outline-variant/70">
          <StatRow
            label="Sizing"
            value={
              s.mode === "contract"
                ? `Contract (${s.contract?.specVersion ?? "?"}), lots floored to the step`
                : "Risk-normalised — money is indicative"
            }
            {...(s.indicative ? { tone: "negative" as const } : {})}
          />
          <StatRow
            label="Account currency"
            value={
              s.accountCurrency
                ? `${s.accountCurrency} (${s.accountCurrencySource === "user" ? "your choice" : "default"})`
                : "Not given"
            }
          />
          {conversion ? (
            <StatRow
              label="Conversion"
              value={
                conversion.kind === "fixed-user-rate"
                  ? `${conversion.pair} ${conversion.rate} — ${conversion.source}${conversion.asOf ? `, ${conversion.asOf}` : ""}`
                  : conversion.source
              }
            />
          ) : null}
          {d.costModel.items.map((item) => (
            <StatRow
              key={item.key}
              label={item.key[0]!.toUpperCase() + item.key.slice(1)}
              value={`${item.display} (${item.source === "user" ? "your value" : "default"})`}
            />
          ))}
          <StatRow label="Financing" value="Not modelled" />
          {s.declinedBelowMinimum > 0 ? (
            <StatRow label="Declined below minimum size" value={String(s.declinedBelowMinimum)} />
          ) : null}
        </div>
        <div className="divide-y divide-outline-variant/70">
          <StatRow
            label="Fill model"
            value={
              d.fillModel.version +
              (d.fillModel.variant.entryDelayBars || d.fillModel.variant.skipEveryNthSignal
                ? " (stress variant)"
                : "")
            }
          />
          <StatRow
            label="Input fingerprint"
            value={`${d.input.hex.slice(0, 16)}… (${d.input.bars.toLocaleString("en-US")} bars)`}
          />
          {m ? (
            <>
              <StatRow
                label="Data source"
                value={`${m.dataset.source}${m.dataset.providerSymbol ? ` (${m.dataset.providerSymbol})` : ""}`}
              />
              <StatRow
                label="Served window"
                value={`${shortDate(m.dataset.served.from)} – ${shortDate(m.dataset.served.to)} UTC`}
              />
              <StatRow label="Price basis" value={m.dataset.priceBasis} />
              <StatRow label="Volume" value={m.dataset.volumeSemantics} />
              <StatRow
                label="Evaluated data"
                value={
                  m.dataset.retention === "retained-on-device"
                    ? "Kept on this device"
                    : "Not retained"
                }
              />
            </>
          ) : null}
          {d.dataQuality ? (
            <StatRow
              label="Data quality"
              value={
                d.dataQuality.status === "clean"
                  ? "No advisories"
                  : `${d.dataQuality.unexplainedGaps} unexplained gap(s), ${d.dataQuality.expectedClosureGaps} market closure(s), ${d.dataQuality.flatBars} flat bar(s)`
              }
            />
          ) : null}
          <StatRow
            label="Versions"
            value={`engine ${d.engineVersion} · ${s.contract?.registryVersion ?? "ir-1"} · ${d.costModel.version} · ${d.fillModel.version} · ${s.version}`}
          />
        </div>
      </div>
      {m?.dataset.retentionNote ? (
        <p className="mt-3 type-meta text-on-surface-variant">{m.dataset.retentionNote}</p>
      ) : null}
      <details className="mt-4 border-t border-outline-variant pt-3">
        <summary className="flex cursor-pointer items-center gap-2 label-caps text-on-surface-variant">
          <FileCheck2 className="h-4 w-4" aria-hidden="true" /> Fill model {d.fillModel.version}{" "}
          rules
        </summary>
        <ul className="mt-2 flex flex-col gap-1.5">
          {d.fillModel.rules.map((r) => (
            <li key={r.id} className="text-[13px] leading-relaxed text-on-surface-variant">
              {r.rule}
            </li>
          ))}
        </ul>
      </details>
    </Frame>
  );
}
