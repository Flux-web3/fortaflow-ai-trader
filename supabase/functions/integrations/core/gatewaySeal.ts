/**
 * FFB-134 — sealing a MetaTrader credential for the FortaFlow-managed gateway.
 *
 * WHY THIS IS NOT `crypto.ts`
 * `crypto.ts` is symmetric: the same `INTEGRATIONS_ENCRYPTION_KEY` that seals a credential in
 * the Edge Function can open it there too. That is right for an exchange API key the Edge
 * Function itself must use. It is wrong for a broker investor password, which only the
 * managed terminal worker ever needs. So this module is asymmetric:
 *
 *  - the Edge tier holds only the gateway's PUBLIC key and can SEAL, never open;
 *  - the gateway manager holds the PRIVATE key (outside every application table, injected
 *    as a secret into the worker host) and is the only place a credential can be OPENED.
 *
 * A compromised Edge Function, a database dump, a log, or a support export therefore yields
 * ciphertext that nothing on the web side can decrypt.
 *
 * CONSTRUCTION: ephemeral-static ECDH (P-256) → HKDF-SHA-256 → AES-256-GCM. A fresh
 * ephemeral key per seal, so two seals of the same password share nothing.
 *
 * BINDING (additional authenticated data): connection id, user id, MT server, MT login and
 * the PURPOSE. A sealed blob opens only in the row and for the account it was sealed for, so
 * copying a victim's ciphertext into an attacker's row is a tag failure, not a decrypt. The
 * purpose is part of the binding so that a future trade-capable credential (a different
 * purpose, a different key) can never be opened by the read-only worker and vice versa.
 *
 * MUST NEVER: read `Deno.env`/`process.env`, log anything, or say why an open failed.
 * Pure WebCrypto, so the same file runs on Deno (Edge) and Bun (gateway).
 */

export const GATEWAY_SEAL_FORMAT = "g1";

/** Purposes this build can seal. Trade-capable credentials are deliberately absent. */
export const GATEWAY_SEAL_PURPOSES = ["mt5-investor-readonly"] as const;
export type GatewaySealPurpose = (typeof GATEWAY_SEAL_PURPOSES)[number];

export interface GatewayBinding {
  connectionId: string;
  userId: string;
  server: string;
  login: string;
  purpose: GatewaySealPurpose;
}

/** What is persisted: maps onto `provider_credentials (ciphertext, iv, key_version)`. */
export interface GatewaySealed {
  /** `g1.<ephemeral public key, base64>.<ciphertext+tag, base64>` */
  ciphertext: string;
  iv: string;
  /** Fingerprint of the recipient public key (12 hex), matching the column's check. */
  keyVersion: string;
}

export class GatewaySealError extends Error {
  override name = "GatewaySealError";
  constructor() {
    // Deliberately uninformative: wrong key, tampered blob, wrong binding all read the same.
    super("The sealed credential could not be opened.");
  }
}

const CURVE = { name: "ECDH", namedCurve: "P-256" } as const;
const INFO = (() => {
  const b = new TextEncoder().encode("fortaflow-gateway-seal/v1");
  const out = new Uint8Array(new ArrayBuffer(b.length));
  out.set(b);
  return out;
})();

const b64 = (bytes: ArrayBuffer | Uint8Array): string => {
  const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let s = "";
  for (const b of u8) s += String.fromCharCode(b);
  return btoa(s);
};
const unb64 = (text: string): Uint8Array<ArrayBuffer> => {
  const s = atob(text);
  const out = new Uint8Array(new ArrayBuffer(s.length));
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
};

function aad(b: GatewayBinding): Uint8Array<ArrayBuffer> {
  for (const v of [b.connectionId, b.userId, b.server, b.login]) {
    if (typeof v !== "string" || v.trim() === "") throw new GatewaySealError();
  }
  if (!(GATEWAY_SEAL_PURPOSES as readonly string[]).includes(b.purpose)) {
    throw new GatewaySealError();
  }
  const bytes = new TextEncoder().encode(
    JSON.stringify([GATEWAY_SEAL_FORMAT, b.purpose, b.connectionId, b.userId, b.server, b.login]),
  );
  const out = new Uint8Array(new ArrayBuffer(bytes.length));
  out.set(bytes);
  return out;
}

async function fingerprintRaw(raw: ArrayBuffer): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", raw));
  return Array.from(digest.slice(0, 6), (x) => x.toString(16).padStart(2, "0")).join("");
}

export interface GatewayPublicKey {
  key: CryptoKey;
  fingerprint: string;
}

export async function importGatewayPublicKey(jwk: JsonWebKey): Promise<GatewayPublicKey> {
  if (jwk.kty !== "EC" || jwk.crv !== "P-256" || jwk.d !== undefined) {
    // A private key passed where a public key belongs is a configuration error worth
    // refusing loudly: it would put the decryption capability on the web tier.
    throw new Error("The gateway seal key must be a P-256 PUBLIC JWK (no private component).");
  }
  const key = await crypto.subtle.importKey("jwk", jwk, CURVE, true, []);
  const raw = await crypto.subtle.exportKey("raw", key);
  return { key, fingerprint: await fingerprintRaw(raw) };
}

export interface GatewayPrivateKey {
  key: CryptoKey;
  fingerprint: string;
}

export async function importGatewayPrivateKey(jwk: JsonWebKey): Promise<GatewayPrivateKey> {
  if (jwk.kty !== "EC" || jwk.crv !== "P-256" || typeof jwk.d !== "string") {
    throw new Error("The gateway open key must be a P-256 private JWK.");
  }
  const key = await crypto.subtle.importKey("jwk", jwk, CURVE, false, ["deriveBits"]);
  const { d: _d, key_ops: _ops, ...pub } = jwk;
  const pubKey = await crypto.subtle.importKey("jwk", { ...pub, key_ops: [] }, CURVE, true, []);
  return { key, fingerprint: await fingerprintRaw(await crypto.subtle.exportKey("raw", pubKey)) };
}

export async function generateGatewayKeyPair(): Promise<{
  publicJwk: JsonWebKey;
  privateJwk: JsonWebKey;
}> {
  const pair = (await crypto.subtle.generateKey(CURVE, true, ["deriveBits"])) as CryptoKeyPair;
  return {
    publicJwk: await crypto.subtle.exportKey("jwk", pair.publicKey),
    privateJwk: await crypto.subtle.exportKey("jwk", pair.privateKey),
  };
}

async function aesKey(
  priv: CryptoKey,
  pub: CryptoKey,
  salt: Uint8Array<ArrayBuffer>,
): Promise<CryptoKey> {
  const shared = await crypto.subtle.deriveBits({ name: "ECDH", public: pub }, priv, 256);
  const hkdf = await crypto.subtle.importKey("raw", shared, "HKDF", false, ["deriveKey"]);
  return crypto.subtle.deriveKey(
    { name: "HKDF", hash: "SHA-256", salt, info: INFO },
    hkdf,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
}

/** Edge tier: seal fields for the gateway. Cannot open what it seals. */
export async function sealForGateway(
  recipient: GatewayPublicKey,
  fields: Readonly<Record<string, string>>,
  binding: GatewayBinding,
): Promise<GatewaySealed> {
  const additionalData = aad(binding);
  const eph = (await crypto.subtle.generateKey(CURVE, true, ["deriveBits"])) as CryptoKeyPair;
  const epkRaw = new Uint8Array(await crypto.subtle.exportKey("raw", eph.publicKey));
  const key = await aesKey(eph.privateKey, recipient.key, epkRaw);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const encoded = new TextEncoder().encode(JSON.stringify(fields));
  const plaintext = new Uint8Array(new ArrayBuffer(encoded.length));
  plaintext.set(encoded);
  encoded.fill(0);
  const ct = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData, tagLength: 128 },
    key,
    plaintext,
  );
  plaintext.fill(0);
  return {
    ciphertext: `${GATEWAY_SEAL_FORMAT}.${b64(epkRaw)}.${b64(ct)}`,
    iv: b64(iv),
    keyVersion: recipient.fingerprint,
  };
}

/** Gateway only: open a sealed credential for exactly the binding it was sealed under. */
export async function openInGateway(
  recipient: GatewayPrivateKey,
  sealed: GatewaySealed,
  binding: GatewayBinding,
): Promise<Record<string, string>> {
  try {
    if (sealed.keyVersion !== recipient.fingerprint) throw new GatewaySealError();
    const [format, epk, ct, ...rest] = sealed.ciphertext.split(".");
    if (format !== GATEWAY_SEAL_FORMAT || !epk || !ct || rest.length) throw new GatewaySealError();
    const salt = unb64(epk);
    const ephPub = await crypto.subtle.importKey("raw", salt, CURVE, false, []);
    const key = await aesKey(recipient.key, ephPub, salt);
    const plain = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: unb64(sealed.iv), additionalData: aad(binding), tagLength: 128 },
      key,
      unb64(ct),
    );
    const parsed: unknown = JSON.parse(new TextDecoder().decode(plain));
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      throw new GatewaySealError();
    }
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(parsed)) {
      if (typeof v !== "string") throw new GatewaySealError();
      out[k] = v;
    }
    return out;
  } catch {
    throw new GatewaySealError();
  }
}
