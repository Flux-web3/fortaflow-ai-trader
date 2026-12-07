/**
 * OKX's `code`/`msg` → the shared error taxonomy in `core/errors.ts`.
 *
 * THE ONE THING THAT MAKES THIS FILE NECESSARY: OKX ANSWERS ERRORS WITH HTTP 200.
 * Its documented error table lists an HTTP status beside every code, and for a large
 * part of the range that status is `200`. Rate limiting is the case that matters
 * most — `50011 Rate limit reached` arrives as a **200** with a body — so an adapter
 * that trusted the status code would treat a throttle as a successful empty read,
 * write nothing, mark the cursor as advanced and move the window forward. The trader
 * ends up with a silent gap in their history and no error anywhere to explain it.
 * That is the single worst outcome available in this layer, and it is why every
 * response goes through `unwrap()` below before anything looks at `data`.
 *
 * Success is `code === "0"` and nothing else. It is a string, not a number, in every
 * V5 response — as are all the numeric-looking fields — so the comparison is against
 * `"0"` deliberately and not against `0`.
 *
 * No new error classes are defined here. The taxonomy in `core/errors.ts` already
 * covers every case OKX produces, and a seventh provider inventing a seventh kind is
 * how a retry policy stops being reviewable in one place.
 */

import {
  authError,
  badRequest,
  dataIntegrityError,
  networkError,
  permissionError,
  providerDown,
  rateLimited,
  unknownError,
} from "../../core/errors.ts";
import type { IntegrationError } from "../../core/errors.ts";
import type { Capability } from "../../core/capabilities.ts";

/** The envelope every V5 endpoint returns, successful or not. */
export interface OkxEnvelope<T> {
  code?: string;
  msg?: string;
  data?: T;
}

export const OKX_PROVIDER_ID = "okx";

/**
 * How long to back off on a `50011`.
 *
 * OKX sends no `Retry-After` and no usage header, so this is our own number rather
 * than theirs. Two seconds is the width of every rate-limit window in the endpoint
 * table, which makes it the shortest wait that is guaranteed to clear the breach
 * rather than immediately re-trip it — and `rateLimited()` requires a figure
 * precisely so the retry loop is not left guessing.
 */
export const RATE_LIMIT_BACKOFF_MS = 2_000;

/**
 * The auth codes, with what each one actually means for the trader.
 *
 * Spelled out individually rather than collapsed into "auth failed" because these
 * five are the ones a trader can fix themselves, and the fix is different in each
 * case. Telling someone whose passphrase is wrong to check their secret key sends
 * them to re-copy a value that was never the problem.
 */
const AUTH_MESSAGES: Record<string, string> = {
  // The passphrase is the field a Binance or Bybit user does not expect to exist, so
  // it is the field most often left blank or filled with the account login password.
  "50104":
    "OKX needs the passphrase you chose when you created the API key. Reconnect and enter it.",
  "50105":
    "That passphrase is not the one set on this API key. It is the phrase you typed when creating the key, not your account password.",
  "50103": "The API key did not reach OKX. Reconnect the account and paste the key again.",
  "50111":
    "OKX does not recognise that API key. Check it was copied in full, and that it has not been deleted at OKX.",
  "50113":
    "OKX rejected the signature on our request. If the key and secret were pasted with no stray spaces, this is our fault and not yours.",
  "50114": "OKX refused the authorisation on this key.",
  // Not a credential fault at all: the key exists but was made on the other side of
  // the live/demo divide. Saying so is the difference between a trader re-pasting a
  // correct key ten times and them ticking the right box once.
  "50101":
    "That API key belongs to OKX's other environment. A demo key cannot read a live account, or the reverse.",
  "50110":
    "OKX is blocking our server's IP address for this key. If you set an IP allowlist when creating the key, this app's address is not on it — the simplest fix is to create the key with no IP restriction.",
  // Clock, not credential. Worth its own sentence because the message OKX sends reads
  // like a signing failure and sends people into the wrong code.
  "50102":
    "OKX rejected our request as out of date, which means this server's clock has drifted from theirs. Nothing is wrong with your key.",
  "50112": "OKX rejected the timestamp on our request. Nothing is wrong with your key.",
};

/** Codes meaning "their side is unwell", which are worth retrying unchanged. */
const PROVIDER_DOWN_CODES = new Set(["50001", "50026", "50013"]);

/**
 * Codes meaning "we asked wrongly", which are not worth retrying at all.
 *
 * Only codes confirmed from the published error table are listed. `51001` is the
 * instrument-not-found case and is the one a caller can actually trip by passing an
 * `instId` for a market that has been delisted.
 */
const BAD_REQUEST_CODES = new Set(["50000", "50002", "51001"]);

/**
 * `50004` is documented as "API endpoint request timeout" with the explicit warning
 * that it "does not mean that the request was successful or failed". It is therefore
 * a network condition and retryable, not a malformed request — and on a read-only
 * adapter retrying is unambiguously safe, because re-reading a page cannot duplicate
 * anything. The upsert key is what makes that true; see `repo/tables.ts`.
 */
const TIMEOUT_CODES = new Set(["50004"]);

/**
 * One OKX `code`/`msg` pair → an `IntegrationError`.
 *
 * `capability` is threaded through so a permission failure names what it was trying
 * to read, which is what lets the UI say "this key cannot read transactions" and
 * offer to drop that one capability from the sync rather than failing the whole
 * connection.
 *
 * The provider's own `msg` is attached as `providerCode` context but is *not* used as
 * the trader-facing sentence. OKX's messages are terse and sometimes contain
 * placeholder braces (`Your IP {param0} is not...`), and rendering a raw template to
 * a trader is worse than saying nothing. The verbatim text still reaches the log.
 */
export function mapOkxError(code: string, msg: string, capability?: Capability): IntegrationError {
  const options = {
    providerCode: code,
    providerId: OKX_PROVIDER_ID,
    ...(capability ? { capability } : {}),
  };

  if (code === "50011") return rateLimited(RATE_LIMIT_BACKOFF_MS, undefined, options);
  if (TIMEOUT_CODES.has(code)) return networkError(undefined, options);
  if (PROVIDER_DOWN_CODES.has(code)) return providerDown(undefined, options);

  const authMessage = AUTH_MESSAGES[code];
  if (authMessage !== undefined) return authError(authMessage, { ...options, retryable: false });

  // `59500` is "only the API key of the main account has permission" — a real
  // permission boundary rather than a bad key, and one a trader fixes by connecting
  // the main account instead of a sub-account.
  if (code === "59500" && capability) {
    return permissionError(
      capability,
      "This endpoint only accepts an API key from the OKX main account. A sub-account key cannot read it.",
      { ...options, retryable: false },
    );
  }

  if (BAD_REQUEST_CODES.has(code)) {
    return badRequest(`OKX answered ${code}.`, { ...options, retryable: false });
  }

  // Everything else. OKX publishes several thousand codes and enumerating the ones
  // this adapter cannot provoke would be a list that rots; an unrecognised code is
  // reported honestly with its number rather than guessed at.
  return unknownError(`OKX answered code ${code}${msg ? `: ${msg}` : ""}.`, options);
}

/**
 * The only sanctioned way to get at a V5 response body.
 *
 * Called on every response including the ones that arrived as HTTP 200, for the
 * reason set out at the top of this file. `data` is required to be an array because
 * every V5 endpoint returns one — even the single-object reads like
 * `/account/config` and `/account/balance` wrap their one object in a one-element
 * array — so a non-array `data` on a `code: "0"` response means the shape changed
 * under us, and that is a `dataIntegrity` failure rather than something to coerce.
 *
 * Coercing it would be the tempting fix and it is the wrong one: an adapter that
 * quietly turned an unexpected shape into an empty list would report a successful
 * sync of zero rows, which is exactly the silent hole this whole file exists to
 * prevent.
 */
export function unwrap<T>(body: unknown, capability?: Capability): T[] {
  if (body === null || typeof body !== "object") {
    throw dataIntegrityError("OKX returned a response that was not a JSON object.", {
      providerId: OKX_PROVIDER_ID,
      ...(capability ? { capability } : {}),
    });
  }
  const envelope = body as OkxEnvelope<unknown>;
  const code = typeof envelope.code === "string" ? envelope.code : "";
  const msg = typeof envelope.msg === "string" ? envelope.msg : "";

  if (code !== "0") throw mapOkxError(code || "unknown", msg, capability);

  if (!Array.isArray(envelope.data)) {
    throw dataIntegrityError(
      "OKX returned a success code with no data array, which is not a shape this endpoint has ever had.",
      { providerId: OKX_PROVIDER_ID, ...(capability ? { capability } : {}) },
    );
  }
  return envelope.data as T[];
}

/**
 * The first row of a single-object endpoint, or undefined when there is none.
 *
 * Separate from `unwrap` because "no rows" is a legitimate answer from
 * `/account/positions` and an impossible one from `/account/config`, and the two
 * callers want different handling of the same shape. Under
 * `noUncheckedIndexedAccess` the indexed access is already `T | undefined`, so the
 * caller is forced to decide — which is the point.
 */
export const firstRow = <T>(rows: T[]): T | undefined => rows[0];
