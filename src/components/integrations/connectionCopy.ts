import { datasetLabels } from "@/lib/services";
import { dateTime } from "@/lib/format";
import type { StatusTone } from "@/components/ui/status-pill";
import type {
  ConnectionStatus,
  ConnectorDeviceStatus,
  IntegrationDataset,
  PublicConnection,
} from "@/lib/types";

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

/**
 * The words and tones one paired connector machine is described with.
 *
 * WHY `terminal_offline` IS AMBER AND NOT RED
 * It means the connector is alive and reporting but MetaTrader itself is not running —
 * which is the ordinary overnight state of a trader's desktop, not a fault. Red there
 * would train people to ignore the one tone that does mean something. It is also the
 * reason the label names the terminal rather than the connector: telling someone to
 * restart software that is already running is the specific wrong instruction this
 * distinction exists to prevent.
 *
 * WHY `offline` IS GREY RATHER THAN RED TOO
 * A missing heartbeat is indistinguishable from a machine that was deliberately shut
 * down for the weekend, and FortaFlow cannot tell those apart. The status is derived at
 * read time from how long ago the last heartbeat was, never stored, because the signal
 * is the arrival that did not happen.
 */
export const devicePill: Record<ConnectorDeviceStatus, { tone: StatusTone; label: string }> = {
  connected: { tone: "active", label: "Connected" },
  terminal_offline: { tone: "warning", label: "Terminal closed" },
  offline: { tone: "paused", label: "Offline" },
};

/**
 * What each device status actually means, in a sentence a trader can act on.
 *
 * Separate from the pill label because the label has to fit in a pill and this has to
 * carry the instruction. Every one of them says what to do, or says explicitly that
 * there is nothing to do — a status line that only names a state leaves the reader to
 * guess whether they are being asked for something.
 */
export const deviceExplanation: Record<ConnectorDeviceStatus, string> = {
  connected:
    "The connector is running and MetaTrader is open. Trades are being sent as they close.",
  terminal_offline:
    "The connector is running, but MetaTrader is not open on that machine. Open the terminal and new trades will start arriving again — nothing is lost in the meantime.",
  offline:
    "This machine has not reported in for a few minutes. Check that it is switched on and that the FortaFlow connector is still running on it.",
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
