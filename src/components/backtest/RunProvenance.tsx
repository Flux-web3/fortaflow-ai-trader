import { AlertTriangle, Database, Info } from "lucide-react";
import { Panel, PanelHeader } from "@/components/ui/panel";
import { StatRow } from "@/components/ui/metric-card";
import { percent, shortDate } from "@/lib/format";
import type { BacktestDiagnostics } from "@/lib/types";

/**
 * What a backtest actually tested, shown next to what it concluded.
 *
 * The engine records this on every run; without a component to render it, the
 * recording is dead weight. The point of it is that a result page which shows only
 * the profit factor invites a decision the number cannot support — a strategy whose
 * fair-value-gap rule could not be measured was tested looser than the one the
 * trader trades, and a run clamped to 730 days of H1 bars did not cover the three
 * years they asked for.
 *
 * WHY SKIPPED RULES ARE PROMINENT AND NOT A FOOTNOTE
 * They change the meaning of every other figure on the page. A win rate measured
 * with two of five entry conditions dropped is a win rate for a different, more
 * permissive strategy, and it will read as good news. The trader has to see it
 * before the profit factor, not after, which is why this sits above the charts when
 * anything was skipped and below them when nothing was.
 *
 * WHY NOT A TOOLTIP OR A COLLAPSED "DETAILS" SECTION
 * Both are ways of technically disclosing something. If the caveat matters enough
 * to store, it matters enough to read without a click.
 */

export function RunProvenance({
  diagnostics,
  periodStart,
  periodEnd,
  maxDrawdownPct,
}: {
  diagnostics: BacktestDiagnostics;
  periodStart: string;
  periodEnd: string;
  /** The closed-trade drawdown, to compare the open-position figure against. */
  maxDrawdownPct: number;
}) {
  const d = diagnostics;
  const skipped = d.skippedConditions ?? [];
  const notes = d.notes ?? [];
  const rules = d.rulesTested ?? [];

  // Only worth its own line when it materially exceeds the closed-trade figure.
  // Otherwise it repeats the metric card two panels up.
  const openDrawdownDiffers = d.maxOpenDrawdownPct > maxDrawdownPct * 1.15;

  const windowShortfall = d.dataNotice
    ? d.dataNotice
    : d.firstBar && new Date(d.firstBar) > new Date(periodStart)
      ? `Price history began ${shortDate(d.firstBar)}, later than the ${shortDate(
          periodStart,
        )} start requested.`
      : null;

  return (
    <Panel>
      <PanelHeader
        title="How this run was tested"
        subtitle="Everything the numbers above depend on"
      />

      {skipped.length > 0 ? (
        /*
          "Rules could not be tested" is the most consequential sentence on the page — every
          figure above it describes a different strategy than the one written — so it gets a
          real surface step and a solid destructive border rather than a `bg-destructive/5`
          wash. Nested inside a Panel (--surface-container, 0.195), --surface-container-high
          at 0.235 reads as a distinct block; a 5% red over the near-black canvas composited
          to roughly the panel's own luminance, which made a hard failure look like a caption.
          Written as a nested div, not on the Panel, because Panel runs className through
          twMerge and a bg-* there deletes its own bg-surface-container.
        */
        <div className="mt-4 rounded-lg border border-destructive bg-surface-container-high p-4">
          <div className="flex items-center gap-2">
            <AlertTriangle className="h-4 w-4 shrink-0 text-destructive" />
            <span className="label-caps text-destructive">
              {skipped.length === 1
                ? "1 rule could not be tested"
                : `${skipped.length} rules could not be tested`}
            </span>
          </div>
          <p className="mt-2 text-[13px] leading-relaxed text-on-surface-variant">
            The rest of the strategy was tested without {skipped.length === 1 ? "it" : "them"}, so
            every figure on this page describes a looser strategy than the one written.
          </p>
          <ul className="mt-3 flex flex-col gap-3">
            {skipped.map((condition) => (
              <li key={condition.id} className="border-l-2 border-destructive pl-3">
                <p className="text-[13px] font-medium text-on-surface">{condition.label}</p>
                <p className="mt-0.5 text-[12px] leading-relaxed text-on-surface-variant">
                  {condition.reason}
                </p>
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      {windowShortfall ? (
        <div className="mt-4 flex items-start gap-2 rounded-lg border border-outline-variant bg-surface-container-low p-4">
          <Database className="mt-0.5 h-4 w-4 shrink-0 text-on-surface-variant" />
          <p className="text-[13px] leading-relaxed text-on-surface-variant">{windowShortfall}</p>
        </div>
      ) : null}

      <div className="mt-4 grid gap-x-8 md:grid-cols-2">
        <div className="divide-y divide-outline-variant">
          {d.sourceLabel ? <StatRow label="Price source" value={d.sourceLabel} /> : null}
          <StatRow label="Bars replayed" value={d.barsTested.toLocaleString("en-US")} />
          <StatRow
            label="Window tested"
            value={
              d.firstBar && d.lastBar
                ? `${shortDate(d.firstBar)} – ${shortDate(d.lastBar)}`
                : `${shortDate(periodStart)} – ${shortDate(periodEnd)}`
            }
          />
          <StatRow
            label="Direction"
            value={d.direction === "both" ? "Long and short" : d.direction}
          />
        </div>
        <div className="divide-y divide-outline-variant">
          <StatRow label="Costs applied" value={d.costSummary} />
          <StatRow label="Exits" value={d.exitSummary} />
          {openDrawdownDiffers ? (
            <StatRow
              label="Drawdown including open trades"
              value={percent(d.maxOpenDrawdownPct)}
              tone="negative"
            />
          ) : null}
          {d.signalsSkippedForCost > 0 ? (
            <StatRow
              label="Signals declined as uneconomic"
              value={d.signalsSkippedForCost.toLocaleString("en-US")}
            />
          ) : null}
        </div>
      </div>

      {rules.length > 0 ? (
        <div className="mt-5 border-t border-outline-variant pt-4">
          <span className="label-caps text-on-surface-variant">Entry rules as tested</span>
          <ul className="mt-2 flex flex-col gap-1.5">
            {rules.map((rule) => (
              <li key={rule} className="text-[13px] leading-relaxed text-on-surface-variant">
                <span className="mr-2 text-secondary">✓</span>
                {rule}
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      {notes.length > 0 ? (
        <div className="mt-5 border-t border-outline-variant pt-4">
          <div className="flex items-center gap-2">
            <Info className="h-4 w-4 shrink-0 text-on-surface-variant" />
            <span className="label-caps text-on-surface-variant">
              Assumptions the engine had to make
            </span>
          </div>
          <ul className="mt-2 flex flex-col gap-1.5">
            {notes.map((note) => (
              <li key={note} className="text-[13px] leading-relaxed text-on-surface-variant">
                {note}
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </Panel>
  );
}

/**
 * The one-line version, for a run that predates provenance being recorded.
 *
 * Migration 0007 added the column with a `'{}'` default, so runs stored before it
 * have no diagnostics at all. Saying so is better than rendering an empty panel:
 * the absence is about when the run happened, not about the strategy.
 */
export function ProvenanceUnavailable() {
  return (
    <Panel className="border-dashed">
      <div className="flex items-start gap-2">
        <Info className="mt-0.5 h-4 w-4 shrink-0 text-on-surface-variant" />
        <p className="text-[13px] leading-relaxed text-on-surface-variant">
          This run was saved before FortaFlow began recording how a backtest was produced, so the
          price source, the costs applied and any rules that could not be measured are unknown for
          it. Re-run the strategy to get a result that explains itself.
        </p>
      </div>
    </Panel>
  );
}
