/**
 * Coinbase CDP request authentication: a short-lived JWT, one per request.
 *
 * WHY THIS IS NOT AN HMAC LIKE EVERY OTHER EXCHANGE HERE
 * Coinbase retired the `CB-ACCESS-KEY`/`CB-ACCESS-SIGN` HMAC scheme along with the
 * Coinbase Pro/Exchange product it belonged to. Advanced Trade v3 authenticates with
 * a **CDP API key** and a bearer JWT that the client signs itself, and the signature
 * covers the request's method, host and path — so a token is valid for exactly one
 * endpoint and expires in two minutes. There is no shared-secret header form to fall
 * back to. An adapter written against the old scheme does not fail at the signature;
 * it fails at the host, because Pro lived on `api.exchange.coinbase.com` and this
 * lives on `api.coinbase.com`, and the resulting 404 reads like a wrong path.
 *
 * WHY TWO ALGORITHMS
 * Coinbase's key-creation dialogue offers a choice of signature algorithm and
 * recommends **Ed25519**; older keys were issued as **ECDSA P-256** and are still
 * accepted. The two arrive in materially different formats — one a base64 blob, the
 * other PEM — so the format is what selects the algorithm here rather than a field the
 * trader has to get right. A trader who cannot tell you which kind of key they hold is
 * the normal case, and asking them is a support burden we can compute our way out of.
 *
 * WHAT THIS COSTS US ON DENO
 * Both algorithms are reachable with `crypto.subtle` alone and no dependency, which is
 * the finding that decided this file's shape. Two details make it true rather than
 * nearly true:
 *
 *  - **Ed25519** private keys cannot be imported as `"raw"` by Web Crypto — only
 *    `"pkcs8"` and `"jwk"`. Coinbase hands over 64 bytes (a 32-byte seed followed by
 *    the 32-byte public key), which is precisely the pair a JWK `OKP` needs, so the
 *    JWK route imports the key as issued with no DER assembly at all.
 *  - **ECDSA** keys arrive as `-----BEGIN EC PRIVATE KEY-----`, which is SEC1
 *    (RFC 5915). `importKey` accepts `pkcs8` and rejects SEC1. The conversion is a
 *    pure re-wrap — the SEC1 body becomes the `privateKey` OCTET STRING of a
 *    PKCS#8 `PrivateKeyInfo` — so `sec1ToPkcs8()` below does it with a dozen bytes of
 *    static prefix rather than a DER library.
 *
 * And one detail that would otherwise cost a conversion and does not: Web Crypto's
 * ECDSA `sign` already returns the raw `r || s` pair that JWS `ES256` specifies, not
 * the ASN.1 sequence OpenSSL emits. No re-encoding, and no place for one to be wrong.
 *
 * WHAT THIS FILE MUST NEVER DO
 * Log. The PEM and the base64 seed are the credential itself, and unlike an HMAC
 * secret they are asymmetric private keys that no amount of truncation makes safe to
 * print. There is no `console` call and no logger parameter anywhere below, and the
 * imported `CryptoKey` is created non-extractable so that nothing downstream can
 * serialise it back out of an error or a structured log.
 */

import type { ClockLike } from "../../sync/ports.ts";
import { authError } from "../../core/errors.ts";

const PROVIDER_ID = "coinbase";

const encoder = new TextEncoder();

/** Which signature algorithm a credential's key material implies. */
export type CdpAlgorithm = "EdDSA" | "ES256";

/** A parsed CDP key: the imported signing key and the `alg` it must be used with. */
export interface CdpSigningKey {
  algorithm: CdpAlgorithm;
  key: CryptoKey;
}

/* ------------------------------------------------------------------ */
/* Encoding primitives                                                 */
/* ------------------------------------------------------------------ */

/**
 * base64url without padding, which is the only encoding JWS accepts.
 *
 * Written out rather than reached for from a library because the `+/=` → `-_`
 * substitution is the single most common way a hand-rolled JWT comes out invalid, and
 * the failure is a flat `401` from the provider with nothing to say which of the three
 * segments was malformed.
 */
export function base64UrlEncode(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** Standard base64 (not url-safe) to bytes. Coinbase's Ed25519 secret arrives this way. */
function base64Decode(value: string): Uint8Array {
  // Tolerates a url-safe variant too: a key pasted out of a JSON file that some tool
  // re-encoded should not fail as "wrong length" when the bytes are in fact right.
  const normalised = value.replace(/-/g, "+").replace(/_/g, "/");
  const binary = atob(normalised);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

/**
 * The DER between the PEM armour, for any label.
 *
 * Newlines are stripped rather than split on, because a private key that has travelled
 * through a JSON field arrives with literal `\n` sequences instead of real ones — which
 * is the normal case when Coinbase's downloaded key file is pasted into a form — and a
 * parser that only understands real newlines rejects a perfectly good key.
 */
function pemBody(pem: string): Uint8Array {
  const stripped = pem
    .replace(/\\n/g, "\n")
    .replace(/-----BEGIN [^-]+-----/g, "")
    .replace(/-----END [^-]+-----/g, "")
    .replace(/\s+/g, "");
  return base64Decode(stripped);
}

/** DER length octets: short form under 128, else long form with a length-of-length. */
function derLength(length: number): number[] {
  if (length < 0x80) return [length];
  if (length < 0x100) return [0x81, length];
  return [0x82, (length >> 8) & 0xff, length & 0xff];
}

/**
 * `AlgorithmIdentifier` for `id-ecPublicKey` over `prime256v1`, as fixed bytes.
 *
 * `SEQUENCE { OID 1.2.840.10045.2.1, OID 1.2.840.10045.3.1.7 }`. Constant because the
 * only curve Coinbase issues for ES256 is P-256 — that is what "ES256" *means* in JWS,
 * so a key on any other curve is not a key we could sign an accepted token with, and
 * hand-rolling a general OID encoder to serve one value would be more code with more
 * places to be wrong.
 */
const EC_P256_ALGORITHM_ID = [
  0x30, 0x13, 0x06, 0x07, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x02, 0x01, 0x06, 0x08, 0x2a, 0x86, 0x48,
  0xce, 0x3d, 0x03, 0x01, 0x07,
];

/**
 * A SEC1 `ECPrivateKey` (RFC 5915) re-wrapped as a PKCS#8 `PrivateKeyInfo`.
 *
 * This exists for one reason: `crypto.subtle.importKey` supports `"pkcs8"` and not
 * `"sec1"`, and `-----BEGIN EC PRIVATE KEY-----` — which is what Coinbase's ECDSA keys
 * carry — is SEC1. Without this the legacy key format is simply unusable in an Edge
 * Function, and the alternative was a third-party JOSE dependency.
 *
 * The transform is structural, not cryptographic: PKCS#8 defines its `privateKey`
 * field as an OCTET STRING holding the algorithm's own private-key encoding, and for
 * EC that encoding *is* the SEC1 `ECPrivateKey`. So the whole SEC1 DER becomes the
 * payload of an OCTET STRING, preceded by `version 0` and the curve's algorithm id:
 *
 *   SEQUENCE { INTEGER 0, AlgorithmIdentifier, OCTET STRING { <sec1 der> } }
 *
 * The SEC1 body keeps its optional `parameters [0]` curve OID, which a minimal PKCS#8
 * encoder would have omitted as redundant. That makes the output a few bytes longer
 * than OpenSSL's canonical form and byte-unequal to it, and it is still valid DER that
 * `importKey` accepts — verified rather than assumed, because "valid but not canonical"
 * is exactly the case a strict parser might have refused.
 */
export function sec1ToPkcs8(sec1: Uint8Array): Uint8Array {
  const octetString = [0x04, ...derLength(sec1.length)];
  const bodyLength = 3 + EC_P256_ALGORITHM_ID.length + octetString.length + sec1.length;

  const out = new Uint8Array(1 + derLength(bodyLength).length + bodyLength);
  let at = 0;
  const put = (values: readonly number[]): void => {
    out.set(values, at);
    at += values.length;
  };

  put([0x30, ...derLength(bodyLength)]);
  put([0x02, 0x01, 0x00]); // version 0
  put(EC_P256_ALGORITHM_ID);
  put(octetString);
  out.set(sec1, at);

  return out;
}

/**
 * The static PKCS#8 prelude for an Ed25519 private key: version, OID 1.3.101.112,
 * and the OCTET STRING that wraps the 32-byte seed.
 *
 * Used only for the 32-byte form of the secret. The 64-byte form Coinbase actually
 * issues goes through JWK instead, because it already carries the public half and JWK
 * can state it directly.
 */
const ED25519_PKCS8_PREFIX = [
  0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x04, 0x22, 0x04, 0x20,
];

/* ------------------------------------------------------------------ */
/* Importing the key                                                   */
/* ------------------------------------------------------------------ */

/**
 * Import a CDP private key, choosing the algorithm from the material's own shape.
 *
 * The format *is* the discriminator, so the trader is never asked which kind of key
 * they pasted:
 *
 *  - PEM armour  → ECDSA P-256, `ES256`. `EC PRIVATE KEY` is SEC1 and is converted;
 *    `PRIVATE KEY` is already PKCS#8 and is passed through.
 *  - base64, 64 bytes → Ed25519, `EdDSA`, imported as a JWK from the seed and public
 *    key the blob is the concatenation of.
 *  - base64, 32 bytes → Ed25519 seed alone, wrapped as PKCS#8 so Web Crypto derives
 *    the public half. Not a form Coinbase documents, accepted because a caller who
 *    trimmed the blob to "just the private key" has still given us enough.
 *
 * Every failure is an `auth` error and none of them quotes the key material. A message
 * that echoed even a prefix of a private key would put it in whatever captured the
 * error, which is the one place a credential must never reach.
 *
 * `false` for `extractable` on every path: the key cannot be read back out, so no
 * downstream `JSON.stringify` of a context or an error can leak it.
 */
export async function importCdpKey(secret: string): Promise<CdpSigningKey> {
  const trimmed = secret.trim();

  if (trimmed.includes("BEGIN")) return await importEcKey(trimmed);
  return await importEd25519Key(trimmed);
}

async function importEcKey(pem: string): Promise<CdpSigningKey> {
  let pkcs8: Uint8Array;
  try {
    const der = pemBody(pem);
    // `EC PRIVATE KEY` is the SEC1 label; anything else armoured is assumed to be the
    // PKCS#8 `PRIVATE KEY` that `importKey` takes as-is.
    pkcs8 = /BEGIN\s+EC\s+PRIVATE\s+KEY/.test(pem) ? sec1ToPkcs8(der) : der;
  } catch (cause) {
    throw authError(
      "This Coinbase private key could not be read. Paste the whole key from the file " +
        "Coinbase gave you, including the BEGIN and END lines.",
      { providerId: PROVIDER_ID, retryable: false, cause },
    );
  }

  try {
    const key = await crypto.subtle.importKey(
      "pkcs8",
      pkcs8 as unknown as ArrayBuffer,
      { name: "ECDSA", namedCurve: "P-256" },
      false,
      ["sign"],
    );
    return { algorithm: "ES256", key };
  } catch (cause) {
    throw authError(
      "This Coinbase private key was not accepted as an EC P-256 key. Create a new API " +
        "key in Coinbase's developer dashboard and choose Ed25519 as the signature " +
        "algorithm.",
      { providerId: PROVIDER_ID, retryable: false, cause },
    );
  }
}

/**
 * The 64-byte Ed25519 secret, imported through JWK.
 *
 * The blob is `seed || publicKey`, each 32 bytes — the layout every one of Coinbase's
 * own examples slices apart the same way. JWK is the route rather than PKCS#8 because
 * the public half is right there in the material, so `{ d, x }` states the key exactly
 * as issued and needs no DER at all.
 */
async function importEd25519Key(secret: string): Promise<CdpSigningKey> {
  let bytes: Uint8Array;
  try {
    bytes = base64Decode(secret);
  } catch (cause) {
    throw authError(
      "This Coinbase API secret is not valid base64. Copy the private key exactly as " +
        "Coinbase showed it, with no spaces or line breaks added.",
      { providerId: PROVIDER_ID, retryable: false, cause },
    );
  }

  try {
    if (bytes.length === 64) {
      const jwk: JsonWebKey = {
        kty: "OKP",
        crv: "Ed25519",
        d: base64UrlEncode(bytes.subarray(0, 32)),
        x: base64UrlEncode(bytes.subarray(32)),
      } as JsonWebKey;
      const key = await crypto.subtle.importKey("jwk", jwk, { name: "Ed25519" }, false, ["sign"]);
      return { algorithm: "EdDSA", key };
    }

    if (bytes.length === 32) {
      const pkcs8 = new Uint8Array(ED25519_PKCS8_PREFIX.length + 32);
      pkcs8.set(ED25519_PKCS8_PREFIX, 0);
      pkcs8.set(bytes, ED25519_PKCS8_PREFIX.length);
      const key = await crypto.subtle.importKey(
        "pkcs8",
        pkcs8 as unknown as ArrayBuffer,
        { name: "Ed25519" },
        false,
        ["sign"],
      );
      return { algorithm: "EdDSA", key };
    }
  } catch (cause) {
    throw authError(
      "This Coinbase private key was not accepted. Create a fresh API key in Coinbase's " +
        "developer dashboard and paste the private key it shows you.",
      { providerId: PROVIDER_ID, retryable: false, cause },
    );
  }

  // A length that is neither 32 nor 64 is almost always the API key *id* pasted into the
  // private key box, so the message names both fields rather than talking about bytes.
  throw authError(
    "That does not look like a Coinbase private key. The private key is the long value " +
      "from the key file — the shorter one is the key ID and belongs in the other field.",
    { providerId: PROVIDER_ID, retryable: false },
  );
}

/* ------------------------------------------------------------------ */
/* Building the token                                                  */
/* ------------------------------------------------------------------ */

/**
 * The token's lifetime, in seconds.
 *
 * Two minutes is what Coinbase's own examples set and it is a ceiling worth staying
 * under rather than a target: the token is minted per request and used immediately, so
 * every second of validity beyond the round trip is only replay surface. It is not
 * shortened below the documented value because `nbf` and `exp` are checked against
 * *Coinbase's* clock, and an edge host running a second fast against a thirty-second
 * window would reject on arrival for a reason no log line here could explain.
 */
export const TOKEN_LIFETIME_SECONDS = 120;

/** The `iss` every CDP token carries. Not our project id — the literal string. */
const ISSUER = "cdp";

/** The `aud` Coinbase's own reference clients set. An array, not a string. */
const AUDIENCE = ["cdp_service"];

export interface JwtOptions {
  /** The CDP API key id — a UUID, or the long `organizations/…/apiKeys/…` name. */
  keyId: string;
  signing: CdpSigningKey;
  clock: ClockLike;
  /** `GET`. Upper-cased into the `uri` claim, because Coinbase matches it exactly. */
  method: string;
  /** Bare host, no scheme: `api.coinbase.com`. */
  host: string;
  /** Path only, no query string. See `requestUri()`. */
  path: string;
}

/**
 * The `uri` claim: method, a space, host and path — and never the query string.
 *
 * Coinbase's examples build it as `${method} ${host}${path}` and every one of them
 * passes a bare path. Including the query is the mistake that makes a token work for
 * `/accounts` and fail for `/accounts?limit=250`, which reads as an intermittent auth
 * failure that correlates with pagination rather than with signing. Stripping it here,
 * once, is why no caller can make that mistake: `client.ts` hands over its path and
 * `query` separately and the transport appends the latter after this has run.
 */
export function requestUri(method: string, host: string, path: string): string {
  const bare = path.split("?")[0] ?? path;
  return `${method.toUpperCase()} ${host}${bare}`;
}

/** 16 random bytes as hex, the `nonce` header Coinbase's clients all set. */
function nonce(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  let out = "";
  for (const byte of bytes) out += byte.toString(16).padStart(2, "0");
  return out;
}

/**
 * One bearer token for one request.
 *
 * The claim set is Coinbase's, not a reasonable-looking approximation of it: `sub` is
 * the key id, `iss` is the literal `"cdp"`, `aud` is `["cdp_service"]`, `nbf` and `exp`
 * bound a two-minute window and `uri` pins the token to this method, host and path. The
 * header carries `kid` and a `nonce`; the `nonce` is what makes two tokens minted in the
 * same second distinct, and omitting it has been observed to produce replay rejections
 * under concurrency.
 *
 * Time comes from the injected clock. That is not a testing nicety here — `nbf`/`exp`
 * *are* the security property, and a token whose window cannot be moved in a test is a
 * token whose expiry handling is never exercised until it fails in production at two in
 * the morning against a provider that only says `401`.
 */
export async function signCdpJwt(options: JwtOptions): Promise<string> {
  const issuedAt = Math.floor(options.clock.now() / 1000);

  const header = {
    typ: "JWT",
    alg: options.signing.algorithm,
    kid: options.keyId,
    nonce: nonce(),
  };

  const claims = {
    sub: options.keyId,
    iss: ISSUER,
    aud: AUDIENCE,
    nbf: issuedAt,
    exp: issuedAt + TOKEN_LIFETIME_SECONDS,
    uri: requestUri(options.method, options.host, options.path),
  };

  const signingInput = `${base64UrlEncode(encoder.encode(JSON.stringify(header)))}.${base64UrlEncode(
    encoder.encode(JSON.stringify(claims)),
  )}`;

  // ECDSA returns `r || s` raw, which is precisely the JWS ES256 signature encoding —
  // no ASN.1 unwrapping, unlike the DER sequence a command-line OpenSSL would produce.
  const parameters: EcdsaParams | AlgorithmIdentifier =
    options.signing.algorithm === "ES256"
      ? { name: "ECDSA", hash: "SHA-256" }
      : { name: "Ed25519" };

  const signature = await crypto.subtle.sign(
    parameters,
    options.signing.key,
    encoder.encode(signingInput),
  );

  return `${signingInput}.${base64UrlEncode(new Uint8Array(signature))}`;
}
