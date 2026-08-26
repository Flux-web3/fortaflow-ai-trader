import { createFileRoute, Link } from "@tanstack/react-router";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowLeft, Pause, Play, TriangleAlert } from "lucide-react";
import { AppShell } from "@/components/layout/AppShell";
import { Panel, PanelHeader } from "@/components/ui/panel";
import { MetricCard, StatRow } from "@/components/ui/metric-card";
import { StatusPill } from "@/components/ui/status-pill";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { alertService } from "@/lib/services";
import { dateTime } from "@/lib/format";
import { cn } from "@/lib/utils";
import { toast } from "sonner";
import type { AlertStatus } from "@/lib/types";

export const Route = createFileRoute("/alerts/$alertId")({
  head: () => ({
    meta: [
      { title: "Alert — FortaFlow" },
      {
        name: "description",
        content:
          "The conditions that define one setup, as written, beside the strategy they came from.",
      },
      { property: "og:title", content: "Alert — FortaFlow" },
      {
        property: "og:description",
        content: "The conditions that define one setup, written down criterion by criterion.",
      },
    ],
  }),
  component: AlertDetail,
});

const conditionTone = {
  met: "text-secondary",
  waiting: "text-warning",
  pending: "text-on-surface-variant",
  failed: "text-destructive",
} as const;

function AlertDetail() {
  const { alertId } = Route.useParams();
  const queryClient = useQueryClient();
  const { data, isLoading } = useQuery({
    queryKey: ["alert", alertId],
    queryFn: () => alertService.get(alertId),
  });

  async function toggle(current: AlertStatus) {
    const next: AlertStatus = current === "paused" ? "active" : "paused";
    await alertService.setStatus(alertId, next);
    await queryClient.invalidateQueries({ queryKey: ["alert", alertId] });
    await queryClient.invalidateQueries({ queryKey: ["alerts"] });
    toast.success(next === "active" ? "Alert resumed" : "Alert paused");
  }

  if (isLoading) {
    return (
      <AppShell title="Alert">
        <Skeleton className="h-96 rounded-lg" />
      </AppShell>
    );
  }

  if (!data) {
    return (
      <AppShell title="Alert">
        <Panel className="py-16 text-center">
          <h2 className="font-display text-lg font-semibold text-on-surface">Alert not found</h2>
          <Button asChild className="mt-6">
            <Link to="/alerts">Back to alerts</Link>
          </Button>
        </Panel>
      </AppShell>
    );
  }

  return (
    <AppShell title="Alert">
      <div className="flex flex-col gap-6">
        <Link
          to="/alerts"
          className="inline-flex items-center gap-2 text-[13px] text-on-surface-variant hover:text-primary"
        >
          <ArrowLeft className="h-4 w-4" /> Back to alerts
        </Link>

        <Panel>
          <div className="grid grid-cols-[minmax(0,1fr)_auto] items-start gap-4">
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-3">
                <h2 className="truncate font-display text-xl font-bold text-on-surface">
                  {data.name}
                </h2>
                <StatusPill status={data.status} />
              </div>
              <p className="data-mono mt-1 text-[12px] text-on-surface-variant">
                {data.instrument} · {data.timeframe}
                {data.strategyName ? ` · ${data.strategyName}` : ""}
              </p>
              <p className="mt-3 max-w-3xl text-[13px] italic text-on-surface-variant">
                “{data.naturalLanguage}”
              </p>
            </div>
            <Button
              size="sm"
              variant="outline"
              className="shrink-0"
              onClick={() => toggle(data.status)}
            >
              {data.status === "paused" ? (
                <>
                  <Play className="h-3.5 w-3.5" /> Resume
                </>
              ) : (
                <>
                  <Pause className="h-3.5 w-3.5" /> Pause
                </>
              )}
            </Button>
          </div>
        </Panel>

        <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
          {/* Was "Conditions met — 0 / 3", which is the reading of an evaluation that
              returned nothing rather than of an evaluation that never ran. Every
              condition is written "pending" at creation and nothing updates it, so the
              met count is structurally zero and the tile counts what is actually known:
              how many criteria this alert holds. */}
          <MetricCard
            label="Conditions"
            value={String(data.conditions.length)}
            hint="none evaluated"
          />
          <MetricCard label="Status" value={data.status} />
          <MetricCard
            label="Last checked"
            value={data.lastCheckedAt ? dateTime(data.lastCheckedAt) : "Never"}
            hint={data.lastCheckedAt ? undefined : "no evaluator is running"}
          />
          <MetricCard
            label="Triggered"
            value={data.triggeredAt ? dateTime(data.triggeredAt) : "—"}
            tone={data.triggeredAt ? "negative" : "neutral"}
          />
        </div>

        <div className="grid gap-6 xl:grid-cols-[minmax(0,2fr)_minmax(0,1fr)]">
          <Panel>
            <PanelHeader
              title="Conditions"
              subtitle="Saved as written — nothing evaluates these yet"
            />
            <ul className="mt-4 flex flex-col gap-3">
              {data.conditions.map((condition, index) => (
                <li
                  key={condition.id}
                  className="grid grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-3 rounded-lg border border-outline-variant bg-surface-container-low px-4 py-3"
                >
                  <span className="data-mono flex h-7 w-7 shrink-0 items-center justify-center rounded-md border border-outline-variant text-[11px] text-on-surface-variant">
                    {index + 1}
                  </span>
                  <div className="min-w-0">
                    <p className="truncate text-[13px] text-on-surface">{condition.label}</p>
                    {condition.detail ? (
                      <p className="truncate text-[12px] text-on-surface-variant">
                        {condition.detail}
                      </p>
                    ) : null}
                  </div>
                  <span
                    className={cn(
                      "shrink-0 text-[11px] font-semibold uppercase tracking-wide",
                      conditionTone[condition.state],
                    )}
                  >
                    {condition.state}
                    {condition.metAt ? (
                      <span className="ml-2 font-normal normal-case text-on-surface-variant">
                        {dateTime(condition.metAt)}
                      </span>
                    ) : null}
                  </span>
                </li>
              ))}
            </ul>
          </Panel>

          <div className="flex flex-col gap-6">
            <Panel>
              <PanelHeader title="Delivery" />
              <div className="divide-y divide-outline-variant pt-2">
                {/* Not the trader's choice: the new-alert form has no channel field, so this
                    is the one value alertService.create writes. Labelled as a default so it
                    does not read as a setting somebody picked. */}
                <StatRow label="Channels" value={`${data.channels.join(", ")} (default)`} />
                <StatRow label="Created" value={dateTime(data.createdAt)} />
                <StatRow label="Instrument" value={`${data.instrument} · ${data.timeframe}`} />
              </div>
              {data.strategyId ? (
                <Button asChild variant="outline" size="sm" className="mt-4 w-full">
                  <Link to="/strategies/$strategyId" params={{ strategyId: data.strategyId }}>
                    View source strategy
                  </Link>
                </Button>
              ) : null}
            </Panel>

            <Panel className="border-warning/40 bg-surface-container-high">
              <div className="flex items-center gap-2">
                <TriangleAlert className="h-4 w-4 shrink-0 text-warning" />
                <span className="label-caps text-warning">Not being monitored</span>
              </div>
              {/*
                This panel used to be headed "What happens on trigger" and described
                FortaFlow pushing a notification with the matched candle and a one-tap link
                to log the trade. None of that exists — not the evaluator, not the push
                registration, not the link. It is the most consequential false claim in the
                app, because a trader who believes it will stop watching the chart.
              */}
              <p className="mt-3 text-[13px] leading-relaxed text-on-surface-variant">
                Nothing is checking this alert against price. FortaFlow has no alert evaluator yet,
                so the conditions above will stay {`"pending"`} and no notification will be sent, on
                any channel, however the market moves. Saved alerts are a record of what you intend
                to watch — keep watching it yourself.
              </p>
            </Panel>
          </div>
        </div>
      </div>
    </AppShell>
  );
}
