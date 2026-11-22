import { describe, expect, test } from "bun:test";
import { importCandleFile, ImportError, type ImportRequest } from "../../src/lib/vie/importer";
import { USER_SUPPLIED_CHANNELS } from "../../src/lib/vie/userSupplied";
import { EntitlementRegistry } from "../../src/lib/vie/entitlements";
import { personalEntitlements } from "../../src/lib/vie/registry";
import { defineInstrument } from "../../src/lib/vie/instrument";

const OWNER = "11111111-1111-4111-8111-111111111111";
const OTHER = "22222222-2222-4222-8222-222222222222";
const instrument = defineInstrument({
  venue: "binance",
  productType: "spot",
  venueInstrumentId: "BTCUSDT",
  baseAsset: "BTC",
  quoteAsset: "USDT",
  settlementAsset: "USDT",
  contractMultiplier: null,
  quantityUnit: "base",
  priceDecimals: 2,
  quantityDecimals: 6,
  tickSize: "0.01",
  minQuantity: "0.000001",
  symbolMapVersion: "test-v1",
  metadataVersion: "test-v1",
  effectiveFrom: "2026-01-01T00:00:00Z",
});
const registry = () => new EntitlementRegistry(personalEntitlements({ ownerUserId: OWNER }));
const bytes = (value: string) => new TextEncoder().encode(value);
const source = {
  provider: "market_history" as const,
  channel: "market-history:crypto/spot:binance:bars",
  schemaVersion: "market-history-csv-v1",
  assumeFinal: true,
};

function request(csv: string, overrides: Partial<ImportRequest> = {}): ImportRequest {
  return {
    bytes: overrides.bytes ?? bytes(csv),
    fileName: overrides.fileName ?? "btc.csv",
    format: overrides.format ?? "csv",
    timestampUnit: overrides.timestampUnit ?? "milliseconds",
    instrument: overrides.instrument ?? instrument,
    intervalMs: overrides.intervalMs ?? 60_000,
    volumeSemantics: overrides.volumeSemantics ?? "traded",
    source: overrides.source ?? source,
    registry: overrides.registry ?? registry(),
    profile: overrides.profile ?? "personal",
    userId: overrides.userId ?? OWNER,
    receivedAtMs: overrides.receivedAtMs ?? 1_800_000_000_000,
  };
}

const HEADER = "timestamp,open,high,low,close,base_volume\n";

describe("FFB-131 local candle importer", () => {
  test("imports Market History Binance Spot rows under the exact P3A entitlement", async () => {
    const result = await importCandleFile(request(
      HEADER + "1799999820000,100,102,99,101,2.5\n1799999880000,101,103,100,102,3.0\n",
    ));
    expect(result.provider).toBe("market_history");
    expect(result.entitlementId).toBe("P3A-market-history-binance-spot");
    expect(result.events).toHaveLength(2);
    expect(result.events[0]?.open).toBe("100");
    expect(result.events[1]?.baseVolume).toBe("3.0");
    expect(result.fileSha256).toMatch(/^[a-f0-9]{64}$/);
    expect(result.backtestEligible).toBe(true);
    expect(result.rightsAttestation).toBe("provider_registry");
  });

  test("Binance Vision remains in-memory only because P1 does not grant storage", () => {
    const decision = registry().authorise({
      provider: "binance_vision",
      dataset: "klines",
      operation: "store",
      profile: "personal",
      environment: "local",
      userId: OWNER,
      venue: "binance",
      productType: "spot",
      channel: "binance-vision:spot:klines",
      at: new Date("2026-11-22T12:00:00Z"),
    });
    expect(decision.allowed).toBe(false);
    expect(decision.reason).toBe("operation_not_granted");
  });

  test("rejects a channel that is not the approved Market History scope", async () => {
    await expect(importCandleFile(request(HEADER + "1799999820000,100,102,99,101,2.5\n", {
      source: { ...source, channel: "market-history:crypto/perps:binance:bars" },
    }))).rejects.toThrow(/Import denied/);
  });

  test("rejects unsupported Binance inverse product even when venue matches", async () => {
    const inverse = defineInstrument({
      venue: "binance", productType: "inverse_perpetual", venueInstrumentId: "BTCUSD_PERP",
      baseAsset: "BTC", quoteAsset: "USD", settlementAsset: "BTC", contractMultiplier: "100",
      quantityUnit: "contracts", priceDecimals: 1, quantityDecimals: 0, tickSize: "0.1",
      minQuantity: "1", symbolMapVersion: "test-v1", metadataVersion: "test-v1",
      effectiveFrom: "2026-01-01T00:00:00Z",
    });
    await expect(importCandleFile(request(HEADER + "1799999820000,100,102,99,101,2.5\n", {
      instrument: inverse,
      source: { ...source, channel: "market-history:crypto/perps:binance:bars" },
    }))).rejects.toThrow(/Import denied/);
  });

  test("marks duplicates and out-of-order rows instead of sorting away evidence", async () => {
    const result = await importCandleFile(request(
      HEADER +
      "1799999880000,101,103,100,102,3\n" +
      "1799999820000,100,102,99,101,2\n" +
      "1799999880000,101,103,100,102,3\n",
    ));
    expect(result.outOfOrder).toBe(1);
    expect(result.duplicates).toBe(1);
    expect(result.events.map((event) => event.openTimeMs)).toEqual([
      1_799_999_880_000, 1_799_999_820_000, 1_799_999_880_000,
    ]);
    expect(result.backtestEligible).toBe(false);
  });

  test("reports invalid OHLC rows and does not make the partial file backtest eligible", async () => {
    const result = await importCandleFile(request(
      HEADER + "1799999820000,100,98,99,101,2.5\n1799999880000,101,103,100,102,3\n",
    ));
    expect(result.rejected).toHaveLength(1);
    expect(result.rejected[0]?.row).toBe(2);
    expect(result.events).toHaveLength(1);
    expect(result.backtestEligible).toBe(false);
  });

  test("requires explicit volume semantics and never turns missing volume into zero", async () => {
    await expect(importCandleFile(request(
      "timestamp,open,high,low,close\n1799999820000,100,102,99,101\n",
    ))).rejects.toThrow(/base_volume/);
    const result = await importCandleFile(request(
      "timestamp,open,high,low,close\n1799999820000,100,102,99,101\n",
      { volumeSemantics: "none" },
    ));
    expect(result.events[0]?.baseVolume).toBeNull();
    expect(result.events[0]?.quoteVolume).toBeNull();
  });

  test("quoted-size volume requires quote_volume and forbids base_volume", async () => {
    await expect(importCandleFile(request(
      HEADER + "1799999820000,100,102,99,101,2.5\n",
      { volumeSemantics: "quoted_size" },
    ))).rejects.toThrow(/quote_volume/);
    const result = await importCandleFile(request(
      "timestamp,open,high,low,close,quote_volume\n1799999820000,100,102,99,101,250\n",
      { volumeSemantics: "quoted_size" },
    ));
    expect(result.events[0]?.baseVolume).toBeNull();
    expect(result.events[0]?.quoteVolume).toBe("250");
  });

  test("supports exact seconds and microseconds but rejects sub-millisecond precision", async () => {
    const seconds = await importCandleFile(request(
      HEADER + "1799999820,100,102,99,101,2.5\n",
      { timestampUnit: "seconds" },
    ));
    expect(seconds.events[0]?.openTimeMs).toBe(1_799_999_820_000);
    const micros = await importCandleFile(request(
      HEADER + "1799999820000000,100,102,99,101,2.5\n",
      { timestampUnit: "microseconds" },
    ));
    expect(micros.events[0]?.openTimeMs).toBe(1_799_999_820_000);
    await expect(importCandleFile(request(
      HEADER + "1799999820000001,100,102,99,101,2.5\n",
      { timestampUnit: "microseconds" },
    ))).rejects.toThrow(/No valid candle rows/);
  });

  test("preserves measured-zero semantics and rejects conflicting zero turnover", async () => {
    const zero = await importCandleFile(request(
      HEADER + "1799999820000,100,102,99,101,0\n",
    ));
    expect(zero.events[0]?.quality).toBe("measured_zero");
    await expect(importCandleFile(request(
      "timestamp,open,high,low,close,base_volume,quote_volume\n1799999820000,100,102,99,101,0,25\n",
    ))).rejects.toThrow(/No valid candle rows/);
  });

  test("ISO timestamps require an explicit timezone", async () => {
    await expect(importCandleFile(request(
      HEADER + "2026-11-22T10:00:00,100,102,99,101,2.5\n",
      { timestampUnit: "iso8601" },
    ))).rejects.toThrow(/No valid candle rows/);
    const result = await importCandleFile(request(
      HEADER + "2026-11-22T10:00:00Z,100,102,99,101,2.5\n",
      { timestampUnit: "iso8601" },
    ));
    expect(result.events[0]?.openTimeMs).toBe(Date.parse("2026-11-22T10:00:00Z"));
  });

  test("JSON prices and quantities must be strings to preserve exact decimal values", async () => {
    await expect(importCandleFile(request("", {
      bytes: bytes(JSON.stringify({
        schemaVersion: "vie-candles-v1",
        candles: [{ timestamp: 1_799_999_820_000, open: 100.1, high: 102, low: 99, close: 101, base_volume: "2.5" }],
      })),
      format: "vie-json",
    }))).rejects.toThrow(/No valid candle rows/);
  });

  test("imports VIE JSON with the declared schema version", async () => {
    const result = await importCandleFile(request("", {
      bytes: bytes(JSON.stringify({
        schemaVersion: "vie-candles-v1",
        candles: [{ timestamp: 1_799_999_820_000, open: "100", high: "102", low: "99", close: "101", base_volume: "2.5" }],
      })),
      format: "vie-json",
    }));
    expect(result.events).toHaveLength(1);
    expect(result.events[0]?.open).toBe("100");
  });

  test("rejects malformed CSV quoting and duplicate headers", async () => {
    await expect(importCandleFile(request(
      'timestamp,open,high,low,close,base_volume\n1799999820000,"100,102,99,101,2.5\n',
    ))).rejects.toThrow(ImportError);
    await expect(importCandleFile(request(
      "timestamp,open,high,low,close,open\n1799999820000,100,102,99,101,100\n",
    ))).rejects.toThrow(/duplicate column/);
  });

  test("rejects quotes in unquoted CSV fields and characters after a closing quote", async () => {
    await expect(importCandleFile(request(
      'timestamp,open,high,low,close,base_volume\\n1799999820000,10"0,102,99,101,2.5\\n',
    ))).rejects.toThrow(/quote inside an unquoted field/);
    await expect(importCandleFile(request(
      'timestamp,open,high,low,close,base_volume\\n1799999820000,"100"x,102,99,101,2.5\\n',
    ))).rejects.toThrow(/after a closing quote/);
  });

  test("requires every candle to be final and the series to have no gaps", async () => {
    const unfinished = await importCandleFile(request(
      "timestamp,open,high,low,close,base_volume,final\\n1799999820000,100,102,99,101,2.5,true\\n1799999880000,101,103,100,102,3,false\\n",
    ));
    expect(unfinished.backtestEligible).toBe(false);

    const gap = await importCandleFile(request(
      HEADER + "1799999820000,100,102,99,101,2.5\\n1799999940000,101,103,100,102,3\\n",
    ));
    expect(gap.gaps).toContain(1_799_999_880_000);
    expect(gap.backtestEligible).toBe(false);
  });

  test("rejects JSON rows with ambiguous timestamp fields", async () => {
    const result = await importCandleFile(request("", {
      bytes: bytes(JSON.stringify({
        schemaVersion: "vie-candles-v1",
        candles: [{
          timestamp: 1_799_999_820_000,
          open_time: 1_799_999_820_000,
          open: "100", high: "102", low: "99", close: "101", base_volume: "2.5",
        }],
      })),
      format: "vie-json",
    }));
    expect(result.rejected).toHaveLength(1);
    expect(result.rejected[0]?.reasons[0]).toMatch(/only one timestamp field/);
    expect(result.backtestEligible).toBe(false);
  });

  test("user-supplied import is bound to the exact file hash and owner", async () => {
    const attestation = {
      id: "rights-001",
      userId: OWNER,
      sourceName: "My exported OHLCV file",
      basis: "owned" as const,
      acknowledgedAt: "2026-11-22T10:00:00.000Z",
      statementVersion: "local-personal-data-v1" as const,
      acknowledged: true as const,
    };
    const result = await importCandleFile(request(
      HEADER + "1799999820000,100,102,99,101,2.5\n",
      {
        source: {
          provider: "user_supplied",
          channel: USER_SUPPLIED_CHANNELS[0],
          schemaVersion: "user-supplied-csv-v1",
          assumeFinal: true,
          attestation,
        },
      },
    ));
    expect(result.rightsAttestation).toBe("user_attested");
    expect(result.entitlementId).toContain(result.fileSha256.slice(0, 12));
    expect(result.events[0]?.provenance.provider).toBe("user_supplied");
    await expect(importCandleFile(request(
      HEADER + "1799999820000,100,102,99,101,2.5\n",
      {
        userId: OTHER,
        source: {
          provider: "user_supplied",
          channel: USER_SUPPLIED_CHANNELS[0],
          schemaVersion: "user-supplied-csv-v1",
          assumeFinal: true,
          attestation,
        },
      },
    ))).rejects.toThrow(/different user/);
  });

  test("refuses invalid instrument identity and malformed file size", async () => {
    await expect(importCandleFile(request(HEADER + "1799999820000,100,102,99,101,2.5\n", {
      instrument: { ...instrument, id: "binance:spot:ETHUSDT" },
    }))).rejects.toThrow(/Instrument identity/);
    await expect(importCandleFile(request("", { bytes: new Uint8Array() }))).rejects.toThrow(/File must be/);
  });
});
