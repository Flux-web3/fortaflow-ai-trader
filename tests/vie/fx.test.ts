/**
 * MAVI FX foundation: pair identity and conventions, DST-correct session calendar, explicit
 * provider symbol mapping, FX import semantics (price side, tick/quoted volume, never
 * fabricated volume), weekend-vs-genuine gaps, duplicate and cancellation guards, and FX
 * backtests through the unchanged engine with recorded execution assumptions.
 * All bar data here is synthetic (generated in-test); no provider data is used.
 */
import { describe, expect, test } from "bun:test";
import {
  classifyGaps,
  defineFxInstrument,
  fxPairSpec,
  isFxMarketClosed,
  resolveProviderSymbol,
} from "../../src/lib/vie/fx";
import {
  defineInstrument,
  type InstrumentInput,
  UnknownSymbol,
} from "../../src/lib/vie/instrument";
import { importUserSuppliedFile, type LocalImportInput } from "../../src/lib/vie/localImport";
import {
  localRecordFromImport,
  LocalStoreError,
  MemoryLocalSeriesStore,
  saveLocalSeries,
} from "../../src/lib/vie/localStore";
import {
  PersonalBacktestError,
  runPersonalDatasetBacktest,
  strategyUsesVolume,
} from "../../src/lib/vie/personalBacktest";
import { crossUp, longStrategy, NO_COSTS } from "../backtest/fixtures";
import { binanceSpot, raw } from "./fixtures";

const OWNER = "11111111-1111-4111-8111-111111111111";
const NOW = new Date("2026-11-24T10:00:00.000Z");
const HOUR = 3_600_000;

describe("FX pair identity and conventions", () => {
  test("majors, minors and exotics; JPY pip and pipette", () => {
    expect(fxPairSpec("EURUSD")).toMatchObject({
      class: "major",
      display: "EUR/USD",
      priceDecimals: 5,
    });
    expect(raw(fxPairSpec("EURUSD").pipSize)).toBe("0.0001");
    expect(raw(fxPairSpec("EURUSD").pipetteSize)).toBe("0.00001");
    expect(fxPairSpec("EURGBP").class).toBe("minor");
    expect(fxPairSpec("USDZAR").class).toBe("exotic");
    const jpy = fxPairSpec("GBPJPY");
    expect([raw(jpy.pipSize), raw(jpy.pipetteSize), jpy.priceDecimals]).toEqual([
      "0.01",
      "0.001",
      3,
    ]);
  });
  test("provider spellings are not canonical pairs", () => {
    for (const bad of ["EUR/USD", "EURUSD=X", "eurusd", "EUREUR", "XXXUSD", "EURUS"]) {
      expect(() => fxPairSpec(bad)).toThrow();
    }
  });
  test("canonical FX instrument, and invalid venue/product combinations are refused", () => {
    const eur = defineFxInstrument("EURUSD");
    expect(eur.id).toBe("fx_otc:fx_spot:EURUSD");
    expect([eur.settlementAsset, eur.notional, eur.status]).toEqual([
      "USD",
      "price_x_quantity",
      "supported",
    ]);
    const base = { ...eur } as Partial<typeof eur>;
    delete base.id;
    delete base.notional;
    delete base.status;
    expect(() => defineInstrument({ ...(base as InstrumentInput), venue: "binance" })).toThrow(
      /not offered on binance/,
    );
    expect(() => defineInstrument({ ...(base as InstrumentInput), productType: "spot" })).toThrow(
      /not offered on fx_otc/,
    );
  });
  test("provider symbols map only through an explicit table (no Yahoo, no guessing)", () => {
    expect(resolveProviderSymbol("market_history", "EURUSD")).toBe("EURUSD");
    expect(() => resolveProviderSymbol("market_history", "EUR/USD")).toThrow(UnknownSymbol);
    expect(() => resolveProviderSymbol("yahoo_chart", "EURUSD=X")).toThrow(UnknownSymbol);
  });
});

describe("FX session calendar (Fri 17:00 → Sun 17:00 America/New_York, DST-aware)", () => {
  test("winter (EST): closes at 22:00 UTC Friday", () => {
    expect(isFxMarketClosed(Date.UTC(2026, 0, 9, 21, 59))).toBe(false);
    expect(isFxMarketClosed(Date.UTC(2026, 0, 9, 22, 0))).toBe(true);
    expect(isFxMarketClosed(Date.UTC(2026, 0, 11, 21, 59))).toBe(true);
    expect(isFxMarketClosed(Date.UTC(2026, 0, 11, 22, 0))).toBe(false);
  });
  test("summer (EDT): closes at 21:00 UTC Friday", () => {
    expect(isFxMarketClosed(Date.UTC(2026, 6, 10, 20, 59))).toBe(false);
    expect(isFxMarketClosed(Date.UTC(2026, 6, 10, 21, 0))).toBe(true);
    expect(isFxMarketClosed(Date.UTC(2026, 6, 12, 20, 59))).toBe(true);
    expect(isFxMarketClosed(Date.UTC(2026, 6, 12, 21, 0))).toBe(false);
  });
  test("Saturday is closed; midweek is open", () => {
    expect(isFxMarketClosed(Date.UTC(2026, 6, 11, 12))).toBe(true);
    expect(isFxMarketClosed(Date.UTC(2026, 6, 15, 3))).toBe(false);
  });
  test("weekend gaps are expected closures; midweek gaps are genuine; crypto gaps always genuine", () => {
    const sat = Date.UTC(2026, 6, 11, 12);
    const wed = Date.UTC(2026, 6, 15, 3);
    expect(classifyGaps([sat, wed], "fx_spot")).toEqual({ expectedClosure: [sat], genuine: [wed] });
    expect(classifyGaps([sat, wed], "spot")).toEqual({ expectedClosure: [], genuine: [sat, wed] });
  });
});

/** Hourly synthetic EURUSD-like bars over `weeks`, omitting the weekly closure, minus `drop`. */
function fxCsv(
  opts: { weeks?: number; drop?: number[]; header?: string; seed?: number; start?: number } = {},
) {
  const start = opts.start ?? Date.UTC(2026, 6, 6); // Monday
  const end = start + (opts.weeks ?? 2) * 7 * 24 * HOUR;
  let price = 1.1;
  let s = opts.seed ?? 1;
  const rand = () => (s = (s * 16807) % 2147483647) / 2147483647;
  const rows: string[] = [];
  for (let t = start; t < end; t += HOUR) {
    if (isFxMarketClosed(t) || opts.drop?.includes(t)) continue;
    const open = price;
    price = Math.max(0.5, price * (1 + (rand() - 0.5) * 0.004));
    const hi = Math.max(open, price) + 0.0003;
    const lo = Math.min(open, price) - 0.0003;
    rows.push(
      [
        t,
        open.toFixed(5),
        hi.toFixed(5),
        lo.toFixed(5),
        price.toFixed(5),
        (100 + rand() * 50).toFixed(2),
      ].join(","),
    );
  }
  return `${opts.header ?? "timestamp,open,high,low,close,volume"}\n${rows.join("\n")}\n`;
}

const bytes = (text: string) => {
  const e = new TextEncoder().encode(text);
  return e.buffer.slice(e.byteOffset, e.byteOffset + e.byteLength) as ArrayBuffer;
};

function fxInput(text: string, over: Partial<LocalImportInput> = {}): LocalImportInput {
  return {
    bytes: bytes(text),
    fileName: "eurusd-bid.csv",
    format: "ohlcv_csv_v1",
    userId: OWNER,
    instrument: defineFxInstrument("EURUSD"),
    intervalMs: HOUR,
    timestampFormat: "unix_ms",
    volumeSemantics: "quoted_size",
    priceSide: "bid",
    receiveTimeMs: NOW.getTime(),
    attestation: {
      id: "att-fx-1",
      sourceName: "My own FX export",
      basis: "owned",
      acknowledgedAt: NOW.toISOString(),
      statementVersion: "local-personal-data-v1",
      acknowledged: true,
    },
    ...over,
  };
}

describe("FX import semantics", () => {
  test("bid prices and quoted size are preserved as such; traded volume is never invented", async () => {
    const r = await importUserSuppliedFile(fxInput(fxCsv()));
    expect(r.rejected).toEqual([]);
    expect(r.priceSide).toBe("bid");
    const e = r.events[0];
    expect([e?.priceSide, e?.volumeSemantics, e?.baseVolume]).toEqual(["bid", "quoted_size", null]);
    expect(e?.quoteVolume).not.toBeNull();
    expect(r.bridge.volumeIsTraded).toBe(false);
  });
  test("weekend closure is an expected gap, not a defect; a midweek hole is genuine", async () => {
    const clean = await importUserSuppliedFile(fxInput(fxCsv()));
    expect(clean.gapClassification.genuine).toEqual([]);
    expect(clean.gapClassification.expectedClosure.length).toBeGreaterThan(0);
    const hole = Date.UTC(2026, 6, 8, 10); // Wednesday 10:00 UTC
    const holed = await importUserSuppliedFile(fxInput(fxCsv({ drop: [hole] })));
    expect(holed.gapClassification.genuine).toEqual([hole]);
  });
  test("tick volume is kept as tick volume; 'none' keeps every volume field null", async () => {
    const tick = await importUserSuppliedFile(
      fxInput(fxCsv({ header: "timestamp,open,high,low,close,tick_volume" }), {
        volumeSemantics: "tick_volume",
      }),
    );
    const t = tick.events[0];
    expect([t?.baseVolume, t?.quoteVolume]).toEqual([null, null]);
    expect(t?.tickVolume).not.toBeNull();
    const none = await importUserSuppliedFile(
      fxInput(fxCsv({ header: "timestamp,open,high,low,close,ignored" }), {
        volumeSemantics: "none",
      }),
    );
    const n = none.events[0];
    expect([n?.baseVolume, n?.quoteVolume, n?.tickVolume ?? null]).toEqual([null, null, null]);
  });
  test("market rules: FX needs bid/ask/mid and no traded volume; crypto bars are trades", async () => {
    await expect(
      importUserSuppliedFile(fxInput(fxCsv(), { volumeSemantics: "traded" })),
    ).rejects.toThrow(/no traded volume/);
    const noSide = fxInput(fxCsv());
    delete noSide.priceSide;
    await expect(importUserSuppliedFile(noSide)).rejects.toThrow(/bid, ask or mid/);
    await expect(importUserSuppliedFile(fxInput(fxCsv(), { priceSide: "trade" }))).rejects.toThrow(
      /no consolidated trade/,
    );
    await expect(
      importUserSuppliedFile(
        fxInput(fxCsv(), { instrument: binanceSpot, priceSide: "bid", volumeSemantics: "traded" }),
      ),
    ).rejects.toThrow(/exchange trade prices/);
  });
  test("a UTF-8 byte-order mark before the header is accepted (regression)", async () => {
    const r = await importUserSuppliedFile(fxInput(String.fromCharCode(0xfeff) + fxCsv()));
    expect(r.events.length).toBeGreaterThan(0);
  });
  test("progress is reported and an aborted import stops before anything is saved", async () => {
    const seen: number[] = [];
    await importUserSuppliedFile(
      fxInput(fxCsv({ weeks: 6 }), { onProgress: (done) => seen.push(done) }),
    );
    expect(seen.length).toBeGreaterThan(1);
    const ctl = new AbortController();
    ctl.abort();
    await expect(importUserSuppliedFile(fxInput(fxCsv(), { signal: ctl.signal }))).rejects.toThrow(
      /cancelled/,
    );
  });
  test("saving the exact same file twice is refused, not duplicated", async () => {
    const r = await importUserSuppliedFile(fxInput(fxCsv()));
    const store = new MemoryLocalSeriesStore();
    await saveLocalSeries(localRecordFromImport(r, OWNER, "fx-1"), store, NOW);
    await expect(
      saveLocalSeries(localRecordFromImport(r, OWNER, "fx-2"), store, NOW),
    ).rejects.toThrow(LocalStoreError);
    expect(await store.list(OWNER)).toHaveLength(1);
  });
});

async function storedFx(
  pair = "EURUSD",
  volumeSemantics: LocalImportInput["volumeSemantics"] = "quoted_size",
) {
  const r = await importUserSuppliedFile(
    fxInput(fxCsv({ weeks: 4 }), { instrument: defineFxInstrument(pair), volumeSemantics }),
  );
  const store = new MemoryLocalSeriesStore();
  await saveLocalSeries(localRecordFromImport(r, OWNER, "fx-ds"), store, NOW);
  return store;
}

const run = (store: MemoryLocalSeriesStore, strategy = longStrategy([crossUp(1.1)])) =>
  runPersonalDatasetBacktest({
    datasetId: "fx-ds",
    ownerUserId: OWNER,
    store,
    strategy,
    initialCapital: 10_000,
    riskPerTradePct: 1,
    now: NOW,
  });

describe("FX backtests through the unchanged engine", () => {
  test("records market, price side, closures and the FX cost model actually applied", async () => {
    const out = await run(await storedFx());
    const p = out.provenance;
    expect([p.market, p.priceSide, p.volumeIsTraded, p.genuineGaps]).toEqual([
      "fx",
      "bid",
      false,
      0,
    ]);
    expect(p.expectedClosureGaps).toBeGreaterThan(0);
    expect(p.executionAssumptions).toMatchObject({
      assetClass: "forex",
      pipSize: 0.0001,
      precision: 5,
    });
    expect(p.executionAssumptions.notModelled.join(" ")).toMatch(/swap/);
    expect(p.executionAssumptions.notModelled.join(" ")).toMatch(/bid-side/);
    expect(p.engineVersion).toBeTruthy();
    expect(out.result.bars.length).toBe(p.bars);
  });
  test("JPY pairs use the 0.01 pip convention in the engine", async () => {
    const out = await run(await storedFx("USDJPY"));
    expect(out.provenance.executionAssumptions).toMatchObject({
      assetClass: "forex-jpy",
      pipSize: 0.01,
    });
  });
  test("a cost override is what gets recorded (no hidden defaults)", async () => {
    const out = await runPersonalDatasetBacktest({
      datasetId: "fx-ds",
      ownerUserId: OWNER,
      store: await storedFx(),
      strategy: longStrategy([crossUp(1.1)]),
      initialCapital: 10_000,
      riskPerTradePct: 1,
      costs: NO_COSTS,
      now: NOW,
    });
    expect(out.provenance.executionAssumptions).toMatchObject({
      spread: 0,
      slippage: 0,
      commissionRate: 0,
    });
  });
  test("a volume-based strategy is refused on data without traded volume", async () => {
    const volumeRule = { ...crossUp(1.1), id: "vol", subject: "Volume", value: "100" };
    const strategy = longStrategy([volumeRule]);
    expect(strategyUsesVolume(strategy)).toBe(true);
    await expect(run(await storedFx(), strategy)).rejects.toThrow(PersonalBacktestError);
  });
  test("property: across seeds, an FX re-run is deterministic and closures are never genuine gaps", async () => {
    for (let seed = 1; seed <= 12; seed += 1) {
      const r = await importUserSuppliedFile(fxInput(fxCsv({ seed, weeks: 2 })));
      expect(r.gapClassification.genuine).toEqual([]);
      const store = new MemoryLocalSeriesStore();
      await saveLocalSeries(localRecordFromImport(r, OWNER, "fx-ds"), store, NOW);
      const a = await run(store);
      const b = await run(store);
      expect(b.provenance.inputDigest).toBe(a.provenance.inputDigest);
      expect(b.result.trades).toEqual(a.result.trades);
    }
  });
});
