import { Link } from "@tanstack/react-router";
import { Lock, TriangleAlert } from "lucide-react";
import type { ReactNode } from "react";
import { Button } from "@/components/ui/button";
import { Callout, EmptyState, SubNav } from "@/components/ui/report";
import { StatusPill, type StatusTone } from "@/components/ui/status-pill";
import { PermissionDenied } from "@/lib/services/vieAlertService";
import { dateTime } from "@/lib/format";
import {
  DISCLAIMER,
  type EventStatus,
  evaluatorFreshness,
  outcomeText,
  STATUS_TEXT,
} from "@/lib/vieAlerts/model";

export function VieAlertsNav() {
  return (
    <SubNav
      label="Volume alerts"
      items={[
        { to: "/vie-alerts", label: "Alerts", exact: true },
        { to: "/vie-alerts/log", label: "Evaluation log" },
        { to: "/vie-alerts/setup", label: "Watchlists & rules" },
      ]}
    />
  );
}

/** Shown on every volume-alert screen: what an alert is and is not (AC-VIE-16). */
export function WhatThisIs() {
  return (
    <Callout tone="info" title="Unusual turnover, explained — not a trade signal.">
      Each alert compares one market's quote turnover, venue by venue, with that venue's own
      seven-day average. {DISCLAIMER} Delivery is in-app only.
    </Callout>
  );
}

const STATUS_TONE: Record<EventStatus, StatusTone> = {
  open: "active",
  expired: "expired",
  invalidated: "paused",
};
export function EventStatusPill({ status }: { status: EventStatus }) {
  return (
    <StatusPill
      status={STATUS_TONE[status] ?? "draft"}
      label={STATUS_TEXT[status]?.label ?? status}
    />
  );
}

export function SyntheticPill() {
  return <StatusPill status="warning" label="Synthetic data" />;
}

const OUTCOME_TONE: Record<string, StatusTone> = {
  ok: "active",
  info: "running",
  muted: "draft",
  warning: "warning",
};
export function OutcomePill({ outcome }: { outcome: string }) {
  const t = outcomeText(outcome);
  return <StatusPill status={OUTCOME_TONE[t.tone] ?? "draft"} label={t.label} dot={false} />;
}

/** Load failures, with permission problems named as such rather than as a generic error. */
export function QueryError({ error, what }: { error: unknown; what: string }) {
  if (error instanceof PermissionDenied) {
    return (
      <EmptyState
        icon={<Lock className="h-5 w-5" aria-hidden />}
        title="You do not have access to this"
      >
        {error.message} Volume alerts are private to the account that created them.
      </EmptyState>
    );
  }
  return (
    <Callout tone="danger" role="alert" title={`Could not load ${what}.`}>
      {error instanceof Error ? error.message : "An unexpected error occurred."} Nothing was
      changed. Reload to try again.
    </Callout>
  );
}

/**
 * Whether anything is evaluating this user's rules, from their own evaluation log. "Never"
 * is stated as such: an empty log does not mean the markets were quiet.
 */
export function EvaluatorStatus({
  lastEvaluatedAt,
  rules,
  nowMs,
}: {
  lastEvaluatedAt: string | null;
  rules: Parameters<typeof evaluatorFreshness>[1];
  nowMs: number;
}) {
  const f = evaluatorFreshness(lastEvaluatedAt, rules, nowMs);
  if (f.state === "no_rules") {
    return (
      <Callout
        tone="info"
        title="No alert rules are switched on."
        action={
          <Button asChild size="sm" variant="outline">
            <Link to="/vie-alerts/setup">Set up a rule</Link>
          </Button>
        }
      >
        Add instruments to a watchlist and create a rule on it; nothing is evaluated until then.
      </Callout>
    );
  }
  if (f.state === "never") {
    return (
      <Callout tone="warning" title="Your rules have not been evaluated yet." role="status">
        No evaluation has run for your rules in this environment, so the absence of alerts says
        nothing about the markets. Volume alerts need an approved, licensed market-data feed and the
        scheduled evaluator, which are switched on separately.
      </Callout>
    );
  }
  if (f.state === "behind") {
    return (
      <Callout tone="warning" title="Evaluation is behind." role="status">
        <span className="inline-flex items-center gap-1.5">
          <TriangleAlert className="h-3.5 w-3.5 sm:hidden" aria-hidden />
          The last evaluation for your rules was{" "}
          {f.lastMs ? dateTime(new Date(f.lastMs).toISOString()) : "unknown"}. Alerts may be missing
          since then; treat the list as out of date.
        </span>
      </Callout>
    );
  }
  return null;
}

export function Section({
  title,
  subtitle,
  children,
}: {
  title: ReactNode;
  subtitle?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section className="flex flex-col gap-3">
      <div>
        <h3 className="type-section-title text-on-surface">{title}</h3>
        {subtitle ? <p className="mt-0.5 type-meta text-on-surface-variant">{subtitle}</p> : null}
      </div>
      {children}
    </section>
  );
}
