import { createFileRoute, Link } from "@tanstack/react-router";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowLeft, Bell, Pause, Play } from "lucide-react";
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
      { title: "Alert Monitor — FortaFlow" },
      {
        name: "description",
        content:
          "Live condition-by-condition monitoring for a single trading alert, with delivery channels and trigger history.",
      },
      { property: "og:title", content: "Alert Monitor — FortaFlow" },
      {
        property: "og:description",
        content: "Track exactly which setup conditions are met right now.",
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

  const met = data.conditions.filter((c) => c.state === "met").length;

  return (
    <AppShell title="Alert Monitor">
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
          <MetricCard
            label="Conditions met"
            value={`${met} / ${data.conditions.length}`}
            tone={met === data.conditions.length ? "positive" : "accent"}
          />
          <MetricCard label="Status" value={data.status} />
          <MetricCard label="Last checked" value={dateTime(data.lastCheckedAt)} />
          <MetricCard
            label="Triggered"
            value={data.triggeredAt ? dateTime(data.triggeredAt) : "—"}
            tone={data.triggeredAt ? "negative" : "neutral"}
          />
        </div>

        <div className="grid gap-6 xl:grid-cols-[minmax(0,2fr)_minmax(0,1fr)]">
          <Panel>
            <PanelHeader
              title="Condition monitor"
              subtitle="Each criterion is evaluated independently on every candle close"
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
                <StatRow label="Channels" value={data.channels.join(", ")} />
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

            <Panel className="border-primary/30 bg-primary/5">
              <div className="flex items-center gap-2">
                <Bell className="h-4 w-4 shrink-0 text-primary" />
                <span className="label-caps text-primary">What happens on trigger</span>
              </div>
              <p className="mt-3 text-[13px] leading-relaxed text-on-surface-variant">
                When every condition is met, FortaFlow pushes a notification through{" "}
                {data.channels.join(" and ")} with the matched candle, the instrument and a one-tap
                link to log the resulting trade in your journal.
              </p>
            </Panel>
          </div>
        </div>
      </div>
    </AppShell>
  );
}
