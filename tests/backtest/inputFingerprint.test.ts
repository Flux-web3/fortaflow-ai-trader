/**
 * FFB-007 — the input fingerprint (cf-1) and the reopen comparison (AC-006.4 / AC-006.7).
 * The reference digest was computed independently (Python hashlib over the canonical text).
 */
import { describe, expect, test } from "bun:test";
import { sha256 } from "@noble/hashes/sha2";

import { compareInput, fingerprintCandles } from "../../src/lib/backtest/inputFingerprint.ts";
import type { Candle } from "../../src/lib/marketData/types.ts";

const bars: Candle[] = [
  [1704067200000, 1.1, 1.1005, 1.0995, 1.1002, 12.5],
  [1704070800000, 1.1002, 1.101, 1.1, 1.1008, 0],
];

describe("fingerprintCandles (cf-1)", () => {
  test("matches an independently computed SHA-256 of the canonical text", () => {
    const f = fingerprintCandles(bars);
    expect(f.hex).toBe("544be5f5ef6d79a70a16d56e985b89ea14982706959bc2b3d4db2ab4f13595c9");
    expect(f).toMatchObject({
      algorithm: "sha-256",
      version: "cf-1",
      bars: 2,
      firstBar: "2024-01-01T00:00:00.000Z",
      lastBar: "2024-01-01T01:00:00.000Z",
    });
  });

  test("is chunk-size independent on a long series", () => {
    const long: Candle[] = Array.from({ length: 5000 }, (_, i) => [
      i * 60_000,
      1 + i / 1e5,
      1.1,
      0.9,
      1,
      i,
    ]);
    // One-shot SHA-256 over the whole canonical text (> 65,536 chars, so the function under
    // test hashes it in several chunks) must equal the chunked digest.
    const text = long.map((c) => c.join(",") + "\n").join("");
    expect(text.length).toBeGreaterThan(65_536 * 2);
    const oneShot = Array.from(sha256(new TextEncoder().encode(text)), (b) =>
      b.toString(16).padStart(2, "0"),
    ).join("");
    expect(fingerprintCandles(long).hex).toBe(oneShot);
  });
});

describe("compareInput", () => {
  const stored = fingerprintCandles(bars);
  test("identical bars", () => {
    expect(compareInput(stored, bars)).toEqual({ state: "identical" });
  });
  test("a provider revision of one price is detected even with the same window", () => {
    const revised: Candle[] = [bars[0]!, [bars[1]![0], 1.1002, 1.101, 1.1, 1.1009, 0]];
    const r = compareInput(stored, revised);
    expect(r.state).toBe("changed");
    expect(r.state === "changed" && r.detail).toContain("at least one price");
  });
  test("a shorter window names the bar counts", () => {
    const r = compareInput(stored, bars.slice(0, 1));
    expect(r.state === "changed" && r.detail).toContain("1 bars now vs 2 evaluated");
  });
  test("no stored fingerprint, or an unknown format, is unverifiable", () => {
    expect(compareInput(undefined, bars).state).toBe("unverifiable");
    expect(compareInput({ ...stored, version: "cf-9" }, bars).state).toBe("unverifiable");
  });
});
