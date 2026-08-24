/**
 * Bybit V5 request signing: HMAC-SHA256, lower-case hex, carried in headers.
 *
 * THE CONCATENATION ORDER, QUOTED FROM THE DOCS RATHER THAN REMEMBERED
 * `https://bybit-exchange.github.io/docs/v5/guide` states it twice, once per verb:
 *
 *   "For GET requests: timestamp + API key + recv_window + queryString"
 *   "For POST requests: timestamp + API key + recv_window + jsonBodyString"
 *
 * and works an example: timestamp `1658384314791`, the key, `5000`, and the query
 * string concatenate to
 *   `1658384314791XXXXXXXXXX5000category=option&symbol=BTC-29JUL22-25000-C`
 * with no separators of any kind between the four parts. Only the GET form is
 * implemented here, because this provider is read-only and every endpoint FortaFlow
 * reads is a GET — see the note at the bottom of this file.
 *
 * Getting this order wrong produces `retCode 10004 Error sign, please check your
 * signature generation algorithm`, which is only observable against the live API.
 * That is why the order is transcribed from the documentation above rather than
 * inferred from a client library, and why `signGet` is exported for a unit test with
 * a fixed injected clock: the digest is the one part of this provider that can be
 * proven correct here.
 *
 * WHY THE QUERY STRING IS BUILT HERE AND NOT BY THE TRANSPORT
 * The same reason as `providers/binance/sign.ts`: Bybit hashes the literal bytes of
 * the query string, so the string that was hashed and the string that is sent have to
 * be the same one. Handing `HttpRequest.query` a bag and trusting the transport's
 * serialiser to preserve insertion order and encode identically is how a `10004`
 * becomes an afternoon in the HMAC code. One function produces both halves, and the
 * result travels inside `url` where nothing downstream can reorder it.
 *
 * A DOCUMENTED INCONSISTENCY WORTH KNOWING ABOUT
 * Step 3 of the guide's prose says to put the signature in `X-BAPI-API-KEY`. The
 * header table and every sample request put it in `X-BAPI-SIGN`, and the table is
 * what is implemented here. If a signature ever fails against the live API with
 * correct-looking input, this is the first thing to re-read — not the digest.
 */

import type { ClockLike } from "../../sync/ports.ts";

/** A value we are willing to put in a signed query. */
export type QueryValue = string | number | boolean | undefined;

export interface SignedGet {
  /** `category=linear&limit=100`, already signed, ready to append to a path. */
  queryString: string;
  /** The four `X-BAPI-*` headers. Never the secret itself. */
  headers: Record<string, string>;
}

/**
 * Bybit's own default, stated in the guide's header table as "milliseconds, defaults
 * to 5,000".
 *
 * Left at the documented default rather than widened the way the Binance adapter
 * widens its own, because Bybit's acceptance rule is asymmetric:
 *
 *   server_time - recv_window <= timestamp < server_time + 1000
 *
 * `recvWindow` only buys tolerance for a request that arrives *late*. A request whose
 * timestamp is more than one second in the provider's future is rejected no matter
 * how large this is, so the fix for a drifting host is `timeOffsetMs` below and not a
 * bigger window. Widening it past what we need would only lengthen the interval in
 * which a captured request could be replayed.
 */
export const DEFAULT_RECV_WINDOW_MS = 5_000;

/**
 * How far ahead of Bybit's clock a timestamp may be, from the rule quoted above.
 *
 * Exported so `verify()` can turn a measured skew into a sentence for the trader
 * instead of leaving them with `10002 The request time exceeds the time window
 * range` and no idea that their problem is a clock.
 */
export const MAX_CLOCK_LEAD_MS = 1_000;

const encoder = new TextEncoder();

const toHex = (buffer: ArrayBuffer): string => {
  const bytes = new Uint8Array(buffer);
  let out = "";
  for (const byte of bytes) out += byte.toString(16).padStart(2, "0");
  return out;
};

/**
 * HMAC-SHA256 as lower-case hex.
 *
 * Bybit accepts RSA_SHA256 as an alternative and base64-encodes that one; only the
 * HMAC form is implemented, because that is what the descriptor's `auth.kind` claims
 * and an adapter that quietly supported a second scheme would make the claim untrue.
 */
export async function hmacSha256Hex(secret: string, payload: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  return toHex(await crypto.subtle.sign("HMAC", key, encoder.encode(payload)));
}

/**
 * The canonical query string: undefined values dropped, insertion order kept.
 *
 * Order is preserved rather than sorted because Bybit signs whatever string it is
 * given and the same string is sent — so any stable order works, and preserving the
 * caller's makes a failing request readable in a log. Undefined is dropped rather
 * than sent empty because Bybit answers an empty `startTime` with `10001 Request
 * parameter error`, and an optional window bound is the parameter most likely to be
 * absent.
 */
export function canonicalQuery(params: Record<string, QueryValue>): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined) continue;
    search.append(key, String(value));
  }
  return search.toString();
}

export interface SignOptions {
  apiKey: string;
  apiSecret: string;
  clock: ClockLike;
  /** Milliseconds to add to our clock to reach Bybit's, from `VerifyResult.serverTimeSkewMs`. */
  timeOffsetMs?: number;
  recvWindowMs?: number;
}

/**
 * Sign a GET for a private V5 endpoint.
 *
 * The timestamp comes from the injected `ClockLike` and never from `Date.now()`, which
 * is what makes the digest assertable: a test fixes the clock at one instant, and the
 * expected hex is a constant rather than something recomputed by the same code under
 * test.
 *
 * `timeOffsetMs` exists because an edge host's clock is not ours to trust, and Bybit's
 * one-second future tolerance is tight enough that an unremarkable amount of drift
 * breaks every request. `verify()` measures it once against `GET /v5/market/time` and
 * every later call applies it here, so the correction lives on one line instead of in
 * five call sites.
 */
export async function signGet(
  params: Record<string, QueryValue>,
  options: SignOptions,
): Promise<SignedGet> {
  const recvWindow = options.recvWindowMs ?? DEFAULT_RECV_WINDOW_MS;
  const timestamp = options.clock.now() + (options.timeOffsetMs ?? 0);
  const queryString = canonicalQuery(params);
  // timestamp + apiKey + recvWindow + queryString, no separators. See the file header.
  const payload = `${timestamp}${options.apiKey}${recvWindow}${queryString}`;
  const signature = await hmacSha256Hex(options.apiSecret, payload);
  return {
    queryString,
    headers: {
      "X-BAPI-API-KEY": options.apiKey,
      "X-BAPI-TIMESTAMP": String(timestamp),
      "X-BAPI-RECV-WINDOW": String(recvWindow),
      "X-BAPI-SIGN": signature,
    },
  };
}

/**
 * There is deliberately no `signPost` in this file.
 *
 * Every capability FortaFlow reads from Bybit is a documented GET, and the POST half
 * of V5 is where order placement, amendment, cancellation and asset transfer live. Not
 * writing the helper is a cheaper guarantee than writing it and trusting six call
 * sites not to reach for it, and it is the form the architecture test can actually
 * check. If a future read-only endpoint is POST-only, the construction is the same
 * with the JSON body string in place of the query string — but adding it should be a
 * reviewed change, not a convenience already sitting here.
 */
