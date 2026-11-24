/**
 * Streaming importer foundations: chunk-boundary-safe CSV tokenizer, incremental SHA-256,
 * incremental series checks, and the chunk codec. All pure; no IndexedDB here.
 */
import { describe, expect, test } from "bun:test";
import { syntheticCandles } from "../../src/lib/vie/adapters/synthetic";
import {
  canonicalEvent,
  decodeChunk,
  encodeChunk,
  STAGED_ENTITLEMENT,
} from "../../src/lib/vie/chunkCodec";
import { CsvStreamParser, parseCsvRecords, Utf8StreamDecoder } from "../../src/lib/vie/csvStream";
import type { CandleEvent } from "../../src/lib/vie/events";
import { fingerprintHex, IncrementalSha256, sha256HexOf } from "../../src/lib/vie/fingerprint";
import { importUserSuppliedFile, parseCsv } from "../../src/lib/vie/localImport";
import { assessCandleSeries } from "../../src/lib/vie/series";
import { SeriesTracker } from "../../src/lib/vie/seriesTracker";
import { binanceSpot } from "./fixtures";

/** Deterministic PRNG (mulberry32) so failures reproduce. */
function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function tokeniseInPieces(text: string, cuts: number[]): string[][] {
  const p = new CsvStreamParser();
  const out: string[][] = [];
  let at = 0;
  for (const cut of [...cuts, text.length]) {
    for (const r of p.push(text.slice(at, cut))) out.push(r.cells);
    at = cut;
  }
  for (const r of p.end()) out.push(r.cells);
  return out;
}

const TRICKY = [
  "timestamp,open,high,low,close,volume\r\n",
  '1,"1.5","2","1","1.8","3"\r\n',
  "\r\n",
  '2,"a,b","say ""hi""","multi\nline",x,""\n',
  "\n",
  '3,1,2,1,2,"q""" \n'.replace('" \n', '"\n'),
  "4,1,2,1,2,5",
].join("");

describe("CsvStreamParser: identical results at every chunk boundary", () => {
  const whole = parseCsvRecords(TRICKY).map((r) => r.cells);
  test("whole-text result matches the documented rules", () => {
    expect(whole).toEqual([
      ["timestamp", "open", "high", "low", "close", "volume"],
      ["1", "1.5", "2", "1", "1.8", "3"],
      ["2", "a,b", 'say "hi"', "multi\nline", "x", ""],
      ["3", "1", "2", "1", "2", 'q"'],
      ["4", "1", "2", "1", "2", "5"],
    ]);
  });
  test("every single split point (including inside CRLF and escaped quotes)", () => {
    for (let cut = 0; cut <= TRICKY.length; cut += 1) {
      expect(tokeniseInPieces(TRICKY, [cut])).toEqual(whole);
    }
  });
  test("one character at a time", () => {
    expect(
      tokeniseInPieces(
        TRICKY,
        [...TRICKY].map((_, i) => i),
      ),
    ).toEqual(whole);
  });
  test("random multi-way splits (500 seeds)", () => {
    for (let seed = 1; seed <= 500; seed += 1) {
      const r = rng(seed);
      const cuts = [
        ...new Set(Array.from({ length: 6 }, () => Math.floor(r() * TRICKY.length))),
      ].sort((a, b) => a - b);
      expect(tokeniseInPieces(TRICKY, cuts)).toEqual(whole);
    }
  });
  test("records carry their starting physical line", () => {
    expect(parseCsvRecords(TRICKY).map((r) => r.line)).toEqual([1, 2, 4, 7, 8]);
  });
  test("strict quoting is kept, wherever the chunk boundary falls", () => {
    for (const bad of ['a,b"c\n', '"ab"x,c\n', '"ab"\rx\n', '"open']) {
      for (let cut = 0; cut <= bad.length; cut += 1) {
        expect(() => tokeniseInPieces(bad, [cut])).toThrow(
          /stray quote|after a closing quote|unterminated/,
        );
      }
    }
  });
  test("an incomplete final record without newline is still emitted", () => {
    expect(tokeniseInPieces("a,b\n1,2", [5])).toEqual([
      ["a", "b"],
      ["1", "2"],
    ]);
  });
  test("a record longer than the bound fails instead of growing without limit", () => {
    const p = new CsvStreamParser(32);
    expect(() => p.push('"' + "x".repeat(40))).toThrow(/exceeds 32 characters/);
  });
  test("parseCsv (whole-file path) delegates to the same tokenizer", () => {
    expect(parseCsv(TRICKY)).toEqual(whole);
  });
});

describe("Utf8StreamDecoder", () => {
  const text = "ts,note\n1,€uro ✓ 😀\n";
  const bytes = new TextEncoder().encode("\uFEFF" + text);
  test("multi-byte characters split at every byte offset decode identically; BOM stripped", () => {
    for (let cut = 0; cut <= bytes.length; cut += 1) {
      const d = new Utf8StreamDecoder();
      expect(d.push(bytes.subarray(0, cut)) + d.push(bytes.subarray(cut)) + d.end()).toBe(text);
    }
  });
  test("invalid bytes and a truncated final sequence are rejected", () => {
    expect(() => new Utf8StreamDecoder().push(new Uint8Array([0x61, 0xff, 0x62]))).toThrow(/UTF-8/);
    const d = new Utf8StreamDecoder();
    d.push(new Uint8Array([0xe2, 0x82]));
    expect(() => d.end()).toThrow(/UTF-8/);
  });
});

describe("IncrementalSha256 (audited @noble/hashes)", () => {
  const vectors: Array<[string, string]> = [
    ["", "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"],
    ["abc", "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"],
    [
      "abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq",
      "248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1",
    ],
  ];
  test("NIST FIPS 180-2 vectors, fed one byte at a time", () => {
    for (const [msg, hex] of vectors) {
      const h = new IncrementalSha256();
      for (const b of new TextEncoder().encode(msg)) h.update(new Uint8Array([b]));
      expect(h.digest().hex).toBe(hex);
    }
  });
  test("one million 'a' in uneven chunks", () => {
    const h = new IncrementalSha256();
    const chunk = new TextEncoder().encode("a".repeat(7919));
    let left = 1_000_000;
    while (left > 0) {
      const n = Math.min(left, chunk.length);
      h.update(chunk.subarray(0, n));
      left -= n;
    }
    const fp = h.digest();
    expect(fp.hex).toBe("cdc76e5c9914fb9281a1c7e284d73e67f1809a48a497200e046d39ccc7112cd0");
    expect([fp.algorithm, fp.version, fp.method, fp.bytes]).toEqual([
      "sha-256",
      1,
      "noble-incremental",
      1_000_000,
    ]);
  });
  test("identical to the WebCrypto whole-file digest used by older records (random inputs)", async () => {
    const r = rng(42);
    for (let i = 0; i < 25; i += 1) {
      const bytes = new Uint8Array(Math.floor(r() * 200_000));
      for (let j = 0; j < bytes.length; j += 1) bytes[j] = Math.floor(r() * 256);
      const h = new IncrementalSha256();
      for (let off = 0; off < bytes.length; off += 65_537)
        h.update(bytes.subarray(off, off + 65_537));
      expect(h.digest().hex).toBe(await sha256HexOf(bytes));
    }
  });
  test("legacy fingerprints (fileSha256 only) compare equal to new ones", () => {
    expect(fingerprintHex({ fileSha256: "AB".repeat(32) })).toBe("ab".repeat(32));
    expect(fingerprintHex({ fingerprint: { hex: "ab".repeat(32) } })).toBe("ab".repeat(32));
  });
});

function candleEvents(seed: number, n: number): CandleEvent[] {
  return syntheticCandles({
    instrument: binanceSpot,
    startMs: Date.UTC(2025, 0, 1),
    intervalMs: 60_000,
    count: n,
    seed,
    startPrice: 100,
  });
}

describe("SeriesTracker ≡ assessCandleSeries", () => {
  test("random series with duplicates, late bars and holes (300 seeds)", () => {
    for (let seed = 1; seed <= 300; seed += 1) {
      const r = rng(seed);
      const base = candleEvents(seed, 60).filter(() => r() > 0.15);
      const mixed: CandleEvent[] = [];
      for (const e of base) {
        mixed.push(e);
        if (r() < 0.1) mixed.push({ ...e });
        if (r() < 0.08 && mixed.length > 3)
          mixed.push({ ...(mixed[Math.floor(r() * (mixed.length - 1))] as CandleEvent) });
      }
      for (let i = 0; i < 3; i += 1) {
        const a = Math.floor(r() * mixed.length);
        const b = Math.floor(r() * mixed.length);
        [mixed[a], mixed[b]] = [mixed[b] as CandleEvent, mixed[a] as CandleEvent];
      }
      const expected = assessCandleSeries(mixed);
      const t = new SeriesTracker(60_000);
      const qualities = mixed.map((e) => t.observe(e.openTimeMs, e.quality));
      expect(qualities).toEqual(expected.events.map((e) => e.quality));
      expect([t.duplicates, t.outOfOrder]).toEqual([expected.duplicates, expected.outOfOrder]);
      expect(t.gaps()).toEqual(expected.gaps);
    }
  });
});

describe("chunk codec", () => {
  test("round-trips events exactly and folds constant fields", () => {
    const events = candleEvents(3, 500);
    const enc = encodeChunk(events);
    expect(decodeChunk(enc).map(canonicalEvent)).toEqual(events.map(canonicalEvent));
    expect(Object.keys(enc.k)).toContain("instrumentId");
    expect(Object.keys(enc.k)).toContain("provenance.provider");
    expect(Object.keys(enc.v)).toContain("openTimeMs");
  });
  test("absent optional keys stay absent; present nulls stay null", () => {
    const [a, b] = candleEvents(4, 2) as [CandleEvent, CandleEvent];
    const legacyA = { ...a } as Partial<CandleEvent>;
    delete legacyA.priceSide;
    delete legacyA.tickVolume;
    const mixed = [legacyA as CandleEvent, { ...b, priceSide: "trade" as const, tickVolume: null }];
    const out = decodeChunk(encodeChunk(mixed));
    expect("priceSide" in (out[0] as object)).toBe(false);
    expect("tickVolume" in (out[0] as object)).toBe(false);
    expect(out[1]?.tickVolume).toBeNull();
    expect(out.map(canonicalEvent)).toEqual(mixed.map(canonicalEvent));
  });
  test("the staged entitlement placeholder is replaced on read, never leaked", () => {
    const events = candleEvents(5, 3).map((e) => ({
      ...e,
      provenance: { ...e.provenance, entitlementId: STAGED_ENTITLEMENT },
    }));
    const out = decodeChunk(encodeChunk(events), "USER-SUPPLIED-x");
    expect(out.every((e) => e.provenance.entitlementId === "USER-SUPPLIED-x")).toBe(true);
  });
});

describe("in-memory importer still behaves as before", () => {
  test("BOM + CRLF file imports", async () => {
    const text = "\uFEFFtimestamp,open,high,low,close,volume\r\n1735689600000,1,2,0.5,1.5,10\r\n";
    const bytes = new TextEncoder().encode(text);
    const result = await importUserSuppliedFile({
      bytes: bytes.buffer.slice(0) as ArrayBuffer,
      fileName: "bom.csv",
      format: "ohlcv_csv_v1",
      userId: "u",
      instrument: binanceSpot,
      intervalMs: 3_600_000,
      timestampFormat: "unix_ms",
      volumeSemantics: "traded",
      receiveTimeMs: Date.UTC(2026, 0, 1),
      attestation: {
        id: "att",
        sourceName: "own",
        basis: "owned",
        acknowledgedAt: "2026-01-01T00:00:00Z",
        statementVersion: "local-personal-data-v1",
        acknowledged: true,
      },
    });
    expect([result.events.length, result.rejected.length]).toEqual([1, 0]);
    expect(result.fileSha256).toBe(await sha256HexOf(bytes));
  });
});
