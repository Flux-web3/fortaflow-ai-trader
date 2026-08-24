/**
 * Kraken Spot request signing: HMAC-SHA512 over path ++ SHA-256(nonce ++ body).
 *
 * ── WHY THIS FILE CONTAINS `POST` AND IS STILL READ-ONLY ────────────────────────
 * Kraken has no authenticated GET. Every private endpoint on the Spot REST API is
 * declared `post:` in Kraken's own OpenAPI document (`docs.kraken.com/openapi/
 * spot-rest.yaml`, servers `https://api.kraken.com/0`), including the purely
 * informational ones this adapter uses: Balance, BalanceEx, TradeBalance,
 * OpenOrders, ClosedOrders, TradesHistory, Ledgers and OpenPositions. The verb is
 * Kraken's transport requirement — the request body is where the nonce and the
 * filters travel, and the nonce is what makes the signature replay-proof. None of
 * those calls changes any state on the account.
 *
 * So a reviewer who greps this provider for `"POST"` will find it, and that is
 * correct. What is deliberately absent, and must stay absent, is the set of
 * endpoints that do change state. This adapter does not implement and must never
 * implement: AddOrder, AddOrderBatch, AmendOrder, EditOrder, CancelOrder,
 * CancelAll, CancelAllOrdersAfter, Withdraw, WithdrawCancel, WalletTransfer,
 * Earn/Allocate, Earn/Deallocate, or the subaccount transfer endpoints. The API
 * key FortaFlow asks a trader to create needs exactly four query permissions —
 * funds, open orders & trades, closed orders & trades, ledger entries — and never
 * "Create & modify orders", "Cancel/close orders", "Withdraw funds" or
 * "Deposit funds". `descriptor.ts` states that as `auth.requiredScopes`.
 *
 * ── THE CONSTRUCTION, FROM KRAKEN'S AUTHENTICATION GUIDE ────────────────────────
 *   API-Sign = base64( HMAC-SHA512( uriPath ++ SHA256( nonce ++ postBody ),
 *                                   base64decode(apiSecret) ) )
 *
 * Four traps, each of which produces the same opaque `EAPI:Invalid key` and none of
 * which is visible from the error:
 *
 *  1. The secret is base64. It must be decoded to bytes before it keys the HMAC.
 *     Using its ASCII form silently produces a wrong-but-well-formed signature.
 *  2. `uriPath` is the part starting at `/0/private`, not the whole URL, and not
 *     the query string. Kraken's guide says so in as many words.
 *  3. The SHA-256 digest is prepended as *raw bytes*, not as hex and not as
 *     base64. `message = pathBytes ++ digestBytes`.
 *  4. The body must be hashed byte for byte as transmitted. That is why the
 *     encoded form is built here, once, and handed to the transport through
 *     `HttpRequest.form` — the field that exists in `core/adapter.ts` precisely so
 *     a transport cannot re-serialise a signed body into a different ordering.
 *
 * Kraken publishes a worked vector, which is the only honest way to test an HMAC:
 *   secret  kQH5HW/8p1uGOVjbgWA7FunAmGO8lsSUXNsu3eow76sz84Q18fWxnyRzBHCd3pd5nE9qa99HAZtuZuj6F1huXg==
 *   nonce   1616492376594
 *   body    nonce=1616492376594&ordertype=limit&pair=XBTUSD&price=37500&type=buy&volume=1.25
 *   path    /0/private/AddOrder
 *   API-Sign 4/dpxb3iT4tp/ZCVEwSnEsLxx0bqyhLpdfOpc6fn7OR8+UClSV5n9E6aSS8MPtnRfp32bAb0nmbRn6H8ndwLUQ==
 * The vector's path and body are Kraken's, from a mutating endpoint this adapter
 * never calls; they are input to a pure function here and nothing constructs a
 * request from them. A unit test that reproduces that string proves the encoding.
 * A test that only checks our helper agrees with itself proves nothing.
 */

import type { ClockLike } from "../../sync/ports.ts";
import { authError, badRequest } from "../../core/errors.ts";

const encoder = new TextEncoder();

/** Bytes to base64, in a loop rather than a spread — see `core/crypto.ts` for why. */
const toBase64 = (bytes: Uint8Array): string => {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 1) binary += String.fromCharCode(bytes[i] as number);
  return btoa(binary);
};

/**
 * Base64 to bytes, or an `auth` error naming the field.
 *
 * A secret pasted one character short still decodes under `atob` about three times
 * in four, so a decode failure is the *lucky* case: it is caught here and reported
 * as a credential the trader must re-enter. The unlucky case is a clean decode to
 * the wrong bytes, which surfaces as `EAPI:Invalid key` and is mapped to the same
 * advice in `errors.ts`. Either way the trader is told to re-paste rather than
 * being left with a connection that retries forever.
 *
 * THE RETURN TYPE IS `Uint8Array<ArrayBuffer>` ON PURPOSE, not the bare `Uint8Array`
 * that reads more naturally. Since TypeScript 5.7 the element type is generic over its
 * backing store and bare `Uint8Array` means `Uint8Array<ArrayBufferLike>`, which admits
 * a `SharedArrayBuffer`; WebCrypto's `BufferSource` does not, so `importKey` rejects it
 * with an overload error. `new Uint8Array(length)` below already allocates a plain,
 * non-shared `ArrayBuffer`, so this annotation narrows the type to what the value has
 * always been and changes not one byte of the key material. Widening it back to
 * `Uint8Array` reintroduces the compile error; casting through `as unknown as` would
 * silence it while leaving the real question — which bytes key the HMAC — unanswered.
 */
const fromBase64 = (value: string): Uint8Array<ArrayBuffer> => {
  let binary: string;
  try {
    binary = atob(value);
  } catch {
    throw authError(
      "That Kraken API secret is not valid base64. Copy it again from the API key " +
        "page — Kraken shows the private key once, in full, when the key is created.",
      { retryable: false, providerId: "kraken" },
    );
  }
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
};

/**
 * A strictly increasing nonce, seeded from the injected clock.
 *
 * Kraken's rule: "always increasing, unsigned 64-bit integer for each request that
 * is made with a particular API key". Note *per key*, not per process — the high
 * water mark lives on Kraken's side and there is no way to lower it, so a nonce
 * generator that counted from zero would work once and then fail forever after the
 * first deploy. Milliseconds since the epoch is the customary source because it
 * survives a restart already ahead of where it left off.
 *
 * Milliseconds alone are not enough, which is the part most implementations get
 * wrong: an edge invocation issues Balance, TradeBalance and OpenPositions back to
 * back and two of them land in the same millisecond, producing two equal nonces and
 * an `EAPI:Invalid nonce` on the second. `Math.max(now, last + 1)` keeps the clock
 * as the floor and guarantees strict increase within a process.
 *
 * What it cannot guarantee is strict increase *across* processes: two Edge Function
 * invocations syncing the same connection concurrently can interleave. That is why
 * `descriptor.ts` lists a nonce window as recommended key configuration and why the
 * sync engine leases a job before working it. The residual risk is stated rather
 * than papered over, because a nonce error is retryable and a wrong claim is not.
 *
 * `ClockLike` is injected rather than read from `Date.now()` so a test can pin the
 * instant and assert the exact nonce, and so the collision path above is provable
 * with a clock that returns the same millisecond twice.
 */
export class KrakenNonce {
  private last = 0;

  constructor(private readonly clock: ClockLike) {}

  /** The next nonce, as the decimal string that goes in the body and the hash. */
  next(): string {
    const value = Math.max(Math.trunc(this.clock.now()), this.last + 1);
    this.last = value;
    return String(value);
  }
}

/** A value we are willing to put in a signed body. `undefined` is dropped. */
export type FormValue = string | number | boolean | undefined;

/** What a signed private call needs: the exact form to send, and the two headers. */
export interface SignedPrivateRequest {
  /** Insertion-ordered, already stringified. Goes to `HttpRequest.form` untouched. */
  form: Record<string, string>;
  /** `API-Key` and `API-Sign`. Never the secret. */
  headers: Record<string, string>;
}

/**
 * The canonical form: `undefined` dropped, insertion order kept, nonce first.
 *
 * Exported so a test can assert the bytes that were hashed without reaching into the
 * signer. Order is preserved because `URLSearchParams` preserves it and
 * `fetchTransport()` in `config.ts` re-encodes with the same class — so the string
 * signed here and the string sent are the same string. Anything that sorted the keys
 * on the way out would break every signature and the error would blame the HMAC.
 */
export function canonicalForm(params: Record<string, FormValue>): Record<string, string> {
  const form: Record<string, string> = {};
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined) continue;
    form[key] = String(value);
  }
  return form;
}

/**
 * `base64( HMAC-SHA512( path ++ SHA256( nonce ++ body ), base64decode(secret) ) )`.
 *
 * Split out from `signPrivateRequest` and exported so the published vector in this
 * file's header can be asserted directly: given that secret, that path and that
 * encoded body, this must return that string. Nothing else in this provider is
 * testable against a value Kraken published, which makes this the one function
 * where a test is evidence rather than a restatement.
 *
 * `body` is the already-encoded form, and `nonce` must be the same nonce that
 * appears inside it. Both are parameters rather than derived here because the caller
 * is the only place that knows the transmitted bytes.
 */
export async function krakenSignature(
  apiSecret: string,
  uriPath: string,
  nonce: string,
  body: string,
): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(nonce + body));
  const pathBytes = encoder.encode(uriPath);
  const digestBytes = new Uint8Array(digest);
  const message = new Uint8Array(pathBytes.length + digestBytes.length);
  message.set(pathBytes, 0);
  message.set(digestBytes, pathBytes.length);

  const key = await crypto.subtle.importKey(
    "raw",
    // Deno's WebCrypto wants an ArrayBuffer-backed view; the decoded secret already is.
    fromBase64(apiSecret),
    { name: "HMAC", hash: "SHA-512" },
    false,
    ["sign"],
  );
  return toBase64(new Uint8Array(await crypto.subtle.sign("HMAC", key, message)));
}

/** The prefix every path this adapter signs must carry. See trap 2 in the header. */
export const PRIVATE_PATH_PREFIX = "/0/private/";

export interface SignPrivateOptions {
  apiKey: string;
  apiSecret: string;
  nonce: KrakenNonce;
  /** A one-time password, only when the trader has 2FA on the key itself. */
  otp?: string;
}

/**
 * Sign one private read.
 *
 * `uriPath` is checked rather than trusted. A caller that passed a full URL, or a
 * path missing the `/0` version segment, would produce a signature over the wrong
 * message and get `EAPI:Invalid key` — indistinguishable from a bad secret, and the
 * single most expensive hour anyone integrating Kraken spends. Failing loudly here
 * turns that into a `badRequest` naming the path.
 *
 * The nonce is placed first in the body so the transmitted form reads the way
 * Kraken's own examples do. It is not required to be first — Kraken parses the form
 * — but the prefix in the hash is `String(nonce)` regardless, and having one
 * convention means a captured request can be verified by eye.
 */
export async function signPrivateRequest(
  uriPath: string,
  params: Record<string, FormValue>,
  options: SignPrivateOptions,
): Promise<SignedPrivateRequest> {
  if (!uriPath.startsWith(PRIVATE_PATH_PREFIX)) {
    throw badRequest(
      `A Kraken private path must begin with "${PRIVATE_PATH_PREFIX}" and be the path ` +
        `alone, not a full URL. Received "${uriPath}".`,
      { providerId: "kraken", retryable: false },
    );
  }
  const nonce = options.nonce.next();
  const form = canonicalForm({ nonce, ...params, otp: options.otp });
  const encoded = new URLSearchParams(form).toString();
  const signature = await krakenSignature(options.apiSecret, uriPath, nonce, encoded);
  return {
    form,
    headers: { "API-Key": options.apiKey, "API-Sign": signature },
  };
}
