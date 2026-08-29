/**
 * Which `pending` broker connections a background retry tick may ask about, and when it
 * must stop asking.
 *
 * WHY THERE IS A BACKGROUND RETRY AT ALL
 * MetaApi answers a connect request with an account id one to three minutes before the
 * terminal behind that id has logged in to the broker — MetaApi's own SDK waits up to 300s
 * for it. Until then the `broker` function answers `sync` with a 202 and leaves the row
 * `pending`. Nothing on the server re-asks: the Edge Function cannot hold a request open
 * for three minutes, and the connections query only re-*reads* that row. So the "Starting
 * up" pill would sit there until the trader happened to press Sync now themselves, on a
 * connection that would have come up on the second ask.
 *
 * WHY THE DECISION LIVES HERE AND NOT IN THE HOOK THAT USES IT
 * Every rule below is about how many paid provider requests one stuck connection can cost,
 * and getting any of them wrong is invisible in the UI: too few and the account is
 * abandoned mid-handshake, too many and a permanently broken account bills for a request
 * every twenty seconds for as long as the tab stays open. The hook around it is timers,
 * refs and `document.visibilityState`, none of which this suite can render — `.tsx` is
 * excluded from `tsconfig.tests.json` and there is no DOM. Keeping the arithmetic in a
 * plain module is what makes it assertable.
 */

/** How long between ticks. Twenty seconds is well inside a first connection's own wait. */
export const PENDING_SYNC_POLL_MS = 20_000;

/**
 * How many times one connection may be re-asked per mount.
 *
 * Derived from MetaApi's own 300s ceiling for a terminal reaching a broker, so the retry
 * gives up at roughly the point the provider itself would.
 *
 * Counted in attempts rather than measured as elapsed wall-clock, deliberately. What has
 * to be bounded is request spend, and a deadline does not bound that. A deadline is also
 * wrong in the other direction: ticks are skipped while the tab is hidden, so a
 * five-minute deadline would expire during an alt-tab and abandon an account that had been
 * asked twice.
 */
export const PENDING_SYNC_MAX_ATTEMPTS = Math.ceil(300_000 / PENDING_SYNC_POLL_MS);

export interface PendingRetryState {
  /** Attempts already spent, by connection id. */
  attempts: ReadonlyMap<string, number>;
  /** Ids with a request outstanding right now. */
  inFlight: ReadonlySet<string>;
  /** True while the trader's own Sync now or Disconnect owns that connection. */
  isBusy: (connectionId: string) => boolean;
}

/** Whether this connection has used its whole budget for this mount. */
export const isSpent = (attempts: ReadonlyMap<string, number>, connectionId: string): boolean =>
  (attempts.get(connectionId) ?? 0) >= PENDING_SYNC_MAX_ATTEMPTS;

/**
 * Whether any later tick could still do something.
 *
 * `false` is the only answer that keeps a timer alive, so an empty list is exhausted by
 * definition — there is no id left to ask about, and a timer that can only ever run an
 * empty loop should not outlive the page.
 */
export const allSpent = (
  pending: readonly string[],
  attempts: ReadonlyMap<string, number>,
): boolean => pending.every((id) => isSpent(attempts, id));

/**
 * Drops counters for connections that are no longer pending.
 *
 * Must be called on every change to the pending set, *including* the change to an empty
 * one. A connection that came up, or failed, is a finished attempt at connecting that
 * account; if its spent count were only dropped while some other connection happened to
 * still be pending, then the same row going back to `pending` later — a retryable sync
 * failure after a success — would inherit an exhausted budget and never be asked again.
 */
export function prunePendingAttempts(
  attempts: Map<string, number>,
  pending: readonly string[],
): void {
  for (const id of [...attempts.keys()]) {
    if (!pending.includes(id)) attempts.delete(id);
  }
}

/**
 * The connections this tick should re-ask `sync` for.
 *
 * Three reasons to skip, and they are not interchangeable:
 *
 * - **spent** — the budget above is used up. Permanent for this mount.
 * - **in flight** — this retry already has a request out for that id. A request can outlive
 *   the cadence, and two syncs against one account double the provider requests and can
 *   interleave writes to the same rows.
 * - **busy** — the trader pressed Sync now or Disconnect. Their click owns the connection:
 *   it is the one with a spinner and a toast attached, and a background attempt racing a
 *   disconnect would sync an account that is being deleted.
 */
export function dueForRetry(pending: readonly string[], state: PendingRetryState): string[] {
  return pending.filter(
    (id) => !isSpent(state.attempts, id) && !state.inFlight.has(id) && !state.isBusy(id),
  );
}
