import { Skeleton } from "@/components/ui/skeleton";
import { StatusPill } from "@/components/ui/status-pill";
import { useNow } from "@/hooks/use-now";
import { sinceLabel } from "@/lib/format";
import { stalenessOf } from "@/lib/supabase/providerRows";
import type { ProviderSyncStatus } from "@/lib/types/providers";

/**
 * How long ago the last push actually landed, in words.
 *
 * WHY THIS IS NOT A "CONNECTED" BADGE
 * `ProviderSyncStatus.connectionStatus` is the obvious thing to render here and it is the
 * wrong thing. It is frozen at whatever connect/verify last wrote — nothing in the
 * connector's ingest path touches that column — so an account whose connector process was
 * killed a week ago still reads `connected` (`@/lib/types/providers`, on
 * `ProviderSyncStatus`, and `docs/integrations/phase7-plan.md` lists it under the
 * limitations this phase does not fix). A green "Connected" over a week-old balance is not
 * a cosmetic inaccuracy; it is the app telling a trader their figures are live when they
 * are a week stale. So `connectionStatus` is deliberately not read by this component at
 * all, and the age of the last write is the only claim made.
 *
 * For the same reason nothing here says "live", "real-time" or "streaming". The writer is
 * a process on the trader's own PC pushing on a ~60-second loop, read back by a browser
 * poll on a 30-second one, and there is no server-side scheduler anywhere in the path. The
 * freshest possible reading on this screen is already two intervals behind the broker.
 *
 * WHY THE STALENESS IS RE-DERIVED FROM A TICKING CLOCK
 * `status.staleness` was computed at fetch time and is therefore as old as the fetch. That
 * is the precise failure mode this component exists to prevent: TanStack's `refetchInterval`
 * does not run while the window is unfocused (`refetchIntervalInBackground` defaults to
 * false), so a trader who leaves the tab open on a second monitor can return to a
 * `"fresh"` flag minted twenty minutes ago. Recomputing from `useNow()` and the same
 * `stalenessOf` the service uses means the label and the tone cross the three-minute
 * threshold together, whether or not a refetch has happened since. `lastSyncedAt` is a
 * fact about the past and does not go out of date; only its age does, and that is the
 * number being rendered.
 */
export interface SyncFreshnessProps {
  /** `undefined` while the read is still in flight. */
  status: ProviderSyncStatus | undefined;
}

export function SyncFreshness({ status }: SyncFreshnessProps) {
  /*
   * Fifteen seconds against a three-minute threshold, so the transition from fresh to
   * stale is never more than a tick late, and `sinceLabel`'s minute-by-minute wording
   * advances close enough to the minute to look like a clock rather than a cache.
   *
   * Deliberately NOT wrapped in an aria-live region. The text changes on every tick, and a
   * polite live region re-announcing "Synced 4 minutes ago" four times a minute would make
   * the dashboard unusable with a screen reader. The state that actually warrants an
   * announcement — a read that failed outright — is raised by the caller instead.
   */
  const now = useNow(15_000);

  if (status === undefined) {
    return <Skeleton className="h-4 w-32" />;
  }

  const lastSyncedAt = status.lastSyncedAt;
  const staleness = stalenessOf(lastSyncedAt, now);

  /*
   * `unknown` is not a milder `stale`, and the two must not share a rendering. An account
   * that has never synced has no age to report, so "0 minutes ago" or "moments ago" would
   * both be inventions — there is no event to be moments after. It reads neutral rather
   * than as a warning because a trader who connected thirty seconds ago has not got a
   * problem yet; they are waiting for the first push, which is a normal state and not a
   * failure. The `lastSyncedAt === null` half of the test is redundant with `stalenessOf`
   * and kept because the null is what makes the branch safe: `sinceLabel` below needs a
   * string, and this is where it is proven to have one.
   */
  if (staleness === "unknown" || lastSyncedAt === null) {
    return <span className="type-value text-on-surface-variant">Never synced</span>;
  }

  /*
   * Stale gets a pill as well as the wording, because the wording alone is a difference a
   * reader has to compute: "Last sync 14 minutes ago" and "Synced 2 minutes ago" are the
   * same shape of sentence, and only arithmetic against a threshold they cannot see
   * separates them. The pill states the conclusion. `warning` rather than `failed` because
   * a gap is not proof of a fault — a trader who closed their terminal for lunch has a
   * stale feed and nothing broken — and the colour is carried by the label text too, so
   * the state survives greyscale (SC 1.4.1).
   */
  if (staleness === "stale") {
    return (
      <span className="inline-flex flex-wrap items-center gap-2">
        <span className="type-value text-warning">Last sync {sinceLabel(lastSyncedAt, now)}</span>
        <StatusPill status="warning" label="stale" dot={false} />
      </span>
    );
  }

  /*
   * Fresh is the quiet state. No pill and no green: "nothing is wrong" is the default a
   * dashboard should not spend a colour on, and a green tick beside a figure that is still
   * up to two intervals behind the broker would overstate what this component knows.
   */
  return <span className="type-value text-on-surface">Synced {sinceLabel(lastSyncedAt, now)}</span>;
}
