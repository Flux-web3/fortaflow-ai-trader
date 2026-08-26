/**
 * The arithmetic behind the pairing panel: how long a code has left, and whether the
 * machine on the other end has turned up yet.
 *
 * WHY THIS IS A MODULE AND NOT INLINE IN THE PANEL
 * Two reasons, and neither is tidiness. The first is that it is testable and the panel is
 * not — this repo has no DOM test runner, so anything that lives inside a `.tsx` file is
 * verified only by being looked at. The second is that every function here gets its `now`
 * as an argument, which a component cannot do, and the whole difficulty of a countdown is
 * what happens when the two clocks involved disagree.
 *
 * WHY IT IMPORTS NOTHING
 * Deliberate, and load-bearing rather than incidental. `tsconfig.tests.json` declares no
 * path aliases, so a module reached from a test may not use `@/…`; and its sibling
 * `src/components/integrations/connectionCopy.ts` pulls in `@/lib/services`, which is
 * exactly how a small helper ends up untestable. Parameters are structural (`{ id: string }`
 * rather than `PublicConnectorDevice`) so that stays true no matter what the type module
 * grows.
 */

/**
 * Twelve characters, mirroring `CODE_LENGTH` in
 * `supabase/functions/integrations/repo/connector.ts`.
 *
 * Here so the layout that reserves room for the code is not a magic number, and so
 * `tests/lib/connector/pairing.test.ts` can pin the two halves together: the server is
 * free to widen the code, but a wider code silently overflowing a fixed-width panel is
 * the sort of break no typecheck sees.
 */
export const PAIRING_CODE_LENGTH = 12;

/**
 * Ten minutes, mirroring `PAIRING_CODE_TTL_MS` on the server.
 *
 * A duplicated constant with a test holding the copies together, for the same reason the
 * length is: the browser needs the number before it has ever seen a code, to know that a
 * `expiresAt` twelve minutes away means our clock is wrong rather than that the code is
 * unusually long-lived.
 */
export const PAIRING_TTL_MS = 10 * 60 * 1000;

/**
 * How often to re-read connections while a code is live and unclaimed.
 *
 * Four seconds. The connector redeems a code in a single request the moment a trader
 * presses Enter, so this interval is the whole delay between that happening and the panel
 * admitting it — anything slower reads as the pairing having failed. It is only paid while
 * a trader is sitting in front of the panel with a live code, which is at most ten minutes
 * and usually under one.
 */
export const PAIRING_POLL_MS = 4_000;

/**
 * Milliseconds left on a minted code, from zero upwards.
 *
 * WHY TWO CLOCKS AND THE SMALLER OF THEM
 * `expiresAt` is a server instant and `nowMs` is a browser instant, and comparing them
 * directly makes the countdown wrong by however much the two machines disagree — which is
 * seconds routinely and minutes on a laptop that has been asleep. In one direction that is
 * harmless: a browser running fast shows less time than there is, the trader hurries, the
 * code still works. In the other it is the failure the panel exists to avoid, telling
 * someone they have four minutes left on a code the server discarded three minutes ago.
 *
 * So there is a second bound that does not involve the server's clock at all: `nowMs` and
 * `receivedAtMs` are both readings from the *same* clock, so their difference is real
 * however far off that clock is in absolute terms. Elapsed time since the response landed,
 * subtracted from the TTL, is an upper bound on what remains — accurate to network
 * latency, which is not the order of magnitude that matters here.
 *
 * Taking the minimum means the deadline governs when the clocks agree, and the elapsed
 * bound caps the lie when they do not. Neither alone is enough: `expiresAt` alone trusts a
 * clock we do not control, and elapsed-only would ignore a server that shortened the TTL.
 *
 * An unparseable `expiresAt` falls back to the elapsed bound rather than returning zero. A
 * malformed timestamp is a reason to distrust that field, not a reason to tell a trader
 * their working code has expired.
 */
export function pairingRemainingMs(input: {
  expiresAt: string;
  /** `Date.now()` at the moment the mint response arrived. */
  receivedAtMs: number;
  nowMs: number;
}): number {
  // Clamped at zero because a clock adjusted backwards mid-session puts the receipt in
  // the future, and a negative elapsed would *add* time to the ceiling.
  const elapsed = Math.max(0, input.nowMs - input.receivedAtMs);
  const byElapsed = PAIRING_TTL_MS - elapsed;

  const deadline = Date.parse(input.expiresAt);
  const byDeadline = Number.isNaN(deadline) ? byElapsed : deadline - input.nowMs;

  return Math.max(0, Math.min(byElapsed, byDeadline));
}

/** Whether a minted code is still worth showing. Zero remaining means gone. */
export function pairingLive(input: {
  expiresAt: string;
  receivedAtMs: number;
  nowMs: number;
}): boolean {
  return pairingRemainingMs(input) > 0;
}

/**
 * The devices that have appeared since a set of ids was last known.
 *
 * This is the panel's only success signal, and it is a diff rather than a count for a
 * specific reason: a trader who revokes an old machine and pairs a new one in the same
 * sitting leaves the count unchanged, and a count-based check would sit there saying
 * "waiting" in front of a device that had already paired.
 *
 * Returns ids and not devices so the caller cannot accidentally hold a stale row from
 * before the refetch.
 */
export function newDeviceIds(
  known: readonly string[],
  devices: readonly { id: string }[],
): string[] {
  const before = new Set(known);
  return devices.filter((device) => !before.has(device.id)).map((device) => device.id);
}
