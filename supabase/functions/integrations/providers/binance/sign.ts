/**
 * Binance request signing: HMAC-SHA256 over the query string, hex, appended last.
 *
 * Verified against the live API rather than assumed. An unsigned GET to
 * `/api/v3/myTrades` answers `-1102 Mandatory parameter 'signature' was not sent`,
 * and an unsigned GET to `/sapi/v1/account/apiRestrictions` answers `-2014 API-key
 * format invalid`, which is how we know both endpoints exist, that the signature
 * travels in the query and that the key travels in a header.
 *
 * WHY THE QUERY STRING IS BUILT HERE AND NOT BY THE TRANSPORT
 * Binance signs the literal bytes of the query string, so the string that was
 * hashed and the string that is sent have to be the same one. Handing the transport
 * a `query` bag and hoping its serialiser preserves insertion order — and encodes
 * exactly as we did — is the classic source of a `-1022 Signature for this request
 * is not valid` that sends whoever is debugging it into the HMAC code, which is
 * fine. So the canonical string is assembled once, signed, and passed on inside
 * `url`. Nothing downstream can reorder it.
 *
 * There is deliberately no percent-encoding of values here beyond what
 * `URLSearchParams` does, because every parameter Binance's read endpoints take is
 * a symbol, an integer or an enum. If a provider parameter ever needs a comma or a
 * bracket — `symbols=["BTCUSDT"]` on some sapi endpoints — it must be encoded the
 * same way in both halves, which is why one function produces both.
 */

import type { ClockLike } from "../../sync/ports.ts";

/** A value we are willing to put in a signed query. */
export type QueryValue = string | number | boolean | undefined;

export interface SignedQuery {
  /** `symbol=BTCUSDT&timestamp=1700000000000&signature=abc…`, ready to append. */
  queryString: string;
  /** The header bag, containing only the API key. Never the secret. */
  headers: Record<string, string>;
}

/**
 * `recvWindow` is capped by Binance at 60000ms and defaults to 5000ms server-side.
 * Ten seconds is the compromise a scheduled backfill wants: long enough that a slow
 * edge invocation does not reject on arrival, short enough that a replayed request
 * is not accepted an hour later.
 */
export const DEFAULT_RECV_WINDOW_MS = 10_000;

/** Binance's cap. A larger value is rejected with `-1021`. */
export const MAX_RECV_WINDOW_MS = 60_000;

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
 * Exported because the signature is the one part of this provider worth testing
 * against a published vector: Binance's own documentation works an example with
 * secret `NhqPtmdSJYdKjVHjA7PZj4Mge3R5YNiP1e3UZjInClVN65XAbvqqM6A7H5fATj0j`, and a
 * test that reproduces its digest proves the encoding rather than proving that our
 * own helper agrees with itself.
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
 * Undefined is dropped rather than sent empty because Binance rejects an empty
 * `startTime` with `-1100 Illegal characters found in parameter`, and an optional
 * window bound is exactly the parameter most likely to be absent.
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
  /** Milliseconds to add to our clock to reach Binance's, from `VerifyResult.serverTimeSkewMs`. */
  timeOffsetMs?: number;
  recvWindowMs?: number;
}

/**
 * Sign a set of parameters for a `SIGNED` (TRADE or USER_DATA) endpoint.
 *
 * `timestamp` is appended before signing and `signature` after, in that order,
 * because Binance hashes everything preceding `signature` and ignores its position
 * only by accident of most client libraries putting it last. Doing what the docs
 * describe rather than what happens to work is the difference between this surviving
 * a change to their parser and not.
 *
 * `timeOffsetMs` exists because an edge runtime's clock is not ours to trust. A host
 * running two seconds fast produces a timestamp in Binance's future, which is
 * rejected outright with `-1021 Timestamp for this request was 1000ms ahead of the
 * server's time` — a message that reads like a bug in the signing code and is not.
 * The offset is measured once by `verify()` against `GET /api/v3/time` and applied
 * here, so the fix lives on one line rather than in every call site.
 */
export async function signQuery(
  params: Record<string, QueryValue>,
  options: SignOptions,
): Promise<SignedQuery> {
  const recvWindow = Math.min(options.recvWindowMs ?? DEFAULT_RECV_WINDOW_MS, MAX_RECV_WINDOW_MS);
  const timestamp = options.clock.now() + (options.timeOffsetMs ?? 0);
  const base = canonicalQuery({ ...params, recvWindow, timestamp });
  const signature = await hmacSha256Hex(options.apiSecret, base);
  return {
    queryString: `${base}&signature=${signature}`,
    headers: { "X-MBX-APIKEY": options.apiKey },
  };
}

/**
 * The header bag for an endpoint that needs the key but no signature.
 *
 * A handful of Binance reads are `USER_STREAM`/`MARKET_DATA` security type: keyed,
 * unsigned. None of them are in FortaFlow's read set today, but `verify()` probes
 * `GET /api/v3/time` unauthenticated and then `/sapi/v1/account/apiRestrictions`
 * signed, and having the two cases spelled separately keeps a future caller from
 * signing something that must not be signed.
 */
export const keyOnlyHeaders = (apiKey: string): Record<string, string> => ({
  "X-MBX-APIKEY": apiKey,
});
