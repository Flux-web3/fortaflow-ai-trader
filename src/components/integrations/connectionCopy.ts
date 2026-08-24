import { datasetLabels } from "@/lib/services";
import { dateTime } from "@/lib/format";
import type { StatusTone } from "@/components/ui/status-pill";
import type { ConnectionStatus, IntegrationDataset, PublicConnection } from "@/lib/types";

/**
 * The words and tones a connection is described with.
 *
 * A module of its own rather than exports beside `ConnectionCard`, so that file only
 * exports components and stays fast-refreshable — and so the card and the detail page
 * cannot end up calling the same state two different things.
 *
 * WHY `pending` IS NOT RED
 * It is what a connection says for the seconds or minutes between being created and
 * its first sync landing, which is the most common thing a trader sees right after
 * connecting. A red badge there sends people to support over something that fixes
 * itself, so it is grey and the copy says what is happening. Deliberately the same
 * words as the legacy broker cards on /accounts.
 */
export const connectionPill: Record<ConnectionStatus, { tone: StatusTone; label: string }> = {
  pending: { tone: "queued", label: "Starting up" },
  connected: { tone: "active", label: "Connected" },
  syncing: { tone: "running", label: "Syncing" },
  error: { tone: "failed", label: "Needs attention" },
  disconnected: { tone: "paused", label: "Disconnected" },
};

const DATASET_ORDER: IntegrationDataset[] = [
  "executions",
  "orders",
  "positions",
  "balances",
  "transactions",
  "instruments",
];

/** "Last synced" in words, including the case where it never has been. */
export function lastSyncedLabel(connection: PublicConnection): string {
  if (connection.lastSyncedAt) return `Last synced ${dateTime(connection.lastSyncedAt)}`;
  if (connection.status === "pending" || connection.status === "syncing") {
    return "First sync still running";
  }
  return "Never synced";
}

/**
 * What the last completed sync stored.
 *
 * Absent keys are skipped rather than rendered as zero, because `PulledCounts` is
 * partial on purpose: "this provider does not serve transfers" and "there were no
 * transfers in the window" both look like 0 in a full record, and only one of them is
 * worth a trader's attention.
 */
export function pulledSummary(connection: PublicConnection): string | null {
  const counts = connection.pulled;
  if (!counts) return null;
  const parts = DATASET_ORDER.flatMap((dataset) => {
    const value = counts[dataset];
    return value === undefined
      ? []
      : [`${value.toLocaleString()} ${datasetLabels[dataset].toLowerCase()}`];
  });
  return parts.length > 0 ? parts.join(" · ") : null;
}
