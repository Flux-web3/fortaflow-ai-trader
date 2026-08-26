import { createFileRoute, Link } from "@tanstack/react-router";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Plus, Pause, Play, TriangleAlert } from "lucide-react";
import { AppShell } from "@/components/layout/AppShell";
import { Panel } from "@/components/ui/panel";
import { StatusPill } from "@/components/ui/status-pill";
import { Button } from "@/components/ui/button";
import { alertService } from "@/lib/services";
import { dateTime } from "@/lib/format";
import { cn } from "@/lib/utils";
import type { AlertStatus } from "@/lib/types";
import { Skeleton } from "@/components/ui/skeleton";
import { toast } from "sonner";

export const Route = createFileRoute("/alerts/")({
  head: () => ({
    meta: [
      { title: "Alerts — FortaFlow" },
      {
        name: "description",
        content:
          "Write down the exact conditions that define your setup, one criterion at a time, and keep them beside the strategy they came from.",
      },
      { property: "og:title", content: "Alerts — FortaFlow" },
      {
        property: "og:description",
        content: "Write down the conditions that define your setup, criterion by criterion.",
      },
    ],
  }),
  component: AlertsPage,
});

const filters: (AlertStatus | "all")[] = ["all", "active", "triggered", "paused", "expired"];

const conditionTone = {
  met: "text-secondary",
  waiting: "text-warning",
  pending: "text-on-surface-variant",
  failed: "text-destructive",
} as const;

function AlertsPage() {
  const [status, setStatus] = useState<AlertStatus | "all">("all");
  const queryClient = useQueryClient();
  const { data, isLoading } = useQuery({
    queryKey: ["alerts", status],
    queryFn: () => alertService.list(status),
  });

  async function toggle(id: string, current: AlertStatus) {
    const next: AlertStatus = current === "paused" ? "active" : "paused";
    await alertService.setStatus(id, next);
    await queryClient.invalidateQueries({ queryKey: ["alerts"] });
    toast.success(next === "active" ? "Alert resumed" : "Alert paused");
  }

  return (
    <AppShell
      title="Alerts"
      action={
        <Button asChild size="sm">
          <Link to="/alerts/new">
            <Plus className="h-4 w-4" /> New alert
          </Link>
        </Button>
      }
    >
      <div className="flex flex-col gap-5">
        {/*
          Above the filters because it changes how to read every card below them,
          including the "pending" state on every condition and the Active pill on
          every alert. Shown unconditionally rather than only when the list is
          non-empty: a trader arriving at an empty list is about to create an
          alert, which is exactly when this matters most.
        */}
        <div className="flex items-start gap-3 rounded-lg border border-warning bg-surface-container-high p-4">
          <TriangleAlert className="mt-0.5 h-4 w-4 shrink-0 text-warning" />
          <p className="type-value text-on-surface-variant">
            <span className="font-semibold text-on-surface">
              Alerts are saved but not yet monitored.
            </span>{" "}
            FortaFlow has no alert evaluator running, so no alert here is being checked against
            price, every condition stays pending however the market moves, and no notification will
            be sent. Treat these as a written record of what you intend to watch, and keep watching
            it yourself.
          </p>
        </div>

        <div className="flex gap-2 overflow-x-auto">
          {filters.map((f) => (
            <button
              key={f}
              onClick={() => setStatus(f)}
              className={cn(
                "shrink-0 rounded-full border px-3 py-1.5 text-[12px] font-medium capitalize transition-colors",
                status === f
                  ? "border-primary bg-primary/15 text-primary"
                  : "border-outline-variant bg-surface-container text-on-surface-variant hover:text-on-surface",
              )}
            >
              {f}
            </button>
          ))}
        </div>

        {isLoading ? (
          <div className="grid gap-4 lg:grid-cols-2">
            {Array.from({ length: 4 }).map((_, i) => (
              <Skeleton key={i} className="h-56 rounded-lg" />
            ))}
          </div>
        ) : data?.length ? (
          <div className="grid gap-4 lg:grid-cols-2">
            {data.map((alert) => (
              <Panel key={alert.id} className="flex flex-col">
                <div className="grid grid-cols-[minmax(0,1fr)_auto] items-start gap-3">
                  <div className="min-w-0">
                    <h3 className="truncate font-display text-base font-semibold text-on-surface">
                      {alert.name}
                    </h3>
                    <p className="data-mono mt-1 text-[12px] text-on-surface-variant">
                      {alert.instrument} · {alert.timeframe}
                      {alert.strategyName ? ` · ${alert.strategyName}` : ""}
                    </p>
                  </div>
                  <StatusPill status={alert.status} />
                </div>

                <p className="mt-3 text-[13px] italic text-on-surface-variant">
                  “{alert.naturalLanguage}”
                </p>

                <ul className="mt-4 flex flex-col gap-2 border-t border-outline-variant pt-4">
                  {alert.conditions.map((condition) => (
                    <li
                      key={condition.id}
                      className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-3"
                    >
                      <span className="min-w-0 truncate text-[13px] text-on-surface">
                        {condition.label}
                      </span>
                      <span
                        className={cn(
                          "shrink-0 text-[11px] font-semibold uppercase tracking-wide",
                          conditionTone[condition.state],
                        )}
                      >
                        {condition.state}
                      </span>
                    </li>
                  ))}
                </ul>

                <div className="mt-auto grid grid-cols-[minmax(0,1fr)_auto] items-center gap-3 border-t border-outline-variant pt-4">
                  <span className="min-w-0 truncate text-[11px] text-on-surface-variant">
                    {alert.triggeredAt
                      ? `Triggered ${dateTime(alert.triggeredAt)}`
                      : alert.lastCheckedAt
                        ? `Last checked ${dateTime(alert.lastCheckedAt)}`
                        : `Saved ${dateTime(alert.createdAt)} · never checked`}
                  </span>
                  <Button
                    size="sm"
                    variant="outline"
                    className="shrink-0"
                    onClick={() => toggle(alert.id, alert.status)}
                  >
                    {alert.status === "paused" ? (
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
            ))}
          </div>
        ) : (
          <Panel className="py-16 text-center">
            <h3 className="font-display text-lg font-semibold text-on-surface">No alerts here</h3>
            <p className="mt-2 text-[13px] text-on-surface-variant">
              Write down the conditions that define a setup and they stay here, criterion by
              criterion, beside the strategy they came from.
            </p>
            <Button asChild className="mt-6">
              <Link to="/alerts/new">Create alert</Link>
            </Button>
          </Panel>
        )}
      </div>
    </AppShell>
  );
}
