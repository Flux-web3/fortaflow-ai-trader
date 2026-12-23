import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { Frame, ReportSection } from "@/components/ui/report";
import { Skeleton } from "@/components/ui/skeleton";
import { journalAttributionService } from "@/lib/services/journalAttributionService";
import {
  CHECK_LABELS,
  PVA_VERSION,
  plannedVsActual,
  tallyChecks,
  type CheckId,
} from "@/lib/journalAttribution/plannedVsActual";
import type { Strategy } from "@/lib/types";

const CHECK_ORDER: CheckId[] = ["instrument", "direction", "session", "risk", "stop", "dayEnd"];

/**
 * Per exact version: how many journalled trades are attributed to it and, for each pva-1
 * check, how many matched, deviated or could not be evaluated. Counts only: no rate is
 * quoted, because a handful of trades says little and the denominators differ per check.
 */
export function StrategyAttributionSummary({ strategy }: { strategy: Strategy }) {
  const { data, isLoading, isError } = useQuery({
    queryKey: ["strategy-attribution", strategy.id],
    queryFn: () => journalAttributionService.attributedTrades(strategy.id),
  });

  const byVersion = new Map<string, NonNullable<typeof data>>();
  for (const trade of data ?? []) {
    if (!trade.strategyVersionId) continue;
    const list = byVersion.get(trade.strategyVersionId) ?? [];
    list.push(trade);
    byVersion.set(trade.strategyVersionId, list);
  }
  const rows = strategy.versions
    .filter((v) => v.id && byVersion.has(v.id))
    .map((v) => {
      const trades = byVersion.get(v.id!)!;
      const tally = v.definition
        ? tallyChecks(
            trades.map((t) =>
              plannedVsActual(v.definition!, {
                instrument: t.instrument,
                direction: t.direction,
                enteredAt: t.enteredAt,
                exitedAt: t.exitedAt,
                entryPrice: t.entryPrice,
                stopPrice: t.stopPrice,
                actualRiskPct: t.actualRiskPct,
              }),
            ),
          )
        : undefined;
      return { version: v, trades, tally };
    });

  return (
    <ReportSection
      id="journal-attribution"
      title="Journalled trades by version"
      description={`Trades you attributed to an exact confirmed version, checked against that version's rules (method ${PVA_VERSION}). Each cell: matched / deviated / not evaluable or not applicable.`}
    >
      {isLoading ? (
        <Skeleton className="h-32 rounded-lg" />
      ) : isError ? (
        <p className="type-value text-destructive" role="alert">
          The attributed trades could not be loaded, so no counts are shown. Reload to try again.
        </p>
      ) : rows.length === 0 ? (
        <p className="type-value text-on-surface-variant" data-testid="attribution-summary-empty">
          No journalled trade is attributed to a version of this strategy yet. Attribute a trade
          from its page in the journal.
        </p>
      ) : (
        <Frame title="Per version" bodyClassName="p-0">
          <div className="overflow-x-auto">
            <table
              className="w-full min-w-[720px] text-left type-value"
              data-testid="attribution-summary"
            >
              <thead className="label-caps text-on-surface-variant">
                <tr className="border-b border-outline-variant">
                  <th className="px-4 py-2 font-medium">Version</th>
                  <th className="px-4 py-2 font-medium">Trades</th>
                  {CHECK_ORDER.map((id) => (
                    <th key={id} className="px-4 py-2 font-medium">
                      {CHECK_LABELS[id]}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody className="divide-y divide-outline-variant/70">
                {rows.map(({ version, trades, tally }) => (
                  <tr key={version.id} data-version={version.version}>
                    <td className="px-4 py-2 data-mono text-on-surface">v{version.version}</td>
                    <td className="px-4 py-2 data-mono">
                      <Link to="/journal" className="underline-offset-2 hover:underline">
                        {trades.length}
                      </Link>
                    </td>
                    {CHECK_ORDER.map((id) => {
                      const t = tally?.[id];
                      return (
                        <td
                          key={id}
                          className="px-4 py-2 data-mono text-on-surface-variant"
                          data-check={id}
                        >
                          {t ? (
                            <span title="matched / deviated / not evaluable or not applicable">
                              <span className="text-success">{t.matched}</span> /{" "}
                              <span className="text-destructive">{t.deviated}</span> /{" "}
                              {t["not-evaluable"] + t["not-applicable"]}
                            </span>
                          ) : (
                            "—"
                          )}
                        </td>
                      );
                    })}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Frame>
      )}
    </ReportSection>
  );
}
