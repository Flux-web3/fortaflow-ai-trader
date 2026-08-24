/**
 * Envelope encryption for provider credentials. AES-256-GCM over Web Crypto.
 *
 * WHAT THIS PROTECTS AGAINST
 * A row in `provider_credentials` is an API key that can read a trader's entire
 * position book and, on some venues, place an order. The threat model is not "an
 * attacker with our service-role key" — that attacker has already won. It is the
 * narrower and far likelier one: a database backup, a logic bug in a query, a
 * Postgres log that captured a statement, a support engineer with read access to a
 * table. In all of those the ciphertext is what leaks, and without the key held in
 * the function's secret store it is not a credential.
 *
 * WHY THE CONNECTION ID IS AUTHENTICATED DATA
 * Encryption alone stops an attacker *reading* a credential. It does nothing to stop
 * one *moving* it. With write access to the table but not to the key, an attacker
 * could copy their own connection's sealed blob into a victim's row, or a victim's
 * blob into their own — the second is the dangerous direction, because sync would
 * then run the victim's API key under the attacker's user_id and write the victim's
 * trades where the attacker can read them. Binding the connection id in as AAD makes
 * that a tag failure rather than a successful decrypt: the blob only opens in the row
 * it was sealed for. This is the single most important line in the file.
 *
 * WHY A KEY VERSION IS ON EVERY ROW
 * Because the alternative is that the key can never change. Rotation is a two-deploy
 * operation: set `INTEGRATIONS_ENCRYPTION_KEY_PREVIOUS` to the outgoing key and
 * `INTEGRATIONS_ENCRYPTION_KEY` to the new one, and every row already written still
 * opens (under `previous`) while every new seal uses `current`. Rows re-seal
 * naturally as connections are re-verified; the previous key comes out of the
 * environment once none are left. Without the version, `open()` would have to guess,
 * and a wrong guess is indistinguishable from tampering.
 *
 * The version is a fingerprint *derived from the key material*, not a number an
 * operator maintains by hand — an operator who bumps the number without changing the
 * key, or changes the key without bumping the number, has silently created rows that
 * can never be opened. Deriving it makes both mistakes impossible.
 *
 * WHAT THIS MODULE MUST NEVER DO
 *  - Read `Deno.env`. The key arrives as an argument, base64-decoded by `config.ts`.
 *    A module that fetches its own key cannot be tested without a real key in the
 *    environment, and the test that skips itself when the key is absent is the test
 *    that was never running in CI.
 *  - Log. Not the plaintext, not the key, not the ciphertext, not a length. There is
 *    no `console` call anywhere below and `tests/architecture` asserts that.
 *  - Say *why* `open()` failed. See `CredentialSealError`.
 */

/** The AEAD. 256-bit key, 96-bit IV, 128-bit tag — the only combination used here. */
const ALGORITHM = "AES-GCM" as const;

/** 96 bits. The size GCM is specified for; anything else is re-derived internally. */
const IV_BYTES = 12;

/** 128-bit tag, stated explicitly rather than left to the default. */
const TAG_BITS = 128;

/** AES-256. A key of any other length is a configuration error, not a shorter key. */
const KEY_BYTES = 32;

/**
 * Domain separation for the fingerprint. Hashing the key with a fixed label means the
 * published `key_version` is not a bare `SHA-256(key)` that could be checked against
 * a guessed key any faster than the key could be checked against a ciphertext.
 */
const KEY_ID_LABEL = "fortaflow.integrations.credential-key-id.v1";

/** 48 bits of fingerprint. Enough that two live keys colliding is not a real event. */
const KEY_ID_HEX_CHARS = 12;

/** Domain separation for the AAD, so a bare uuid cannot be replayed from elsewhere. */
const AAD_PREFIX = "fortaflow.integrations.credential.v1:connection:";

/* ------------------------------------------------------------------ */
/* Types                                                               */
/* ------------------------------------------------------------------ */

/**
 * What goes in the row. Three columns, all safe to store and none safe to log.
 *
 * `iv` is stored beside the ciphertext rather than derived, because GCM's security
 * collapses if an IV is ever reused under the same key: two messages sharing an IV
 * leak their xor and, worse, leak the authentication subkey, which turns tag forgery
 * from impossible into arithmetic. Random per seal is the one rule with no exception.
 */
export interface SealedCredential {
  /** Base64 of ciphertext‖tag, exactly as `crypto.subtle.encrypt` returns it. */
  readonly ciphertext: string;
  /** Base64 of the 12 random bytes used for this seal, and only this seal. */
  readonly iv: string;
  /** Which key sealed it. Selects the key in `open()`; see the header. */
  readonly key_version: string;
}

/**
 * An imported key plus its fingerprint.
 *
 * `CryptoKey` is deliberately non-extractable, which is not a formality: it means the
 * key cannot be read back out of this object, so no amount of downstream carelessness
 * — a `JSON.stringify` of a context object, a structured log of a request scope, an
 * error serialiser walking its own captured variables — can put the key in a log.
 *
 * For that to be the whole story the raw bytes must not survive alongside it, so
 * `importCredentialKey` zeroes both its own copy and the caller's array before it
 * returns. That is the only reason the sentence above is true rather than aspirational:
 * a non-extractable key plus a live `Uint8Array` of the same bytes is just a plaintext
 * key with extra steps.
 */
export interface CredentialKey {
  readonly version: string;
  readonly key: CryptoKey;
}

/**
 * The keys in play right now: one to seal with, optionally one to still open with.
 *
 * `previous` is present only during a rotation. `open()` accepts either; `seal()` only
 * ever uses `current`, so nothing new is ever written under an outgoing key.
 */
export interface Keyring {
  readonly current: CredentialKey;
  readonly previous?: CredentialKey | undefined;
}

/* ------------------------------------------------------------------ */
/* Errors                                                              */
/* ------------------------------------------------------------------ */

/**
 * The only failure `open()` reports, with one message for every cause.
 *
 * WHY THE MESSAGE IS DELIBERATELY USELESS
 * An attacker who can submit blobs and read errors is running a decryption oracle,
 * and every bit it returns is progress. "Wrong connection" versus "bad tag" versus
 * "unknown key version" would tell them whether a moved blob was rejected for being
 * moved or for being corrupt — that is, it would confirm which connection a stolen
 * blob belongs to, which is exactly the fact the AAD exists to protect. GCM already
 * folds AAD into the tag, so the primitive itself cannot distinguish the two; this
 * class makes sure the code above it does not reintroduce the distinction.
 *
 * `cause` is dropped rather than forwarded for the same reason plus a second one: a
 * caller that logs `error.cause` should not be able to accidentally log a `DOMException`
 * carrying an argument. Operators diagnose this from the `key_version` on the row and
 * the versions in the environment, both of which are already non-secret.
 *
 * Not an `IntegrationError`: nothing here is the provider's fault, and it must never be
 * mapped to a retryable kind. Re-running a job cannot fix a credential that will not
 * open — the job needs to stop and the trader needs to reconnect.
 */
export class CredentialSealError extends Error {
  constructor() {
    super("The stored credential could not be opened. Reconnect the provider.");
    this.name = "CredentialSealError";
  }
}

/**
 * A misconfigured deployment, raised at key import rather than at first use.
 *
 * Separate from `CredentialSealError` on purpose: this one is safe to be specific
 * about, because a wrong key *length* is a fact about our own environment variable and
 * not about anybody's ciphertext, and an operator who set a 16-byte key needs to be
 * told that rather than watching every connection fail to open.
 *
 * The variable name is an argument rather than a constant because there are two of
 * them. A bad `INTEGRATIONS_ENCRYPTION_KEY_PREVIOUS` reported as a bad
 * `INTEGRATIONS_ENCRYPTION_KEY` sends an operator to fix the one variable that is
 * working, and it sends them there mid-rotation, which is the worst possible moment to
 * be misdirected — they have just edited both and have every reason to believe it.
 */
export class EncryptionKeyError extends Error {
  /** Which env var is at fault: the caller knows, the constructor cannot guess. */
  readonly variable: string;

  constructor(variable: string, detail: string) {
    super(`${variable} is not usable: ${detail}`);
    this.name = "EncryptionKeyError";
    this.variable = variable;
  }
}

/**
 * A caller passed something this module cannot work with. Not a configuration fault and
 * not a ciphertext fault — a bug in the code above.
 *
 * It exists so that an empty `connectionId` is not reported as a broken environment
 * variable. That misclassification would send an operator to rotate a key in response
 * to a missing function argument, and the key was never the problem.
 */
export class CredentialUsageError extends Error {
  constructor(detail: string) {
    super(`Credential sealing was called incorrectly: ${detail}`);
    this.name = "CredentialUsageError";
  }
}

/* ------------------------------------------------------------------ */
/* Encoding                                                            */
/* ------------------------------------------------------------------ */

const encoder = new TextEncoder();

/**
 * A byte array Web Crypto will accept.
 *
 * The generic parameter is not decoration. Since TypeScript 5.7 a bare `Uint8Array` is
 * `Uint8Array<ArrayBufferLike>`, which admits a `SharedArrayBuffer` view, and
 * `BufferSource` does not — so `crypto.subtle` rejects it at compile time. Naming the
 * narrow type once keeps that from being rediscovered at every call site as a cast.
 */
type Bytes = Uint8Array<ArrayBuffer>;

/**
 * Copy into a buffer this module owns.
 *
 * Two jobs. It satisfies `Bytes` for a caller who has a plain `Uint8Array`, and it means
 * the array handed to `crypto.subtle` is not one the caller can still mutate underneath
 * us — which for a key is the difference between "the key we validated" and "whatever
 * the buffer holds by the time importKey reads it".
 */
const own = (bytes: Uint8Array): Bytes => {
  const copy = new Uint8Array(bytes.length);
  copy.set(bytes);
  return copy;
};

/** The label as UTF-8, encoded once. See `fingerprint()` for why that matters. */
const KEY_ID_LABEL_BYTES = encoder.encode(KEY_ID_LABEL);

/**
 * Bytes to base64.
 *
 * `btoa` over a `String.fromCharCode` spread would be shorter and is what most
 * examples do; it throws a range error on inputs of a few hundred kilobytes because
 * the spread becomes that many function arguments. A credential is small, but `raw`
 * payloads elsewhere are not, and a helper that works on small inputs only is a
 * latent failure waiting for the first provider that returns a long token.
 */
const toBase64 = (bytes: Uint8Array): string => {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i] as number);
  }
  return btoa(binary);
};

/**
 * Base64 to bytes. Throws on malformed input — every caller is inside a `try` that
 * converts it to the one indistinguishable error.
 */
const fromBase64 = (value: string): Bytes => {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
};

const toHex = (bytes: Uint8Array): string => {
  let hex = "";
  for (let i = 0; i < bytes.length; i += 1) {
    hex += (bytes[i] as number).toString(16).padStart(2, "0");
  }
  return hex;
};

/* ------------------------------------------------------------------ */
/* Keys                                                                */
/* ------------------------------------------------------------------ */

/** `SHA-256(label ‖ key)`, truncated. See `KEY_ID_LABEL` for why the label is there. */
const fingerprint = async (raw: Bytes): Promise<string> => {
  // Both the allocation and the offset come off the *encoded* label. Using
  // `KEY_ID_LABEL.length` would be UTF-16 code units against UTF-8 bytes — equal only
  // while the label stays ASCII, and a `RangeError` the day somebody edits it.
  const labelled = new Uint8Array(KEY_ID_LABEL_BYTES.length + raw.length);
  labelled.set(KEY_ID_LABEL_BYTES, 0);
  labelled.set(raw, KEY_ID_LABEL_BYTES.length);
  const digest = await crypto.subtle.digest("SHA-256", labelled);
  labelled.fill(0);
  return toHex(new Uint8Array(digest)).slice(0, KEY_ID_HEX_CHARS);
};

/** True when every byte is zero. See `importCredentialKey` for why that is checked. */
const isAllZero = (bytes: Uint8Array): boolean => bytes.every((byte) => byte === 0);

/**
 * Turn 32 raw bytes into a usable key. `config.ts` base64-decodes the secret and calls
 * this; nothing else should.
 *
 * CONSUMES `raw`: THE ARGUMENT IS ZEROED BEFORE THIS RETURNS.
 * That is a surprising thing to do to a caller's array, so it is stated in capitals. The
 * reason is the claim on `CredentialKey`: the imported `CryptoKey` is non-extractable, so
 * the key cannot be recovered from it, but that guarantee is worth nothing if a plain
 * byte array holding the same key is still reachable from a request scope that some
 * error serialiser or structured log later walks. Zeroing here is what makes the
 * non-extractable key the only copy, rather than merely the tidiest one.
 *
 * Pass a copy if the bytes are needed twice. An all-zero key is rejected below, so the
 * failure mode of reusing a consumed buffer is a loud error rather than a second key
 * that imports cleanly and decrypts nothing.
 *
 * `extractable: false` is the load-bearing argument. Both usages are listed because a
 * key imported for `encrypt` alone cannot decrypt, and a rotation would then fail on the
 * previous key at the exact moment it was needed.
 */
export const importCredentialKey = async (
  raw: Uint8Array,
  variable = "INTEGRATIONS_ENCRYPTION_KEY",
): Promise<CredentialKey> => {
  if (raw.length !== KEY_BYTES) {
    // The length is stated because it is a fact about our own configuration. The key
    // itself, and any part of it, is not — hence a count and nothing else.
    throw new EncryptionKeyError(
      variable,
      `expected ${KEY_BYTES} bytes of base64-decoded key material, got ${raw.length}`,
    );
  }
  if (isAllZero(raw)) {
    // Never a real key: a CSPRNG produces this with probability 2^-256. In practice it
    // means either an unset secret that decoded to zeros or a buffer this function has
    // already consumed. Both must fail here, because an all-zero key is the right
    // *length* and would otherwise import fine and then open nothing.
    throw new EncryptionKeyError(variable, "the key material is all zero bytes");
  }

  const owned = own(raw);
  try {
    const version = await fingerprint(owned);
    const key = await crypto.subtle.importKey("raw", owned, ALGORITHM, false, [
      "encrypt",
      "decrypt",
    ]);
    return { version, key };
  } finally {
    // `finally`, so a throw between here and the return does not leave either copy
    // behind. `importKey` has already taken its own internal copy by this point.
    owned.fill(0);
    raw.fill(0);
  }
};

/**
 * Build the keyring from the current key and, during a rotation, the outgoing one.
 *
 * Both arguments are consumed — see `importCredentialKey`.
 *
 * A `previous` that fingerprints identically to `current` is dropped rather than
 * carried, because it is not a rotation — it is the same key set twice, and keeping it
 * would make `open()` retry a key that has already failed for no reason.
 */
export const createKeyring = async (
  currentRaw: Uint8Array,
  previousRaw?: Uint8Array | undefined,
): Promise<Keyring> => {
  const current = await importCredentialKey(currentRaw, "INTEGRATIONS_ENCRYPTION_KEY");
  if (previousRaw === undefined || previousRaw.length === 0) return { current };
  // The variable name is threaded through so a bad outgoing key names the outgoing
  // variable. Getting this wrong is a rotation-time misdirection; see EncryptionKeyError.
  const previous = await importCredentialKey(previousRaw, "INTEGRATIONS_ENCRYPTION_KEY_PREVIOUS");
  return previous.version === current.version ? { current } : { current, previous };
};

/* ------------------------------------------------------------------ */
/* Seal and open                                                       */
/* ------------------------------------------------------------------ */

/**
 * The authenticated-but-not-encrypted half of the message: which connection this blob
 * belongs to, and which key sealed it.
 *
 * The key version is in here as well as in the column so that editing the column is
 * also a tag failure. Without it, an attacker with write access could flip the version
 * on a row to point at the previous key — pointless on its own, but it is free to
 * remove the option.
 */
const aad = (connectionId: string, keyVersion: string): Bytes =>
  encoder.encode(`${AAD_PREFIX}${connectionId}:key:${keyVersion}`);

/**
 * Encrypt one credential string for one connection.
 *
 * `connectionId` must be the id of the row this will be written to. Sealing under one
 * id and storing under another produces a row that can never be opened, which is a
 * loud failure at the next sync — the safe direction, and the reason `connect` should
 * generate the id before sealing rather than after inserting.
 */
export const seal = async (
  plaintext: string,
  connectionId: string,
  keyring: Keyring,
): Promise<SealedCredential> => {
  if (connectionId.length === 0) {
    // An empty id would authenticate a constant, which is the same as authenticating
    // nothing: every blob would then open in every row. Refuse rather than seal.
    // A usage error, not a key error — the environment is fine, the call is not.
    throw new CredentialUsageError("a credential cannot be sealed without a connection id");
  }

  const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
  const { version, key } = keyring.current;

  const ciphertext = await crypto.subtle.encrypt(
    { name: ALGORITHM, iv, additionalData: aad(connectionId, version), tagLength: TAG_BITS },
    key,
    encoder.encode(plaintext),
  );

  return {
    ciphertext: toBase64(new Uint8Array(ciphertext)),
    iv: toBase64(iv),
    key_version: version,
  };
};

/** Every key that could legitimately have sealed a row carrying `version`. */
const candidates = (keyring: Keyring, version: string): readonly CredentialKey[] => {
  const all =
    keyring.previous === undefined ? [keyring.current] : [keyring.current, keyring.previous];
  const matching = all.filter((candidate) => candidate.version === version);
  // A version matching neither key still gets a real attempt against both, rather than
  // an early return. The early return is a timing side channel that answers "is this
  // the key version you are using?" without needing a valid ciphertext.
  return matching.length > 0 ? matching : all;
};

/**
 * Decrypt one credential for one connection. Throws `CredentialSealError` on anything.
 *
 * "Anything" is meant literally: a wrong connection id, a tampered tag, a truncated
 * ciphertext, base64 that is not base64, an unknown key version, plaintext that is not
 * valid UTF-8. All of them are the same error with the same message, because telling
 * them apart is the oracle described on `CredentialSealError`.
 */
export const open = async (
  sealed: SealedCredential,
  connectionId: string,
  keyring: Keyring,
): Promise<string> => {
  const additionalData = aad(connectionId, sealed.key_version);
  let plaintext: string | undefined;

  for (const candidate of candidates(keyring, sealed.key_version)) {
    try {
      const iv = fromBase64(sealed.iv);
      // A wrong IV length falls through to the shared failure below rather than
      // throwing its own error, so it is reported exactly as a wrong tag is.
      if (iv.length !== IV_BYTES) continue;
      const opened = await crypto.subtle.decrypt(
        { name: ALGORITHM, iv, additionalData, tagLength: TAG_BITS },
        candidate.key,
        fromBase64(sealed.ciphertext),
      );
      // `fatal` makes invalid UTF-8 throw rather than silently yielding U+FFFD, which
      // would hand the caller a corrupted API key that looks like a valid string.
      plaintext = new TextDecoder("utf-8", { fatal: true }).decode(opened);
      break;
    } catch {
      // Swallowed on purpose. No rethrow, no log, no note of which candidate failed —
      // the loop simply moves on and the single error below is the only output.
    }
  }

  if (plaintext === undefined) throw new CredentialSealError();
  return plaintext;
};

/* ------------------------------------------------------------------ */
/* The shape `connect` actually holds                                  */
/* ------------------------------------------------------------------ */

/** A credential as the connect form produces it: the `AuthField` names to their values. */
export type CredentialFields = Readonly<Record<string, string>>;

/**
 * Seal the whole credential object as one blob.
 *
 * One blob rather than a column per field, because a provider's fields are not fixed —
 * Binance needs two, an OAuth broker needs a refresh token and an expiry, and a schema
 * with a column per field either grows forever or ends up with `secret_3`. It also means
 * the fields are authenticated *together*: an attacker cannot swap one connection's API
 * secret in beside another's key.
 */
export const sealCredential = (
  fields: CredentialFields,
  connectionId: string,
  keyring: Keyring,
): Promise<SealedCredential> => seal(JSON.stringify(fields), connectionId, keyring);

/**
 * Open a credential object. A blob that decrypts but is not a JSON object is treated as
 * a failure to open — it cannot be anything but corruption, and returning a half-parsed
 * credential would push the error into whichever provider adapter used it.
 */
export const openCredential = async (
  sealed: SealedCredential,
  connectionId: string,
  keyring: Keyring,
): Promise<CredentialFields> => {
  const plaintext = await open(sealed, connectionId, keyring);
  let parsed: unknown;
  try {
    parsed = JSON.parse(plaintext);
  } catch {
    throw new CredentialSealError();
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new CredentialSealError();
  }
  for (const value of Object.values(parsed)) {
    if (typeof value !== "string") throw new CredentialSealError();
  }
  return parsed as CredentialFields;
};

/**
 * True when a row is not sealed under the current key, so `verify` can re-seal it.
 *
 * This is how a rotation finishes without a migration that would need the keys in a SQL
 * session: rows re-seal as they are touched, and `INTEGRATIONS_ENCRYPTION_KEY_PREVIOUS`
 * comes out of the environment once no row still carries the outgoing version.
 *
 * "No row still carries it" is a `select count(*) ... where key_version = $outgoing`
 * against `provider_credentials` — a plain query an operator can run, deliberately not a
 * named helper in this repo, because a runbook that points at a function is only correct
 * while that function exists. The steps are in `docs/integrations/security.md`.
 */
export const needsResealing = (sealed: SealedCredential, keyring: Keyring): boolean =>
  sealed.key_version !== keyring.current.version;

/** The versions in play, for a health endpoint. A fingerprint is not a secret. */
export const keyringVersions = (keyring: Keyring): { current: string; previous?: string } =>
  keyring.previous === undefined
    ? { current: keyring.current.version }
    : { current: keyring.current.version, previous: keyring.previous.version };
