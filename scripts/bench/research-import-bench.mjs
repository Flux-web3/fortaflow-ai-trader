#!/usr/bin/env node
/**
 * Streaming-import / range-read / backtest benchmark in REAL Chromium with REAL IndexedDB.
 *
 * The page loads the actual library modules through the vite dev server (no UI, no auth:
 * the store is exercised directly with a synthetic owner id). Each size runs in a fresh
 * browser context so storage and heap start clean. Heap is sampled every 100 ms via CDP
 * (Runtime.getHeapUsage) during import/read/backtest only (file generation happens first,
 * then a GC); it is the page's JS heap, which includes the synthetic File's backing store.
 *
 * Usage: (vite dev on :4319, any env) node scripts/bench/research-import-bench.mjs <outDir> [sizes]
 * Rows are synthetic and high-entropy (random prices), 1-minute bars.
 */
import { createRequire } from "node:module";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const require = createRequire(import.meta.url);
const { chromium } = require("playwright");
const OUT = process.argv[2] ?? "bench-out";
const SIZES = (process.argv[3] ?? "10000,100000,250000,500000,1000000,2000000")
  .split(",")
  .map(Number);
const APP = process.env.E2E_APP_URL ?? "http://127.0.0.1:4319";
mkdirSync(OUT, { recursive: true });

const browser = await chromium.launch();
const results = [];
for (const rows of SIZES) {
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  await page.goto(`${APP}/login`, { waitUntil: "domcontentloaded" });
  const cdp = await ctx.newCDPSession(page);
  let peak = 0;
  const sample = setInterval(async () => {
    try {
      const { usedSize } = await cdp.send("Runtime.getHeapUsage");
      peak = Math.max(peak, usedSize);
    } catch {}
  }, 100);
  await page.evaluate(async (n) => {
    const parts = ["timestamp,open,high,low,close,volume\n"];
    const t0 = Date.UTC(2020, 0, 1);
    let p = 100;
    for (let i = 0; i < n; i += 1) {
      const o = p;
      p = Math.max(1, p * (1 + (Math.random() - 0.5) / 100));
      const h = Math.max(o, p) * (1 + Math.random() / 1000);
      const l = Math.min(o, p) * (1 - Math.random() / 1000);
      parts.push(
        `${t0 + i * 60000},${o.toFixed(6)},${h.toFixed(6)},${l.toFixed(6)},${p.toFixed(6)},${(Math.random() * 1000).toFixed(4)}\n`,
      );
    }
    window.__benchFile = new File(parts, "bench.csv", { type: "text/csv" });
  }, rows);
  await cdp.send("HeapProfiler.enable");
  await cdp.send("HeapProfiler.collectGarbage");
  peak = 0;
  const r = await page
    .evaluate(async (n) => {
      const si = await import("/src/lib/vie/streamingImport.ts");
      const rs = await import("/src/lib/vie/researchStore.ts");
      const pb = await import("/src/lib/vie/personalBacktest.ts");
      const ui = await import("/src/lib/vie/userInstrument.ts");
      const fx = await import("/tests/backtest/fixtures.ts");
      const file = window.__benchFile;
      const store = new rs.ResearchStore();
      const owner = "bench-owner";
      const est0 = await store.estimate();
      const instrument = ui.declaredInstrument({
        venue: "binance",
        productType: "spot",
        symbol: "BTCUSDT",
        baseAsset: "BTC",
        quoteAsset: "USDT",
      });
      const t1 = performance.now();
      const staged = await si.stageStreamingImport({
        source: si.blobByteSource(file),
        store,
        datasetId: crypto.randomUUID(),
        sessionId: crypto.randomUUID(),
        fileName: "bench.csv",
        format: "ohlcv_csv_v1",
        userId: owner,
        instrument,
        intervalMs: 60_000,
        timestampFormat: "unix_ms",
        volumeSemantics: "traded",
        attestation: {
          id: "bench",
          sourceName: "bench",
          basis: "owned",
          acknowledgedAt: new Date().toISOString(),
          statementVersion: "local-personal-data-v1",
          acknowledged: true,
        },
      });
      const t2 = performance.now();
      const rec = await staged.commit();
      const t3 = performance.now();
      let read = 0;
      for await (const batch of store.readRange(rec.id, owner)) read += batch.length;
      const t4 = performance.now();
      let backtest = null;
      if (n <= pb.MAX_BACKTEST_BARS) {
        const out = await pb.runResearchDatasetBacktest({
          datasetId: rec.id,
          ownerUserId: owner,
          store,
          strategy: fx.longStrategy([fx.crossUp(100)]),
          initialCapital: 10_000,
          riskPerTradePct: 1,
        });
        backtest = {
          ms: Math.round(performance.now() - t4),
          bars: out.provenance.bars,
          trades: out.result.trades.length,
        };
      }
      const est1 = await store.estimate();
      return {
        rows: n,
        fileMB: +(file.size / 1e6).toFixed(1),
        stageMs: Math.round(t2 - t1),
        commitMs: Math.round(t3 - t2),
        rowsPerSec: Math.round(n / ((t2 - t1) / 1000)),
        fullReadMs: Math.round(t4 - t3),
        readRows: read,
        backtest,
        storedMB: est0 && est1 ? +((est1.usage - est0.usage) / 1e6).toFixed(1) : null,
      };
    }, rows)
    .catch((e) => ({ rows, error: String(e?.message ?? e).slice(0, 300) }));
  clearInterval(sample);
  r.peakHeapMB = +(peak / 1e6).toFixed(0);
  console.log(JSON.stringify(r));
  results.push(r);
  await ctx.close();
}
const summary = {
  browser: `Chromium ${browser.version()} (headless, Playwright)`,
  machine: `${process.platform} ${process.arch}, node ${process.version}`,
  note: "storedMB from navigator.storage.estimate(); Chromium updates it lazily and compresses values, so it can under-report.",
  ranAt: new Date().toISOString(),
  results,
};
await browser.close();
writeFileSync(join(OUT, "bench.json"), JSON.stringify(summary, null, 2));
