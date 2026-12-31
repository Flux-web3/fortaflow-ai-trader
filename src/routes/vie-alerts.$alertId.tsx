import { createFileRoute, Link } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import { BellOff, Check, X } from "lucide-react";
import { AppShell } from "@/components/layout/AppShell";
import { Panel, PanelHeader } from "@/components/ui/panel";
import {
  Callout,
  EmptyState,
  FactList,
  MetaItem,
  PageHeader,
  StatStrip,
} from "@/components/ui/report";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import {
  EventStatusPill,
  OutcomePill,
  QueryError,
  Section,
  SyntheticPill,
  VieAlertsNav,
} from "@/components/vieAlerts/shared";
import { vieAlertService } from "@/lib/services/vieAlertService";
import { vieAlertsRouteGuard } from "@/lib/vieAlerts/flag";
import { dateTime } from "@/lib/format";
import { cn } from "@/lib/utils";
import {
  DELIVERY_TEXT,
  DISCLAIMER,
  formatAverage,
  formatChange,
  formatMultiple,
  formatTurnover,
  gateLabel,
  minutesLabel,
  outcomeText,
  productLabel,
  STATUS_TEXT,
  SUPPRESSION_TEXT,
  venueLabel,
  venueStateLabel,
  type VenueView,
} from "@/lib/vieAlerts/model";

export const Route = createFileRoute("/vie-alerts/$alertId")({
  // Off unless VITE_VIE_ALERTS_UI_ENABLED=true: a plain "not found", and no query runs.
  beforeLoad: () => vieAlertsRouteGuard(),
  head: () => ({
    meta: [
      { title: "Volume alert evidence — FortaFlow" },
      {
        name: "description",
        content: "Why a volume alert qualified, venue by venue, with its history.",
      },
    ],
  }),
  component: AlertEvidencePage,
});

const iso = (ms: number | null | undefined) => (ms ? new Date(ms).toISOString() : null);
const when = (ms: number | null | undefined) =>
  ms ? dateTime(new Date(ms).toISOString()) : "Not recorded";

function VenueEvidence({ v }: { v: VenueView }) {
  const excluded = Object.entries(v.excluded).filter(([, c]) => c > 0);
  return (
    <Panel className="flex flex-col gap-3">
      <div className="grid grid-cols-[minmax(0,1fr)_auto] items-start gap-3">
        <div className="min-w-0">
          <h4 className="type-section-title text-on-surface">
            {venueLabel(v.venue)}{" "}
            <span className="text-on-surface-variant">{productLabel(v.productType)}</span>
          </h4>
          <p className="data-mono type-meta text-on-surface-variant">{v.venueSymbol}</p>
        </div>
        <span
          className={cn(
            "label-caps",
            v.state === "qualified"
              ? "text-secondary"
              : v.state === "below_threshold"
                ? "text-on-surface-variant"
                : "text-warning",
          )}
        >
          {venueStateLabel(v.state)}
        </span>
      </div>
      <FactList
        facts={[
          { label: "This window", value: formatTurnover(v.currentTurnover, v.quoteCurrency) },
          { label: "Seven-day average", value: formatAverage(v.baselineMean, v.quoteCurrency) },
          { label: "Multiple", value: formatMultiple(v.multiple) },
          {
            label: "Windows averaged",
            value:
              v.sampleCount === null
                ? "Not recorded"
                : `${v.sampleCount} of ${v.expectedCount ?? "?"}`,
          },
          { label: "Data quality", value: v.quality.replace(/_/g, " ") },
          { label: "Source time", value: when(v.sourceTimeMs) },
          {
            label: "Data source",
            value: v.synthetic ? "Synthetic (local test data)" : (v.provider ?? "Not recorded"),
          },
        ]}
      />
      {excluded.length ? (
        <p className="type-meta text-on-surface-variant">
          Left out of the average:{" "}
          {excluded.map(([k, c]) => `${c} ${k.replace(/_/g, " ")}`).join(", ")}. Missing windows are
          excluded, never counted as zero.
        </p>
      ) : null}
      <ol
        className="flex flex-col gap-1.5 border-t border-outline-variant pt-3"
        aria-label={`Checks for ${venueLabel(v.venue)}`}
      >
        {v.gates.map((g) => (
          <li
            key={g.gate}
            className="grid grid-cols-[auto_minmax(0,1fr)] items-start gap-2 type-meta"
          >
            {g.passed ? (
              <Check className="mt-0.5 h-3.5 w-3.5 text-secondary" aria-label="passed" />
            ) : (
              <X className="mt-0.5 h-3.5 w-3.5 text-warning" aria-label="did not pass" />
            )}
            <span>
              <span className="font-medium text-on-surface">{gateLabel(g.gate)}</span>
              <span className="text-on-surface-variant"> — {g.detail}</span>
            </span>
          </li>
        ))}
      </ol>
    </Panel>
  );
}

function AlertEvidencePage() {
  const { alertId } = Route.useParams();
  const q = useQuery({
    queryKey: ["vie-alerts", "event", alertId],
    queryFn: () => vieAlertService.getEvent(alertId),
  });

  if (q.isLoading) {
    return (
      <AppShell title="Volume alert">
        <Skeleton className="h-96 rounded-lg" aria-label="Loading alert" />
      </AppShell>
    );
  }
  if (q.error) {
    return (
      <AppShell title="Volume alert">
        <QueryError error={q.error} what="this alert" />
      </AppShell>
    );
  }
  if (!q.data) {
    return (
      <AppShell title="Volume alert">
        <EmptyState
          icon={<BellOff className="h-5 w-5" aria-hidden />}
          title="Alert not found"
          action={
            <Button asChild>
              <Link to="/vie-alerts">Back to volume alerts</Link>
            </Button>
          }
        >
          It may have been deleted with its rule or watchlist, or it belongs to another account.
        </EmptyState>
      </AppShell>
    );
  }

  const { event: e, delivery: d, evaluations } = q.data;
  const ev = e.evidence;
  const latest = e.lastEvidence ?? ev;
  const r = e.recurrence;

  return (
    <AppShell title="Volume alert">
      <div className="flex flex-col gap-6">
        <VieAlertsNav />
        <PageHeader
          back={{ to: "/vie-alerts", label: "Volume alerts" }}
          eyebrow="Unusual turnover"
          title={`${e.baseAsset}/${e.quoteAsset} ${productLabel(e.productType)} · ${e.timeframe}`}
          meta={
            <>
              <MetaItem>From {dateTime(e.episodeStart)}</MetaItem>
              <MetaItem>
                {e.windowCount} window{e.windowCount === 1 ? "" : "s"}
              </MetaItem>
              <MetaItem mono>{e.dedupeKey.slice(0, 13)}…</MetaItem>
            </>
          }
          actions={
            <>
              <EventStatusPill status={e.status} />
              {e.synthetic ? <SyntheticPill /> : null}
            </>
          }
        />

        <Callout tone="info" title="What this alert is.">
          {DISCLAIMER}
        </Callout>
        {e.synthetic ? (
          <Callout tone="warning" title="Built from synthetic test data.">
            This alert was produced on a local test stack from generated observations. It is not
            market data and describes no real market.
          </Callout>
        ) : null}

        <StatStrip
          items={[
            { label: "Peak multiple", value: formatMultiple(e.peakMultiple) },
            {
              label: "Venues qualified",
              value: `${ev.qualifyingVenues ?? "?"} of ${ev.venues.length}`,
            },
            { label: "Status", value: STATUS_TEXT[e.status]?.label ?? e.status },
            {
              label: e.status === "open" ? "Expires" : "Closed",
              value: dateTime(e.closedAt ?? e.expiresAt),
            },
          ]}
        />

        {e.status !== "open" ? (
          <Callout
            tone={e.status === "invalidated" ? "info" : "warning"}
            title={`Why it is ${e.status}`}
          >
            {STATUS_TEXT[e.status]?.explain} {e.statusReason ? `Recorded: ${e.statusReason}.` : ""}
          </Callout>
        ) : null}

        <Section
          title="Why it qualified"
          subtitle={`Each venue against its own seven-day average for the window starting ${when(ev.currentWindow?.startMs)}. Venues are never added together.`}
        >
          <div className="grid gap-4 lg:grid-cols-2">
            {ev.venues.map((v) => (
              <VenueEvidence key={`${v.venue}:${v.productType}:${v.venueSymbol}`} v={v} />
            ))}
          </div>
        </Section>

        {e.lastEvidence && e.windowCount > 1 ? (
          <Section
            title="Latest qualifying window"
            subtitle={`The alert was extended ${e.windowCount - 1} time${e.windowCount === 2 ? "" : "s"}; this is the most recent window.`}
          >
            <div className="grid gap-4 lg:grid-cols-2">
              {latest.venues.map((v) => (
                <VenueEvidence key={`latest:${v.venue}:${v.productType}`} v={v} />
              ))}
            </div>
          </Section>
        ) : null}

        <div className="grid gap-4 lg:grid-cols-2">
          <Panel>
            <PanelHeader
              title="Rule and versions"
              subtitle="Exactly what this alert was evaluated under."
            />
            <FactList
              facts={[
                {
                  label: "Signal rule",
                  value: `${ev.signalRuleId ?? "?"} v${ev.signalRuleVersion ?? "?"}`,
                },
                { label: "Your rule version", value: `v${e.ruleVersion}` },
                {
                  label: "Statistic",
                  value: `${ev.statistic?.replace(/_/g, " ") ?? "?"}, ${ev.lookbackDays ?? "?"} days`,
                },
                {
                  label: "Windows compared",
                  value: ev.slotPolicy === "same_slot" ? "Same time of day" : "Every window",
                },
                {
                  label: "Minimum history",
                  value: ev.minSamples === null ? "?" : `${ev.minSamples} windows`,
                },
                { label: "Your multiple", value: formatMultiple(ev.minMultiple) },
                { label: "Venues needed", value: String(ev.minVenues ?? "?") },
                {
                  label: "Cooldown / expiry",
                  value: `${minutesLabel(ev.cooldownMinutes ?? 0)} / ${minutesLabel(ev.expiryMinutes ?? 0)}`,
                },
                {
                  label: "Baseline period",
                  value: `${when(ev.baselineWindow?.fromMs)} – ${when(ev.baselineWindow?.toMs)}`,
                },
                { label: "Evaluator", value: ev.engineVersion ?? "?" },
                ...(ev.recovered
                  ? [{ label: "Evaluated late", value: `as of ${when(ev.asOfMs)}` }]
                  : []),
              ]}
            />
          </Panel>
          <Panel>
            <PanelHeader
              title="What would end it"
              subtitle="Invalidation and expiry, as recorded with the alert."
            />
            <ul className="mt-3 flex list-disc flex-col gap-2 pl-5 type-value text-on-surface-variant">
              {ev.invalidation.map((t) => (
                <li key={t}>{t}</li>
              ))}
            </ul>
            <div className="mt-4 border-t border-outline-variant pt-3">
              <p className="type-value font-medium text-on-surface">In-app delivery</p>
              <p className="mt-1 type-meta text-on-surface-variant">
                {d
                  ? d.status === "suppressed"
                    ? `Not delivered because ${SUPPRESSION_TEXT[d.suppressionReason ?? ""] ?? d.suppressionReason}.`
                    : `${DELIVERY_TEXT[d.status]}${d.deliveredAt ? ` ${dateTime(d.deliveredAt)}` : ""}. Attempts: ${d.attempts} of 5.`
                  : "No delivery recorded."}
                {d?.lastError ? ` Last failure: ${d.lastError}.` : ""}
              </p>
            </div>
          </Panel>
        </div>

        <Section
          title="Previous occurrences"
          subtitle="Earlier alerts for this market on your rules, before this one. Counts are of alerts, not of windows or retries. Outcomes are measured, not predicted."
        >
          <StatStrip
            items={[
              { label: "Last 7 days", value: String(r.last7Days ?? "—") },
              { label: "Last 14 days", value: String(r.last14Days ?? "—") },
              { label: "Last 30 days", value: String(r.last30Days ?? "—") },
            ]}
          />
          {r.previous.length ? (
            <div className="overflow-x-auto rounded-lg border border-outline-variant">
              <table className="w-full min-w-[560px] text-left type-value">
                <caption className="sr-only">Previous occurrences</caption>
                <thead className="type-meta text-on-surface-variant">
                  <tr className="border-b border-outline-variant">
                    <th scope="col" className="px-3 py-2 font-medium">
                      Started
                    </th>
                    <th scope="col" className="px-3 py-2 font-medium">
                      Windows
                    </th>
                    <th scope="col" className="px-3 py-2 font-medium">
                      Peak
                    </th>
                    <th scope="col" className="px-3 py-2 font-medium">
                      Close-to-close change
                    </th>
                    <th scope="col" className="px-3 py-2 font-medium">
                      Ended
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {r.previous.map((p) => (
                    <tr key={p.id} className="border-b border-outline-variant/70 last:border-0">
                      <td className="data-mono px-3 py-2">
                        <Link
                          to="/vie-alerts/$alertId"
                          params={{ alertId: p.id }}
                          className="hover:text-primary"
                        >
                          {dateTime(iso(p.episodeStartMs) ?? "")}
                        </Link>
                        {p.synthetic ? (
                          <span className="ml-2 type-meta text-warning">synthetic</span>
                        ) : null}
                      </td>
                      <td className="data-mono px-3 py-2">{p.windowCount}</td>
                      <td className="data-mono px-3 py-2">{formatMultiple(p.peakMultiple)}</td>
                      <td className="data-mono px-3 py-2">
                        {formatChange(p.priceChangePct)}
                        {p.referenceVenue ? (
                          <span className="text-on-surface-variant">
                            {" "}
                            ({venueLabel(p.referenceVenue)})
                          </span>
                        ) : null}
                      </td>
                      <td className="px-3 py-2">{p.status}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <p className="type-value text-on-surface-variant">
              No earlier alert for this market in the last 30 days.
            </p>
          )}
        </Section>

        <Section
          title="Windows evaluated for this alert"
          subtitle="Every evaluation that opened, extended or closed it."
        >
          {evaluations.length ? (
            <ol className="flex flex-col gap-2">
              {evaluations.map((x) => (
                <li
                  key={x.id}
                  className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-3 border-b border-outline-variant/70 pb-2"
                >
                  <span className="min-w-0">
                    <span className="data-mono type-value text-on-surface">
                      {dateTime(x.windowStart)}
                    </span>
                    <span className="block type-meta text-on-surface-variant">
                      {outcomeText(x.outcome).explain}
                    </span>
                  </span>
                  <OutcomePill outcome={x.outcome} />
                </li>
              ))}
            </ol>
          ) : (
            <p className="type-value text-on-surface-variant">No linked evaluations were found.</p>
          )}
        </Section>
      </div>
    </AppShell>
  );
}
