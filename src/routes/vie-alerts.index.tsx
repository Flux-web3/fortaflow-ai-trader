import { createFileRoute, Link } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { Activity } from "lucide-react";
import { AppShell } from "@/components/layout/AppShell";
import { Panel } from "@/components/ui/panel";
import { EmptyState } from "@/components/ui/report";
import { Segmented } from "@/components/ui/segmented";
import { Skeleton } from "@/components/ui/skeleton";
import { Button } from "@/components/ui/button";
import {
  EvaluatorStatus,
  EventStatusPill,
  QueryError,
  SyntheticPill,
  VieAlertsNav,
  WhatThisIs,
} from "@/components/vieAlerts/shared";
import { vieAlertService } from "@/lib/services/vieAlertService";
import { vieAlertsRouteGuard } from "@/lib/vieAlerts/flag";
import { dateTime } from "@/lib/format";
import {
  DELIVERY_TEXT,
  type EventStatus,
  formatMultiple,
  productLabel,
  venueLabel,
} from "@/lib/vieAlerts/model";

export const Route = createFileRoute("/vie-alerts/")({
  // Off unless VITE_VIE_ALERTS_UI_ENABLED=true: a plain "not found", and no query runs.
  beforeLoad: () => vieAlertsRouteGuard(),
  head: () => ({
    meta: [
      { title: "Volume alerts — FortaFlow" },
      {
        name: "description",
        content:
          "Unusual quote turnover on the crypto markets you watch, with the evidence behind every alert.",
      },
    ],
  }),
  component: VolumeAlertsPage,
});

const FILTERS: { value: EventStatus | "all"; label: string }[] = [
  { value: "all", label: "All" },
  { value: "open", label: "Open" },
  { value: "expired", label: "Expired" },
  { value: "invalidated", label: "Invalidated" },
];

function VolumeAlertsPage() {
  const [status, setStatus] = useState<EventStatus | "all">("all");
  const events = useQuery({
    queryKey: ["vie-alerts", "events", status],
    queryFn: () => vieAlertService.listEvents(status),
  });
  const deliveries = useQuery({
    queryKey: ["vie-alerts", "deliveries"],
    queryFn: () => vieAlertService.listDeliveries(),
  });
  const rules = useQuery({
    queryKey: ["vie-alerts", "rules"],
    queryFn: () => vieAlertService.listRules(),
  });
  const log = useQuery({
    queryKey: ["vie-alerts", "log", 1],
    queryFn: () => vieAlertService.listEvaluations(1),
  });

  const deliveryFor = new Map((deliveries.data ?? []).map((d) => [d.eventId, d]));

  return (
    <AppShell title="Volume alerts">
      <div className="flex flex-col gap-5">
        <VieAlertsNav />
        <WhatThisIs />
        {rules.data && log.data ? (
          <EvaluatorStatus
            lastEvaluatedAt={log.data[0]?.evaluatedAt ?? null}
            rules={rules.data}
            nowMs={Date.now()}
          />
        ) : null}

        <Segmented
          options={FILTERS}
          value={status}
          onChange={setStatus}
          label="Filter alerts by status"
        />

        {events.isLoading ? (
          <div
            className="grid gap-4 lg:grid-cols-2"
            aria-busy="true"
            aria-label="Loading volume alerts"
          >
            {Array.from({ length: 4 }).map((_, i) => (
              <Skeleton key={i} className="h-40 rounded-lg" />
            ))}
          </div>
        ) : events.error ? (
          <QueryError error={events.error} what="your volume alerts" />
        ) : events.data?.length ? (
          <ul className="grid gap-4 lg:grid-cols-2" aria-label="Volume alerts">
            {events.data.map((e) => {
              const d = deliveryFor.get(e.id);
              const qualified = e.evidence.venues.filter((v) => v.state === "qualified");
              return (
                <li key={e.id}>
                  <Panel className="flex h-full flex-col gap-3">
                    <div className="grid grid-cols-[minmax(0,1fr)_auto] items-start gap-3">
                      <div className="min-w-0">
                        <h3 className="type-section-title text-on-surface">
                          <Link
                            to="/vie-alerts/$alertId"
                            params={{ alertId: e.id }}
                            className="rounded-sm hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                          >
                            {e.baseAsset}/{e.quoteAsset} {productLabel(e.productType)} ·{" "}
                            {e.timeframe}
                          </Link>
                        </h3>
                        <p className="data-mono mt-1 type-meta text-on-surface-variant">
                          From {dateTime(e.episodeStart)} · {e.windowCount} window
                          {e.windowCount === 1 ? "" : "s"}
                        </p>
                      </div>
                      <div className="flex flex-col items-end gap-1.5">
                        <EventStatusPill status={e.status} />
                        {e.synthetic ? <SyntheticPill /> : null}
                      </div>
                    </div>
                    <p className="type-value text-on-surface">
                      {qualified.length
                        ? qualified
                            .map((v) => `${venueLabel(v.venue)} ${formatMultiple(v.multiple)}`)
                            .join(" · ")
                        : "No venue detail recorded"}
                      <span className="text-on-surface-variant">
                        {" "}
                        of each venue&apos;s own seven-day average
                      </span>
                    </p>
                    <p className="mt-auto border-t border-outline-variant pt-3 type-meta text-on-surface-variant">
                      Peak {formatMultiple(e.peakMultiple)} ·{" "}
                      {d
                        ? d.status === "suppressed"
                          ? `Not delivered (${d.suppressionReason?.replace(/_/g, " ")})`
                          : DELIVERY_TEXT[d.status]
                        : "Delivery not recorded"}
                    </p>
                  </Panel>
                </li>
              );
            })}
          </ul>
        ) : (
          <EmptyState
            icon={<Activity className="h-5 w-5" aria-hidden />}
            title={status === "all" ? "No volume alerts yet" : `No ${status} alerts`}
            action={
              <Button asChild variant="outline">
                <Link to="/vie-alerts/log">See what was evaluated</Link>
              </Button>
            }
          >
            An alert appears here when a market on your watchlist trades unusually against its own
            seven-day average on usable, licensed data. The evaluation log shows every window that
            was checked and why nothing was raised.
          </EmptyState>
        )}
      </div>
    </AppShell>
  );
}
