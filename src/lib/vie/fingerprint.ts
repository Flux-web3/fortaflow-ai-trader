/**
 * File fingerprints for local datasets.
 *
 * WebCrypto's `subtle.digest` is one-shot: it needs the whole file in memory. Streaming
 * imports therefore hash incrementally with `@noble/hashes` (audited, MIT, pinned 1.8.0),
 * updating the hash with each byte chunk as it is read — the file is never buffered whole
 * for hashing.
 *
 * Compatibility: both methods compute standard SHA-256 over the exact file bytes, so the
 * hex digest is identical (tested against WebCrypto and NIST vectors). Older records
 * (`fileSha256` only, no fingerprint metadata) are WebCrypto whole-file SHA-256 and compare
 * equal to new streaming digests, so duplicate detection works across both.
 */
import { sha256 } from "@noble/hashes/sha2";

export const FINGERPRINT_ALGORITHM = "sha-256" as const;
/** Bump if the bytes covered or the encoding of the fingerprint ever change. */
export const FINGERPRINT_VERSION = 1 as const;

export type FingerprintMethod = "webcrypto-whole-file" | "noble-incremental";

export interface FileFingerprint {
  algorithm: typeof FINGERPRINT_ALGORITHM;
  version: typeof FINGERPRINT_VERSION;
  method: FingerprintMethod;
  /** Lower-case hex SHA-256 of the exact file bytes. */
  hex: string;
  /** Bytes hashed; null when unknown (records migrated from the v1 store). */
  bytes: number | null;
}

const toHex = (digest: Uint8Array) =>
  Array.from(digest, (b) => b.toString(16).padStart(2, "0")).join("");

export class IncrementalSha256 {
  private readonly h = sha256.create();
  private n = 0;
  private done = false;
  update(chunk: Uint8Array): void {
    if (this.done) throw new Error("IncrementalSha256.update after digest");
    this.h.update(chunk);
    this.n += chunk.byteLength;
  }
  get bytes(): number {
    return this.n;
  }
  digest(): FileFingerprint {
    this.done = true;
    return {
      algorithm: FINGERPRINT_ALGORITHM,
      version: FINGERPRINT_VERSION,
      method: "noble-incremental",
      hex: toHex(this.h.digest()),
      bytes: this.n,
    };
  }
}

/** One-shot SHA-256 (WebCrypto when available, else noble) — same digest either way. */
export async function sha256HexOf(bytes: ArrayBuffer | Uint8Array): Promise<string> {
  const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const subtle = globalThis.crypto?.subtle;
  if (subtle) {
    const copy = view.slice();
    return toHex(new Uint8Array(await subtle.digest("SHA-256", copy)));
  }
  return toHex(sha256(view));
}

/** Legacy records carry only `fileSha256`; normalise either shape for comparison. */
export function fingerprintHex(record: {
  fileSha256?: string | null;
  fingerprint?: Pick<FileFingerprint, "hex"> | null;
}): string | null {
  const hex = record.fingerprint?.hex ?? record.fileSha256 ?? null;
  return hex ? hex.toLowerCase() : null;
}
