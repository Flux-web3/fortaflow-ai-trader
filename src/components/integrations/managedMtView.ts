import type { StatusTone } from "@/components/ui/status-pill";
import type { DisplayState } from "@/lib/integrations/managedMt";

/** Pill tone and short label per display state. Stale is never labelled as connected. */
export const STATE_VIEW: Record<DisplayState, { tone: StatusTone; label: string }> = {
  not_connected: { tone: "draft", label: "Not connected" },
  pending: { tone: "queued", label: "Pending" },
  validating: { tone: "running", label: "Validating" },
  connected_syncing: { tone: "active", label: "Connected" },
  connected_stale: { tone: "paused", label: "Stale — not live" },
  partial_history: { tone: "running", label: "Partial history" },
  auth_failed: { tone: "failed", label: "Sign-in failed" },
  unsupported: { tone: "failed", label: "Unsupported" },
  worker_unavailable: { tone: "paused", label: "Worker unavailable" },
  revoked: { tone: "archived", label: "Disconnected" },
};
