import { useEffect, useState } from "react";

/**
 * A clock that re-renders its consumer, so a relative timestamp stops lying.
 *
 * WHY A HOOK AND NOT `Date.now()` IN THE COMPONENT
 * `sinceLabel(iso)` (`@/lib/format`) reads `Date.now()` once, at render. A component
 * that renders "Synced moments ago" and then never re-renders keeps saying "moments
 * ago" for the rest of the session, and the one screen where that matters is the one
 * this exists for: a connector pushes from a machine we do not control, so "how long
 * since the last push" is the trader's only signal that the machine stopped. A frozen
 * label reports a dead connector as a healthy one, which is the precise failure §12
 * of the provider brief is about.
 *
 * The poll below and this ticker are different clocks doing different jobs, and both
 * are needed. Refetching moves `lastSyncedAt` when new data actually arrived; this
 * moves the *age* of whatever we last heard, including when nothing arrived at all.
 * Without the ticker, a connector that dies between two pushes leaves the label
 * pinned at the value it had when the last successful fetch resolved.
 *
 * WHY IT IS SAFE UNDER SSR
 * The initial value is read lazily, so the server and the browser produce different
 * numbers. That would be a hydration hazard if a server-rendered string depended on
 * it — but nothing here reaches server-rendered text: every provider read resolves
 * against Postgres from the browser under the caller's own JWT, so during SSR there
 * is no timestamp to label and the panels render their loading state. Do not use this
 * hook to render text that exists before hydration.
 *
 * The interval is cleared on unmount and restarted when `intervalMs` changes, so a
 * screen that tightens its cadence does not leave the old timer running alongside.
 */
export function useNow(intervalMs = 15_000): number {
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    // Fires once immediately so the first tick after mount does not wait a full
    // interval to correct a value captured before the fetch resolved.
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(timer);
  }, [intervalMs]);

  return now;
}
