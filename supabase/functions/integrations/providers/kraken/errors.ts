/**
 * Kraken's `error` array → the `core/errors.ts` taxonomy.
 *
 * THE ONE FACT THAT SHAPES THIS FILE: KRAKEN FAILS WITH HTTP 200.
 * Verified against the live API rather than assumed. An unsigned
 * `POST /0/private/Balance` carrying only a nonce answers
 *
 *     HTTP 200  {"error":["EAPI:Invalid key"]}
 *
 * and so does the same call with a key and signature that are not real. A public
 * `GET /0/public/AssetPairs?pair=NOTAPAIR` answers `HTTP 200
 * {"error":["EQuery:Unknown asset pair"]}`. So an adapter that trusted the status code
 * would treat a rejected credential as a successful sync of zero rows, mark the
 * connection healthy, and leave a trader looking at an empty account with no error
 * anywhere. Every response has to be opened and read. `client.ts` does that on the way
 * through and nothing in `map/` ever sees a failed body.
 *
 * THE STRING FORMAT is `<severity><category>:<message>[:extra]` — `E` for error, `W`
 * for warning. The severity letter is load-bearing: a `W` entry can arrive *beside* a
 * populated `result`, and failing the call on it would discard good data over a notice.
 * `isFatal()` below is what distinguishes the two, and it is why the array is
 * partitioned rather than tested for emptiness.
 *
 * WHY THE PROVIDER'S OWN STRING IS ALWAYS ATTACHED
 * `providerCode` carries Kraken's verbatim first fatal entry — `EAPI:Invalid nonce`,
 * `EService:Throttled` — because the mapping below is a small number of prefixes over
 * an open set. When Kraken returns something not listed here it becomes `unknown`, and
 * the only way anyone will find out what it was is that the string was kept.
 */

import type { Capability } from "../../core/capabilities.ts";
import {
  authError,
  badRequest,
  type IntegrationError,
  permissionError,
  providerDown,
  rateLimited,
  unknownError,
} from "../../core/errors.ts";

/** An error entry that is fatal to the call, as opposed to a `W…` notice. */
export const isFatal = (entry: string): boolean => entry.startsWith("E");

/** The fatal entries, in order. Empty means the call succeeded. */
export const fatalErrors = (errors: readonly string[]): string[] => errors.filter(isFatal);

/**
 * `EService:Throttled:1616492376` → how long to wait, in milliseconds.
 *
 * Kraken's rate-limit guide documents this form as "EService: Throttled: [UNIX
 * timestamp]" and says to retry after the supplied timestamp. The timestamp is in
 * seconds; treating it as milliseconds would compute a wait of roughly negative fifty
 * years and produce an immediate retry into a live throttle, which is how a key gets
 * temporarily banned instead of merely slowed.
 *
 * `nowMs` is passed rather than read from `Date.now()` so the wait is assertable, and
 * the floor is one second because a `retryAfterMs` of zero would make the limiter's
 * penalty a no-op.
 */
export function throttleWaitMs(entry: string, nowMs: number): number {
  const parts = entry.split(":");
  const seconds = Number((parts[2] ?? "").trim());
  if (!Number.isFinite(seconds) || seconds <= 0) return 5_000;
  const wait = seconds * 1000 - nowMs;
  return Math.max(1_000, Math.min(wait, 5 * 60_000));
}

export interface KrakenErrorContext {
  /** The path the call was made to, for the log line. Never the body. */
  path: string;
  /** `clock.now()`, for `EService:Throttled`. */
  nowMs: number;
  /** The capability being read, where the caller knows it. */
  capability?: Capability;
}

/**
 * One Kraken error array → one `IntegrationError`.
 *
 * The first fatal entry decides the kind; the rest are appended to the message so a
 * multi-error response is not silently truncated to its first line.
 *
 * Three of these mappings are choices worth stating:
 *
 *  - `EAPI:Invalid nonce` is an `auth` kind but is marked **retryable**, which no other
 *    auth error is. The credential is fine; the nonce merely arrived out of order,
 *    which happens when two invocations overlap. The identical request will not work
 *    but the next one, with a fresh nonce, will. Kraken warns that *repeated* nonce
 *    errors risk a temporary ban, so this leans on the engine's backoff rather than
 *    retrying tightly.
 *  - `EGeneral:Permission denied` becomes `permission`, not `auth`. The distinction
 *    decides what the trader is told: `auth` says "your key is wrong", `permission`
 *    says "your key is right but is missing a query scope", and for a read-only
 *    integration the second is by far the more common mistake.
 *  - `EQuery:Unknown asset pair` becomes `badRequest` rather than `dataIntegrity`. It
 *    means we asked for a market that does not exist, which is our bug, not corrupt
 *    data from Kraken.
 */
export function krakenError(
  errors: readonly string[],
  context: KrakenErrorContext,
): IntegrationError {
  const fatal = fatalErrors(errors);
  const first = fatal[0] ?? "";
  const detail = fatal.length > 1 ? ` Kraken also said: ${fatal.slice(1).join("; ")}.` : "";
  const options = {
    providerCode: first,
    providerId: "kraken",
    ...(context.capability ? { capability: context.capability } : {}),
  };

  if (first.startsWith("EAPI:Invalid nonce")) {
    return authError(
      "Kraken rejected the request's nonce, which happens when two syncs for the same " +
        "key overlap. The next attempt will use a fresh one." +
        detail,
      { ...options, retryable: true },
    );
  }
  if (
    first.startsWith("EAPI:Invalid key") ||
    first.startsWith("EAPI:Invalid signature") ||
    first.startsWith("EAPI:Invalid session") ||
    first.startsWith("EGeneral:Invalid session")
  ) {
    return authError(
      "Kraken rejected this API key. Check the key and the private key were pasted in " +
        "full — Kraken shows the private key once — and that the key still exists on " +
        "the API page." +
        detail,
      { ...options, retryable: false },
    );
  }
  if (
    first.startsWith("EAPI:Rate limit exceeded") ||
    first.startsWith("EGeneral:Too many requests")
  ) {
    // No timestamp on this form, so the wait comes from the tier's decay: the slowest
    // published rate is 0.33 counter units per second, so a 15-unit counter drains in
    // about 45 seconds. Waiting a fraction of that and letting the limiter's own budget
    // do the rest is better than guessing longer.
    return rateLimited(15_000, undefined, options);
  }
  if (first.startsWith("EService:Throttled")) {
    return rateLimited(throttleWaitMs(first, context.nowMs), undefined, options);
  }
  if (first.startsWith("EGeneral:Permission denied") || first.startsWith("EAPI:Feature disabled")) {
    return context.capability
      ? permissionError(context.capability, undefined, options)
      : authError(
          "This Kraken key is missing a query permission for something the sync needs. " +
            "It needs Query Funds, Query Open Orders & Trades, Query Closed Orders & " +
            "Trades and Query Ledger Entries, and nothing else." +
            detail,
          { ...options, retryable: false },
        );
  }
  if (
    first.startsWith("EService:Unavailable") ||
    first.startsWith("EService:Busy") ||
    first.startsWith("EService:Market") ||
    first.startsWith("EDatabase:") ||
    first.startsWith("EGeneral:Internal error") ||
    first.startsWith("EGeneral:Temporary")
  ) {
    return providerDown(undefined, options);
  }
  if (
    first.startsWith("EGeneral:Invalid arguments") ||
    first.startsWith("EQuery:") ||
    first.startsWith("EAPI:Bad request")
  ) {
    return badRequest(`Kraken said: ${first}.${detail}`, options);
  }
  return unknownError(`Kraken answered ${context.path} with: ${first}.${detail}`, options);
}
