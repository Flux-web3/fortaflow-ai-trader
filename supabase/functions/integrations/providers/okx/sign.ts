/**
 * OKX V5 request signing: HMAC-SHA256 over `timestamp + METHOD + requestPath + body`,
 * **base64**, carried in `OK-ACCESS-*` headers.
 *
 * Every clause below was read off OKX's own V5 documentation rather than inferred,
 * because three of the four ways this differs from Binance are silent failures:
 *
 *   1. THE DIGEST IS BASE64, NOT HEX. The docs work the example as
 *      `CryptoJS.enc.Base64.stringify(CryptoJS.HmacSHA256(timestamp + 'GET' +
 *      '/api/v5/account/balance?ccy=BTC', SecretKey))`. A hex digest is accepted by
 *      the type system and rejected by OKX with `50113 Invalid Sign`.
 *   2. THERE IS A THIRD CREDENTIAL. `OK-ACCESS-PASSPHRASE` is a user-chosen string
 *      set when the key was created. It is not derivable from the key or the secret,
 *      it is a secret in its own right, and it travels as a plain header — it is not
 *      part of the pre-hash. Omitting it yields `50105 Passphrase can not be empty`,
 *      which reads like a signing bug and is not.
 *   3. THE TIMESTAMP IS AN ISO-8601 INSTANT, NOT EPOCH MILLISECONDS. The documented
 *      shape is `2020-12-08T09:08:57.715Z` — UTC, three decimal places. Sending
 *      `1607418537715` is a 30-second-window failure (`50102 Timestamp request
 *      expired`) on every request, forever.
 *   4. THE QUERY STRING IS PART OF THE SIGNED PATH. The docs are explicit: "GET
 *      request parameters are counted as requestpath, not body." So `?ccy=BTC` is
 *      inside the hash, and a transport that re-encodes or reorders a `query` bag
 *      would send bytes we did not sign.
 *
 * Point 4 is why this module returns a `url` with the query already appended and
 * never populates `HttpRequest.query`, exactly as `providers/binance/sign.ts` does
 * and for exactly the same reason: the string that was hashed and the string that is
 * sent must be the same one, and nothing downstream may be given the chance to
 * disagree. `HttpRequest.form` is deliberately unused here — OKX signs a JSON body,
 * not a urlencoded form, and this adapter is read-only so it never sends a body at
 * all.
 *
 * WHAT IS NOT SIGNED, AND MUST NOT BE: `x-simulated-trading`. Demo trading on OKX is
 * selected by that header against the *same* host, not by a separate testnet
 * domain — confirmed from the docs, and it is the assumption most worth not making,
 * because a demo credential sent to a guessed `testnet.` host fails in a way that
 * looks like bad credentials.
 */

import type { ClockLike } from "../../sync/ports.ts";

/** A value we are willing to put in a signed query string. */
export type QueryValue = string | number | boolean | undefined;

/** The four `OK-ACCESS-*` headers plus whatever else the caller needs. */
export type OkxHeaders = Record<string, string>;

export interface SignedRequest {
  /** The path with its query string, e.g. `/api/v5/trade/fills-history?instType=SPOT`. */
  requestPath: string;
  /** `OK-ACCESS-KEY`, `-SIGN`, `-TIMESTAMP`, `-PASSPHRASE`, and the demo flag. */
  headers: OkxHeaders;
}

/**
 * OKX rejects a request whose timestamp is more than 30 seconds from its own clock
 * with `50102 Timestamp request expired`. Recorded as a constant because it is the
 * budget `verify()`'s skew measurement is checked against: a host more than this far
 * out cannot sign anything, and saying so at connect time is far kinder than letting
 * every later sync fail with what looks like a credential problem.
 */
export const MAX_TIMESTAMP_DRIFT_MS = 30_000;

/** The header that selects demo trading. Same host, different header — see above. */
export const SIMULATED_TRADING_HEADER = "x-simulated-trading";

const encoder = new TextEncoder();

/**
 * Base64 of raw bytes, without reaching for a runtime global.
 *
 * `btoa` is available in Deno and in browsers and takes a latin-1 string, which is
 * why the bytes are mapped through `String.fromCharCode` one at a time rather than
 * being decoded as UTF-8 — an HMAC digest is arbitrary binary and decoding it as
 * text would mangle every byte above 0x7f. `Deno.*` is untouched deliberately:
 * `tests/architecture/testability.test.ts` scans source text and fails the build on
 * it, and this file has to run under bun as well.
 */
const toBase64 = (buffer: ArrayBuffer): string => {
  const bytes = new Uint8Array(buffer);
  let latin1 = "";
  for (const byte of bytes) latin1 += String.fromCharCode(byte);
  return btoa(latin1);
};

/**
 * HMAC-SHA256, base64-encoded.
 *
 * Exported so the encoding can be pinned by a unit test rather than proven only by a
 * live call we are not permitted to make: with a fixed secret and a fixed pre-hash
 * string the digest is deterministic, and a test asserting the base64 string is what
 * distinguishes "we implemented the documented scheme" from "our helper agrees with
 * itself". This is the whole reason signing correctness does not need a network.
 */
export async function hmacSha256Base64(secret: string, payload: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  return toBase64(await crypto.subtle.sign("HMAC", key, encoder.encode(payload)));
}

/**
 * The canonical query string: undefined dropped, insertion order kept.
 *
 * Order is preserved rather than sorted because the signed bytes are these bytes.
 * OKX does not require any particular ordering, but it does require that the string
 * it hashes is the string it received, so the only rule that matters is that this
 * function is the single producer of both.
 *
 * Empty-string values are dropped alongside `undefined`. OKX treats `instId=` as a
 * filter for an instrument literally named "" and answers with an empty list, which
 * is indistinguishable from "this account has no fills" — a silent hole in a
 * backfill rather than an error anybody would notice.
 */
export function canonicalQuery(params: Record<string, QueryValue>): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === "") continue;
    search.append(key, String(value));
  }
  return search.toString();
}

/**
 * `1607418537715` → `2020-12-08T09:08:57.715Z`.
 *
 * Exported because it is the one piece of the scheme a caller outside signing needs:
 * `verify()` reports skew in milliseconds and wants to log both forms, and a second
 * private copy of this formatting is a second place for the millisecond precision to
 * be dropped. `toISOString()` is specified to produce exactly three fractional
 * digits and a `Z`, which is what OKX documents, so no manual formatting is needed —
 * and manual formatting is where the leading zeros get lost.
 */
export const okxTimestamp = (epochMs: number): string => new Date(epochMs).toISOString();

export interface SignOptions {
  apiKey: string;
  apiSecret: string;
  /** The third credential. A secret: never logged, never in the pre-hash. */
  passphrase: string;
  clock: ClockLike;
  /** Add to our clock to reach OKX's, from `VerifyResult.serverTimeSkewMs`. */
  timeOffsetMs?: number;
  /** True selects demo trading via header. There is no separate demo host. */
  simulated?: boolean;
}

/**
 * Sign a read request for a private V5 endpoint.
 *
 * `method` is a parameter rather than hard-coded `"GET"` even though this adapter
 * only ever reads, because the pre-hash string contains it and a future caller
 * passing a lower-case `"get"` would produce a valid-looking signature OKX rejects.
 * Taking it explicitly and upper-casing it here means there is one place that can be
 * wrong, and it is right.
 *
 * `timeOffsetMs` exists because an edge host's clock is not ours to trust and OKX's
 * tolerance is a hard 30 seconds. `verify()` measures the offset once against
 * `GET /api/v5/public/time` and every later signature carries it, so a host running
 * fast is corrected on one line rather than failing every sync with `50102`.
 */
export async function signRequest(
  method: string,
  path: string,
  params: Record<string, QueryValue>,
  options: SignOptions,
): Promise<SignedRequest> {
  const query = canonicalQuery(params);
  const requestPath = query ? `${path}?${query}` : path;
  const timestamp = okxTimestamp(options.clock.now() + (options.timeOffsetMs ?? 0));
  // The body is omitted entirely rather than sent as `""`, which is what the docs
  // describe for a GET and what the worked example does. A read-only adapter has no
  // body to sign, and appending an empty string is a no-op only by luck of how
  // concatenation works — spelling it out invites someone to "fix" it later.
  const prehash = `${timestamp}${method.toUpperCase()}${requestPath}`;
  const sign = await hmacSha256Base64(options.apiSecret, prehash);
  return {
    requestPath,
    headers: {
      "OK-ACCESS-KEY": options.apiKey,
      "OK-ACCESS-SIGN": sign,
      "OK-ACCESS-TIMESTAMP": timestamp,
      "OK-ACCESS-PASSPHRASE": options.passphrase,
      // Documented as required for bodies. Harmless on a GET and cheaper to send
      // unconditionally than to reason about per endpoint.
      "Content-Type": "application/json",
      ...(options.simulated ? { [SIMULATED_TRADING_HEADER]: "1" } : {}),
    },
  };
}

/**
 * The header bag for a *public* V5 endpoint — instruments, server time.
 *
 * Spelled separately rather than defaulted from `signRequest`, because signing a
 * public endpoint is not merely wasteful: `GET /api/v5/public/time` is how skew is
 * measured, and measuring it with a request that could itself be rejected for skew
 * is a diagnostic that fails exactly when it is needed. The demo header is still
 * carried, since a demo connection's instrument list is the demo one.
 */
export const publicHeaders = (simulated: boolean): OkxHeaders =>
  simulated ? { [SIMULATED_TRADING_HEADER]: "1" } : {};
