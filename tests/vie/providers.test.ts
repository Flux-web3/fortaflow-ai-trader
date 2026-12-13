/**
 * Provider adapter contract + Market History adapter. Payloads are synthetic fixtures in the
 * shape the adapter documents as ASSUMED (not observed live). No network is used: the only
 * fetch ports here are in-test fakes, and production has none.
 */
import { describe, expect, test } from "bun:test";
import { EntitlementDenied } from "../../src/lib/vie/entitlements";
import { UnknownSymbol } from "../../src/lib/vie/instrument";
import {
  assessHistoryTier,
  HISTORY_TIERS_YEARS,
  LiveIngestionDisabled,
  ProviderHttpError,
  ProviderIngestion,
  withRetry,
  type IngestionRequest,
} from "../../src/lib/vie/providers/contract";
import { marketHistoryAdapter as mh } from "../../src/lib/vie/providers/marketHistory";
import { defaultRegistry } from "../../src/lib/vie/registry";
import { raw } from "./fixtures";

const OWNER = "11111111-1111-4111-8111-111111111111";
const AT = new Date("2026-11-24T00:00:00Z");
const MIN = 60_000;
const ctx = { receiveTimeMs: AT.getTime(), entitlementId: "test" };

const bars = (extra: Record<string, unknown> = {}) => ({
  bars: [
    {
      time: "2026-11-02T10:00:00Z",
      open: "1.10000",
      high: "1.10050",
      low: "1.09980",
      close: "1.10020",
      volume: "3.5",
      trade_count: 41,
      ...extra,
    },
    {
      time: Date.UTC(2026, 10, 2, 10, 1),
      open: 1.1002,
      high: 1.1003,
      low: 1.1,
      close: 1.1001,
      volume: 0,
      trade_count: 0,
      ...extra,
    },
  ],
});

describe("Market History normalisation: each dataset keeps its own semantics", () => {
  test("crypto spot: trade prices, coin (base) volume, no tick count", () => {
    const inst = mh.instrumentFor("crypto/spot", "BTCUSDT");
    expect(inst.id).toBe("binance:spot:BTCUSDT");
    const { events, rejected } = mh.parseBars("crypto/spot", inst, MIN, bars(), ctx);
    expect(rejected).toEqual([]);
    expect([events[0]?.priceSide, events[0]?.volumeSemantics]).toEqual(["trade", "traded"]);
    expect(raw(events[0]?.baseVolume)).toBe("3.5");
    expect([events[0]?.quoteVolume, events[0]?.tickVolume]).toEqual([null, null]);
    expect(events[0]?.provenance.channel).toBe("market-history:crypto/spot:binance:bars");
  });
  test("fx/global: bid quotes, quoted size, trade_count kept as quote-update count", () => {
    const inst = mh.instrumentFor("fx/global", "EURUSD");
    const e = mh.parseBars("fx/global", inst, MIN, bars(), ctx).events[0];
    expect([e?.priceSide, e?.volumeSemantics, e?.baseVolume]).toEqual(["bid", "quoted_size", null]);
    expect([raw(e?.quoteVolume), raw(e?.tickVolume)]).toEqual(["3.5", "41"]);
  });
  test("fx/crosses: trade_count is never populated, so it is null, not 0", () => {
    const e = mh.parseBars("fx/crosses", mh.instrumentFor("fx/crosses", "EURCHF"), MIN, bars(), ctx)
      .events[0];
    expect(e?.tickVolume).toBeNull();
  });
  test("fx/history: volume is not provided, so every volume field is null (never zero)", () => {
    const e = mh.parseBars("fx/history", mh.instrumentFor("fx/history", "EURUSD"), MIN, bars(), ctx)
      .events[1];
    expect([e?.volumeSemantics, e?.baseVolume, e?.quoteVolume]).toEqual(["none", null, null]);
  });
  test("perps feeds are venue-qualified and never merged", () => {
    expect(mh.instrumentFor("crypto/perps:binance", "ETHUSDT").id).toBe(
      "binance:linear_perpetual:ETHUSDT",
    );
    expect(mh.instrumentFor("crypto/perps:bybit", "ETHUSDT").id).toBe(
      "bybit:linear_perpetual:ETHUSDT",
    );
  });
  test("unknown or malformed symbols are refused, not guessed", () => {
    expect(() => mh.instrumentFor("crypto/spot", "FOOUSDT")).toThrow(UnknownSymbol);
    expect(() => mh.instrumentFor("crypto/spot", "BTC-USDT")).toThrow(UnknownSymbol);
    expect(() => mh.instrumentFor("fx/global", "EUR/USD")).toThrow(UnknownSymbol);
    expect(() => mh.instrumentFor("fx/crosses", "EURUSD=X")).toThrow();
  });
  test("malformed rows are rejected with reasons; a broken OHLC bar is flagged invalid", () => {
    const inst = mh.instrumentFor("fx/global", "EURUSD");
    const out = mh.parseBars(
      "fx/global",
      inst,
      MIN,
      {
        bars: [
          { time: "2026-11-02 10:00", open: "1", high: "1", low: "1", close: "1" },
          { time: "2026-11-02T10:00:00Z", open: "x", high: "1", low: "1", close: "1" },
          { time: "2026-11-02T10:01:00Z", open: "1.2", high: "1.1", low: "1.0", close: "1.1" },
          "nope",
        ],
      },
      ctx,
    );
    expect(out.rejected.map((r) => r.line)).toEqual([1, 2, 4]);
    expect(out.events[0]?.quality).toBe("invalid");
    expect(() => mh.parseBars("fx/global", inst, MIN, { data: [] }, ctx)).toThrow(/no bars array/);
  });
});

describe("rights-checked ingestion (live access disabled)", () => {
  const registry = defaultRegistry({ ownerUserId: OWNER });
  const req = (over: Partial<IngestionRequest> = {}): IngestionRequest => ({
    dataset: "crypto/spot",
    providerSymbol: "BTCUSDT",
    intervalMs: MIN,
    fromMs: Date.UTC(2026, 0, 1),
    toMs: Date.UTC(2026, 0, 2),
    userId: OWNER,
    profile: "personal",
    environment: "local",
    at: AT,
    ...over,
  });
  test("an entitled crypto scope passes the rights check but live ingestion is not enabled", async () => {
    const ing = new ProviderIngestion(mh, registry, null);
    expect(ing.authorise(req()).decision).toMatchObject({
      allowed: true,
      entitlementId: "P3A-market-history-binance-spot",
    });
    await expect(ing.ingest(req())).rejects.toThrow(LiveIngestionDisabled);
  });
  test("FX is denied (P3D pending review) before any network call", async () => {
    let calls = 0;
    const ing = new ProviderIngestion(mh, registry, { fetchBars: async () => (calls++, bars()) });
    await expect(
      ing.ingest(req({ dataset: "fx/global", providerSymbol: "EURUSD" })),
    ).rejects.toThrow(EntitlementDenied);
    expect(
      ing.authorise(req({ dataset: "fx/global", providerSymbol: "EURUSD" })).decision.status,
    ).toBe("pending_review");
    expect(calls).toBe(0);
  });
  test("another user, the commercial profile and a hosted environment are all denied", () => {
    const ing = new ProviderIngestion(mh, registry, null);
    expect(ing.authorise(req({ userId: "someone-else" })).decision.allowed).toBe(false);
    expect(ing.authorise(req({ profile: "commercial" })).decision.allowed).toBe(false);
    expect(ing.authorise(req({ environment: "production" })).decision.allowed).toBe(false);
  });
  test("with an injected (test) port, entitled data is fetched, retried on 429 and normalised", async () => {
    let n = 0;
    const port = {
      fetchBars: async () => {
        n += 1;
        if (n === 1) throw new ProviderHttpError(429, "slow down", 5);
        return bars();
      },
    };
    const waits: number[] = [];
    const ing = new ProviderIngestion(mh, registry, port, {
      retries: 2,
      baseDelayMs: 1,
      sleep: async (ms) => void waits.push(ms),
    });
    const out = await ing.ingest(req());
    expect([n, waits, out.events.length, out.events[0]?.provenance.entitlementId]).toEqual([
      2,
      [5],
      2,
      "P3A-market-history-binance-spot",
    ]);
  });
  test("there is no fallback provider: the adapter is Market History or nothing", () => {
    expect(mh.id).toBe("market_history");
    expect(mh.datasets.some((d) => /yahoo|binance-rest/i.test(d))).toBe(false);
  });
});

describe("retry policy", () => {
  test("4xx other than 429 is never retried; 5xx retries with backoff then gives up", async () => {
    let calls = 0;
    await expect(
      withRetry(
        async () => {
          calls += 1;
          throw new ProviderHttpError(400, "bad");
        },
        { retries: 3, baseDelayMs: 1, sleep: async () => {} },
      ),
    ).rejects.toThrow("bad");
    expect(calls).toBe(1);
    const waits: number[] = [];
    calls = 0;
    await expect(
      withRetry(
        async () => {
          calls += 1;
          throw new ProviderHttpError(503, "down");
        },
        { retries: 2, baseDelayMs: 10, sleep: async (ms) => void waits.push(ms) },
      ),
    ).rejects.toThrow("down");
    expect([calls, waits]).toEqual([3, [10, 20]]);
  });
});

describe("history-tier coverage (10 / 5 / 2.5 years apply to every category)", () => {
  const cov = Object.fromEntries(mh.coverage().map((c) => [c.dataset, c]));
  const tiers = (d: string) =>
    HISTORY_TIERS_YEARS.map((y) => assessHistoryTier(cov[d] as never, y, AT).meets);
  test("crypto Spot and Binance perps cannot meet 10 years; FX majors and fx/history can", () => {
    expect(tiers("crypto/spot")).toEqual([false, true, true]);
    expect(tiers("crypto/perps:binance")).toEqual([false, true, true]);
    expect(tiers("fx/global")).toEqual([true, true, true]);
    expect(tiers("fx/history")).toEqual([true, true, true]);
  });
  test("where only category-level coverage is known, the answer is unknown — not yes", () => {
    expect(tiers("fx/crosses")).toEqual([null, null, null]);
    expect(tiers("crypto/perps:bybit")).toEqual([null, null, null]);
    expect(cov["fx/crosses"]?.notes.join(" ")).toMatch(/33/);
  });
  test("every coverage entry names its source, licence class and semantics", () => {
    for (const c of mh.coverage()) {
      expect(c.coverageSource).toBe("provider_statement");
      expect(c.licenceClass).toBeTruthy();
      expect(c.sourceTimezone).toBe("UTC");
    }
    expect(
      assessHistoryTier({ earliestMs: Date.UTC(2017, 7, 17) }, 10, AT).shortfallYears,
    ).toBeCloseTo(0.7, 1);
  });
});
