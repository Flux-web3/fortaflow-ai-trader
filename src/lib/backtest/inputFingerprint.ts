/**
 * FFB-007 — a fingerprint over the exact bars a run evaluated.
 *
 * Canonical form "cf-1": one line per bar, `openTimeMs,open,high,low,close,volume\n`, each
 * number in JavaScript's shortest round-trip decimal form (`String(n)`), oldest first,
 * UTF-8, hashed with SHA-256. The same bars always give the same hex, and ANY change to a
 * timestamp, price or volume — a provider revision, a shorter window — changes it.
 *
 * A fingerprint is a way to DETECT that data changed, not a way to get the data back. It
 * is stored next to the retention statement in the run manifest, which says whether the
 * evaluated bars themselves can be retrieved.
 */
import { sha256 } from "@noble/hashes/sha2";
import type { Candle } from "../marketData/types";
import type { InputFingerprint } from "../types/quant";

export const INPUT_FINGERPRINT_VERSION = "cf-1";

const encoder = new TextEncoder();

export function fingerprintCandles(candles: readonly Candle[]): InputFingerprint {
  const h = sha256.create();
  // Chunked so a long series is not concatenated into one giant string.
  let chunk = "";
  for (const c of candles) {
    chunk += `${c[0]},${c[1]},${c[2]},${c[3]},${c[4]},${c[5]}\n`;
    if (chunk.length > 65_536) {
      h.update(encoder.encode(chunk));
      chunk = "";
    }
  }
  if (chunk) h.update(encoder.encode(chunk));
  const hex = Array.from(h.digest(), (b) => b.toString(16).padStart(2, "0")).join("");
  const first = candles[0];
  const last = candles[candles.length - 1];
  return {
    algorithm: "sha-256",
    version: INPUT_FINGERPRINT_VERSION,
    hex,
    bars: candles.length,
    firstBar: first ? new Date(first[0]).toISOString() : "",
    lastBar: last ? new Date(last[0]).toISOString() : "",
  };
}

export type InputMatch =
  | { state: "identical" }
  | { state: "changed"; detail: string }
  | { state: "unverifiable"; detail: string };

/** Compare a re-read series with the fingerprint a run stored. */
export function compareInput(
  stored: InputFingerprint | undefined,
  now: readonly Candle[],
): InputMatch {
  if (!stored) {
    return {
      state: "unverifiable",
      detail: "This run predates input fingerprints, so the data it evaluated cannot be checked.",
    };
  }
  if (stored.version !== INPUT_FINGERPRINT_VERSION) {
    return {
      state: "unverifiable",
      detail: `Fingerprint format ${stored.version} is not one this build can recompute.`,
    };
  }
  const current = fingerprintCandles(now);
  if (current.hex === stored.hex) return { state: "identical" };
  const parts: string[] = [];
  if (current.bars !== stored.bars)
    parts.push(`${current.bars} bars now vs ${stored.bars} evaluated`);
  if (current.firstBar !== stored.firstBar)
    parts.push(`first bar ${current.firstBar || "none"} vs ${stored.firstBar}`);
  if (current.lastBar !== stored.lastBar)
    parts.push(`last bar ${current.lastBar || "none"} vs ${stored.lastBar}`);
  if (!parts.length)
    parts.push("same bar count and window, but at least one price, volume or timestamp differs");
  return { state: "changed", detail: parts.join("; ") };
}
