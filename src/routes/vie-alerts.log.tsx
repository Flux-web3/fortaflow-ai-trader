import { createFileRoute, Link } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import { ListChecks } from "lucide-react";
import { AppShell } from "@/components/layout/AppShell";
import { EmptyState } from "@/components/ui/report";
import { Skeleton } from "@/components/ui/skeleton";
import { Button } from "@/components/ui/button";
import { OutcomePill, QueryError, VieAlertsNav } from "@/components/vieAlerts/shared";
import { vieAlertService } from "@/lib/services/vieAlertService";
import { vieAlertsRouteGuard } from "@/lib/vieAlerts/flag";
import { dateTime } from "@/lib/format";
import {
  RECOVERED_TEXT,
  formatMultiple,
  gateLabel,
  outcomeText,
  venueLabel,
  venueStateLabel,
} from "@/lib/vieAlerts/model";

export const Route = createFileRoute("/vie-alerts/log")({
  // Off unless VITE_VIE_ALERTS_UI_ENABLED=true: a plain "not found", and no query runs.
  beforeLoad: () => vieAlertsRouteGuard(),
  head: () => ({
    meta: [
      { title: "Volume alert evaluation log — FortaFlow" },
      {
        name: "description",
        content:
          "Every window evaluated for your volume alert rules, and why it did or did not alert.",
      },
    ],
  }),
  component: EvaluationLog,
});

function EvaluationLog() {
  const log = useQuery({
    queryKey: ["vie-alerts", "log", 200],
    queryFn: () => vieAlertService.listEvaluations(200),
  });
  const rules = useQuery({
    queryKey: ["vie-alerts", "rules"],
    queryFn: () => vieAlertService.listRules(),
  });
  const ruleName = new Map((rules.data ?? []).map((r) => [r.id, r.name]));

  return (
    <AppShell title="Volume alerts">
      <div className="flex flex-col gap-5">
        <VieAlertsNav />
        <p className="type-value text-on-surface-variant">
          Every closed window evaluated for your rules, newest first, including the ones that were
          suppressed and the reason. Suppressed means FortaFlow did not conclude anything from that
          window.
        </p>
        {log.isLoading ? (
          <Skeleton className="h-72 rounded-lg" aria-label="Loading evaluation log" />
        ) : log.error ? (
          <QueryError error={log.error} what="the evaluation log" />
        ) : log.data?.length ? (
          <ol
            className="flex flex-col divide-y divide-outline-variant rounded-lg border border-outline-variant"
            aria-label="Evaluations"
          >
            {log.data.map((x) => {
              const t = outcomeText(x.outcome);
              return (
                <li key={x.id} className="flex flex-col gap-2 p-4">
                  <div className="grid grid-cols-[minmax(0,1fr)_auto] items-start gap-3">
                    <div className="min-w-0">
                      <p className="type-value font-medium text-on-surface">
                        {ruleName.get(x.ruleId) ?? "Rule"} ·{" "}
                        <span className="data-mono">{x.marketKey}</span>
                      </p>
                      <p className="data-mono type-meta text-on-surface-variant">
                        Window {dateTime(x.windowStart)} · rule v{x.ruleVersion}
                      </p>
                    </div>
                    <OutcomePill outcome={x.outcome} />
                  </div>
                  <p className="type-meta text-on-surface-variant">{t.explain}</p>
                  {x.recovered ? (
                    <p className="type-meta text-on-surface-variant">{RECOVERED_TEXT}</p>
                  ) : null}
                  {x.venues.length ? (
                    <ul className="flex flex-wrap gap-x-4 gap-y-1 type-meta">
                      {x.venues.map((v) => (
                        <li key={v.venue} className="text-on-surface-variant">
                          <span className="text-on-surface">{venueLabel(v.venue)}</span>:{" "}
                          {venueStateLabel(v.state)}
                          {v.multiple !== null ? ` (${formatMultiple(v.multiple)})` : ""}
                          {v.failedGate && !v.failedGate.passed && v.state !== "below_threshold"
                            ? ` — ${gateLabel(v.failedGate.gate)}: ${v.failedGate.detail}`
                            : ""}
                        </li>
                      ))}
                    </ul>
                  ) : null}
                  {x.eventId ? (
                    <Link
                      to="/vie-alerts/$alertId"
                      params={{ alertId: x.eventId }}
                      className="w-fit type-meta text-primary hover:underline"
                    >
                      Open the alert
                    </Link>
                  ) : null}
                </li>
              );
            })}
          </ol>
        ) : (
          <EmptyState
            icon={<ListChecks className="h-5 w-5" aria-hidden />}
            title="Nothing has been evaluated yet"
            action={
              <Button asChild variant="outline">
                <Link to="/vie-alerts/setup">Watchlists & rules</Link>
              </Button>
            }
          >
            No window has been evaluated for your rules in this environment. That is not the same as
            the markets being quiet: the evaluator and an approved data feed must be running first.
          </EmptyState>
        )}
      </div>
    </AppShell>
  );
}
