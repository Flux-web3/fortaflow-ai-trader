import { describe, expect, test } from "bun:test";
import { binanceSpot, raw } from "./fixtures";
import {
  importUserSuppliedFile,
  type LocalImportInput,
  parseCsv,
  sha256Hex,
} from "../../src/lib/vie/localImport";

const USER = "11111111-1111-4111-8111-111111111111";
const NOW = Date.parse("2026-11-22T10:00:00.000Z");
const attestation = {
  id: "attestation-import-001",
  sourceName: "My own exported OHLCV file",
  basis: "owned" as const,
  acknowledgedAt: new Date(NOW).toISOString(),
  statementVersion: "local-personal-data-v1" as const,
  acknowledged: true as const,
};

function buffer(text: string): ArrayBuffer {
  const bytes = new TextEncoder().encode(text);
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
}

const csv = [
  "timestamp,open,high,low,close,volume",
  "1735689600000,100,102,99,101,1.5",
  "1735689660000,101,103,100,102,0",
].join("\n");

function csvInput(overrides: Partial<LocalImportInput> = {}): LocalImportInput {
  return {
    bytes: buffer(csv),
    fileName: "personal-prices.csv",
    format: "ohlcv_csv_v1" as const,
    userId: USER,
    instrument: binanceSpot,
    intervalMs: 60_000,
    attestation,
    receiveTimeMs: NOW,
    timestampFormat: "unix_ms" as const,
    volumeSemantics: "traded" as const,
    ...overrides,
  };
}

describe("local CSV/JSON importer", () => {
  test("computes the exact SHA-256 fingerprint", async () => {
    expect(await sha256Hex(buffer("abc"))).toBe(
      "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
    );
  });

  test("parses quoted commas, escaped quotes and quoted newlines", () => {
    expect(parseCsv('a,b\n"one,two","say ""hi"""\n"line 1\nline 2",x')).toEqual([
      ["a", "b"],
      ["one,two", 'say "hi"'],
      ["line 1\nline 2", "x"],
    ]);
  });

  test("imports generic OHLCV CSV, creates provenance and runs the entitlement bridge", async () => {
    const result = await importUserSuppliedFile(csvInput());
    expect(result.events).toHaveLength(2);
    expect(result.rejected).toHaveLength(0);
    expect(result.events[0]?.provenance.provider).toBe("user_supplied");
    expect(result.events[0]?.provenance.channel).toBe("user-supplied:ohlcv:v1");
    expect(result.events[0]?.provenance.entitlementId).toBe(result.entitlementId);
    expect(result.events[1]?.quality).toBe("measured_zero");
    expect(result.bridge.candles).toHaveLength(2);
    expect(result.bridge.volumeIsTraded).toBe(true);
    expect(result.storageAllowed).toBe(true);
    expect(result.canBacktest).toBe(true);
    expect(result.fileSha256).toMatch(/^[a-f0-9]{64}$/);
    expect(result.attestation.userId).toBe(USER);
  });

  test("preserves quoted-size volume as non-traded and does not invent base volume", async () => {
    const result = await importUserSuppliedFile(
      csvInput({
        bytes: buffer("timestamp,open,high,low,close,volume\n1735689600000,100,102,99,101,500"),
        volumeSemantics: "quoted_size",
      }),
    );
    expect(result.events[0]?.baseVolume).toBeNull();
    expect(raw(result.events[0]?.quoteVolume)).toBe("500");
    expect(result.bridge.volumeIsTraded).toBe(false);
    expect(result.bridge.candles[0]?.[5]).toBe(0);
  });

  test("allows explicitly absent volume without treating it as zero", async () => {
    const result = await importUserSuppliedFile(
      csvInput({
        bytes: buffer("timestamp,open,high,low,close\n1735689600000,100,102,99,101"),
        volumeSemantics: "none",
      }),
    );
    expect(result.events[0]?.baseVolume).toBeNull();
    expect(result.events[0]?.quoteVolume).toBeNull();
    expect(result.events[0]?.quality).toBe("ok");
    expect(result.bridge.volumeIsTraded).toBe(false);
  });

  test("rejects rows with missing declared volume instead of substituting zero", async () => {
    await expect(
      importUserSuppliedFile(
        csvInput({
          bytes: buffer("timestamp,open,high,low,close,volume\n1735689600000,100,102,99,101,"),
        }),
      ),
    ).rejects.toThrow("No valid candle rows");
  });

  test("requires explicit timezone on ISO timestamps", async () => {
    await expect(
      importUserSuppliedFile(
        csvInput({
          bytes: buffer("timestamp,open,high,low,close\n2025-01-01T00:00:00,100,102,99,101"),
          timestampFormat: "iso8601",
          volumeSemantics: "none",
        }),
      ),
    ).rejects.toThrow("No valid candle rows");
  });

  test("flags invalid OHLC and prevents backtesting those bars", async () => {
    const result = await importUserSuppliedFile(
      csvInput({
        bytes: buffer("timestamp,open,high,low,close,volume\n1735689600000,100,98,99,101,1"),
      }),
    );
    expect(result.events[0]?.quality).toBe("invalid");
    expect(result.bridge.candles).toHaveLength(0);
    expect(result.canBacktest).toBe(false);
  });

  test("JSON importer overwrites claimed provider provenance with user-supplied provenance", async () => {
    const json = JSON.stringify({
      format: "fortaflow-vie-candles-v1",
      instrumentId: binanceSpot.id,
      intervalMs: 60_000,
      candles: [
        {
          openTimeMs: 1735689600000,
          open: "100",
          high: "102",
          low: "99",
          close: "101",
          volumeSemantics: "none",
          baseVolume: null,
          quoteVolume: null,
          provider: "market_history",
          channel: "market-history:crypto/spot:binance:bars",
          entitlementId: "P3A-market-history-binance-spot",
        },
      ],
    });
    const result = await importUserSuppliedFile(
      csvInput({
        bytes: buffer(json),
        fileName: "candles.json",
        format: "vie_candles_json_v1",
      }),
    );
    expect(result.events[0]?.provenance.provider).toBe("user_supplied");
    expect(result.events[0]?.provenance.channel).toBe("user-supplied:vie-json:v1");
    expect(result.events[0]?.provenance.entitlementId).toBe(result.entitlementId);
  });

  test("rejects JSON for a different instrument or interval", async () => {
    const json = JSON.stringify({
      format: "fortaflow-vie-candles-v1",
      instrumentId: "binance:spot:ETHUSDT",
      intervalMs: 60_000,
      candles: [],
    });
    await expect(
      importUserSuppliedFile(
        csvInput({
          bytes: buffer(json),
          fileName: "candles.json",
          format: "vie_candles_json_v1",
        }),
      ),
    ).rejects.toThrow("selected instrument/interval");
  });

  test("rejects unsupported file names and oversized files", async () => {
    await expect(importUserSuppliedFile(csvInput({ fileName: "../bad.csv" }))).rejects.toThrow();
    await expect(importUserSuppliedFile(csvInput({ fileName: "prices.json" }))).rejects.toThrow(
      "Expected a .csv file",
    );
    await expect(
      importUserSuppliedFile(csvInput({ bytes: new ArrayBuffer(50 * 1024 * 1024 + 1) })),
    ).rejects.toThrow("File size");
  });

  test("rejects unsupported instrument identities", async () => {
    await expect(
      importUserSuppliedFile(csvInput({ instrument: { ...binanceSpot, id: "BTCUSDT" } })),
    ).rejects.toThrow("not canonical");
  });
});

describe("strict CSV quoting (ported from PR #25's audit correction)", () => {
  test("a stray quote inside an unquoted field is rejected", async () => {
    const { parseCsv } = await import("../../src/lib/vie/localImport");
    expect(() => parseCsv('a,b"c,d\n')).toThrow(/stray quote/);
  });
  test("characters after a closing quote are rejected", async () => {
    const { parseCsv } = await import("../../src/lib/vie/localImport");
    expect(() => parseCsv('"ab"x,c\n')).toThrow(/after a closing quote/);
  });
  test("well-formed quoting, escaped quotes and CRLF still parse", async () => {
    const { parseCsv } = await import("../../src/lib/vie/localImport");
    expect(parseCsv('"a,1","b""q"\r\nc,d\r\n')).toEqual([
      ["a,1", 'b"q'],
      ["c", "d"],
    ]);
  });
});
