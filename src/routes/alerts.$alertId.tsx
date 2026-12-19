import { createFileRoute, Link } from "@tanstack/react-router";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { BellOff, Pause, Play } from "lucide-react";
import { AppShell } from "@/components/layout/AppShell";
import {
  Callout,
  EmptyState,
  FactList,
  Frame,
  MetaItem,
  PageHeader,
  StatStrip,
} from "@/components/ui/report";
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
  met: "text-success",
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
        <EmptyState
          icon={<BellOff className="h-5 w-5" aria-hidden />}
          title="Alert not found"
          action={
            <Button asChild>
              <Link to="/alerts">Back to alerts</Link>
            </Button>
          }
        />
      </AppShell>
    );
  }

  return (
    <AppShell title="Alert">
      <div className="flex flex-col gap-6">
        <PageHeader
          back={{ to: "/alerts", label: "Back to alerts" }}
          eyebrow={
            <>
              Alert <StatusPill status={data.status} />
            </>
          }
          title={data.name}
          meta={
            <>
              <MetaItem mono>{data.instrument}</MetaItem>
              <MetaItem mono>{data.timeframe}</MetaItem>
              {data.strategyName ? <MetaItem>{data.strategyName}</MetaItem> : null}
            </>
          }
          actions={
            <>
              {data.strategyId ? (
                <Button asChild variant="ghost" size="sm">
                  <Link to="/strategies/$strategyId" params={{ strategyId: data.strategyId }}>
                    View source strategy
                  </Link>
                </Button>
              ) : null}
              <Button size="sm" variant="outline" onClick={() => toggle(data.status)}>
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
            </>
          }
        >
          <blockquote className="max-w-3xl border-l-2 border-outline-variant pl-4 type-value italic text-on-surface-variant">
            “{data.naturalLanguage}”
          </blockquote>
        </PageHeader>

        {/*
          This used to be a side panel headed "What happens on trigger", describing a push
          notification with the matched candle and a one-tap link to log the trade. None
          of that exists — not the evaluator, not the push registration, not the link. It
          is the most consequential false claim the app could make, because a trader who
          believes it stops watching the chart, so it now sits directly under the title.
        */}
        <Callout tone="warning" title="Not being monitored">
          Nothing is checking this alert against price. FortaFlow has no alert evaluator yet, so the
          conditions below will stay {`"pending"`} and no notification will be sent, on any channel,
          however the market moves. Saved alerts are a record of what you intend to watch — keep
          watching it yourself.
        </Callout>

        {/* "Conditions met — 0 / 3" read as an evaluation that returned nothing rather than
            one that never ran, so the first cell counts what is known: the criteria held. */}
        <StatStrip
          items={[
            {
              label: "Conditions",
              value: String(data.conditions.length),
              hint: "none evaluated",
            },
            { label: "Status", value: <span className="capitalize">{data.status}</span> },
            {
              label: "Last checked",
              value: data.lastCheckedAt ? dateTime(data.lastCheckedAt) : "Never",
              hint: data.lastCheckedAt ? undefined : "no evaluator is running",
            },
            {
              label: "Triggered",
              value: data.triggeredAt ? dateTime(data.triggeredAt) : "—",
              tone: data.triggeredAt ? "negative" : "neutral",
            },
          ]}
        />

        <div className="grid items-start gap-6 xl:grid-cols-[minmax(0,2fr)_minmax(0,1fr)]">
          <Frame
            title="Conditions"
            meta="Saved as written — nothing evaluates these yet"
            bodyClassName="p-0"
          >
            <ol className="flex flex-col divide-y divide-outline-variant/70">
              {data.conditions.map((condition, index) => (
                <li
                  key={condition.id}
                  className="grid grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-3 px-4 py-3"
                >
                  <span className="data-mono flex h-7 w-7 shrink-0 items-center justify-center rounded-md bg-surface-container-high type-meta text-on-surface-variant">
                    {index + 1}
                  </span>
                  <div className="min-w-0">
                    <p className="type-value text-on-surface">{condition.label}</p>
                    {condition.detail ? (
                      <p className="type-meta text-on-surface-variant">{condition.detail}</p>
                    ) : null}
                  </div>
                  <span className={cn("label-caps shrink-0", conditionTone[condition.state])}>
                    {condition.state}
                    {condition.metAt ? (
                      <span className="ml-2 font-normal normal-case text-on-surface-variant">
                        {dateTime(condition.metAt)}
                      </span>
                    ) : null}
                  </span>
                </li>
              ))}
            </ol>
          </Frame>

          <Frame title="Delivery" bodyClassName="px-4 py-1">
            {/* Channels is not the trader's choice: the new-alert form has no channel
                field, so this is the one value alertService.create writes. Labelled as a
                default so it does not read as a setting somebody picked. */}
            <FactList
              className="[&>div:last-child]:border-b-0"
              facts={[
                { label: "Channels", value: `${data.channels.join(", ")} (default)`, mono: false },
                { label: "Created", value: dateTime(data.createdAt) },
                { label: "Instrument", value: `${data.instrument} · ${data.timeframe}` },
              ]}
            />
          </Frame>
        </div>
      </div>
    </AppShell>
  );
}
