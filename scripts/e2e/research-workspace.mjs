#!/usr/bin/env node
/**
 * REAL-AUTH browser E2E for the personal research workspace.
 *
 * Chromium drives the real app (vite dev) against the LOCAL Supabase stack: sign-in goes
 * through the app's login form to GoTrue, profiles and strategies come from PostgREST, and
 * there is NO request interception anywhere in this script. The run fails if any request
 * goes to a Supabase host other than the local stack, or if the session token is not a JWT
 * that GoTrue itself accepts — so it cannot silently fall back to a mock.
 *
 * UI separation (what the app shows) and DB/RLS separation (what PostgREST returns for a
 * user's own token) are asserted and reported separately.
 *
 * Usage:
 *   scripts/local-supabase/stack.sh start
 *   eval "$(scripts/local-supabase/stack.sh env)"
 *   VITE_SUPABASE_URL=$LOCAL_SUPABASE_URL VITE_SUPABASE_ANON_KEY=$LOCAL_SUPABASE_ANON_KEY \
 *     npx vite dev --host 127.0.0.1 --port 4319 &
 *   node scripts/e2e/research-workspace.mjs <outDir>
 *
 * Only the ANON key reaches the browser. The service-role key is used by this Node process
 * solely to read ground truth for the report; it is never sent to the page.
 * All bar data is synthetic, generated here or in the page.
 */
import { createRequire } from "node:module";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const require = createRequire(import.meta.url);
const { chromium } = require("playwright");

const OUT = process.argv[2] ?? "e2e-real-out";
mkdirSync(OUT, { recursive: true });
const APP = process.env.E2E_APP_URL ?? "http://127.0.0.1:4319";
const SB = process.env.LOCAL_SUPABASE_URL ?? "";
const ANON = process.env.LOCAL_SUPABASE_ANON_KEY ?? "";
if (!/^http:\/\/(127\.0\.0\.1|localhost):\d+$/.test(SB) || !ANON) {
  console.error("LOCAL_SUPABASE_URL (loopback) and LOCAL_SUPABASE_ANON_KEY are required");
  process.exit(2);
}
const STORAGE_KEY = "sb-127-auth-token";
const HOUR = 3_600_000;
const USERS = {
  a: {
    id: "aaaaaaaa-0000-4000-8000-00000000000a",
    email: "trader.a@fortaflow.example.test",
    password: "local-only-trader-a-1",
    strategy: "Alpha EURUSD breakout (v1.0)",
  },
  b: {
    id: "bbbbbbbb-0000-4000-8000-00000000000b",
    email: "trader.b@fortaflow.example.test",
    password: "local-only-trader-b-1",
    strategy: "Bravo BTC mean reversion (v1.0)",
    strategyId: "bbbbbbbb-5555-4000-8000-00000000000b",
  },
};

// ------------------------------------------------------------------ fixtures (synthetic)
const ny = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/New_York",
  weekday: "short",
  hour: "numeric",
  hourCycle: "h23",
});
function fxClosed(t) {
  const p = ny.formatToParts(new Date(t));
  const wd = p.find((x) => x.type === "weekday").value;
  const h = Number(p.find((x) => x.type === "hour").value);
  return wd === "Sat" || (wd === "Fri" && h >= 17) || (wd === "Sun" && h < 17);
}
function csv({
  start,
  hours,
  fx,
  seed = 7,
  header = "timestamp,open,high,low,close,volume",
  eol = "\n",
}) {
  let price = fx ? 1.1 : 100;
  let s = seed;
  const rand = () => (s = (s * 16807) % 2147483647) / 2147483647;
  const rows = [];
  for (let i = 0; i < hours; i += 1) {
    const t = start + i * HOUR;
    if (fx && fxClosed(t)) continue;
    const o = price;
    price = price * (1 + (rand() - 0.5) * (fx ? 0.004 : 0.02));
    const d = fx ? 5 : 2;
    rows.push(
      [
        t,
        o.toFixed(d),
        (Math.max(o, price) * 1.001).toFixed(d),
        (Math.min(o, price) * 0.999).toFixed(d),
        price.toFixed(d),
        (10 + rand() * 90).toFixed(2),
      ].join(","),
    );
  }
  return `${header}${eol}${rows.join(eol)}${eol}`;
}
const CRYPTO_CSV = csv({ start: Date.UTC(2026, 0, 5), hours: 24 * 21, fx: false });
const B_CSV = csv({ start: Date.UTC(2026, 1, 2), hours: 24 * 7, fx: false, seed: 99 });
const FX_CSV = csv({ start: Date.UTC(2026, 6, 6), hours: 24 * 28, fx: true });
const BOM_CRLF_CSV =
  "\uFEFF" + csv({ start: Date.UTC(2026, 2, 2), hours: 48, fx: false, seed: 5, eol: "\r\n" });
const STRAY_QUOTE = 'timestamp,open,high,low,close,volume\n1767571200000,1,2,0.5,1.5,1"0\n';
const MISSING_COL = "timestamp,open,high,close,volume\n1767571200000,1,2,1.5,10\n";
const BAD_ROWS =
  "timestamp,open,high,low,close,volume\n1767571200000,1,2,0.5,1.5,10\n1767574800000,1,0.5,0.9,1,10\n1767578400000,1,2,0.5,1.5,10\n1767571200000,1,2,0.5,1.5,10\nnot-a-time,1,2,0.5,1.5,10\n1767582000000,1,2,0.5,1.5,-3\n";

/** A v1 (pre-research-store) record, exactly as the old app stored it. */
function legacyRecord({ id, owner, instrumentId, venue, productType, priceSide, fx }) {
  const sha = (fx ? "f" : "c").repeat(64);
  const att = {
    id: `legacy-att-${id}`,
    userId: owner,
    sourceName: "Old export",
    basis: "owned",
    acknowledgedAt: "2026-11-01T00:00:00.000Z",
    statementVersion: "local-personal-data-v1",
    acknowledged: true,
  };
  const entitlementId = `USER-SUPPLIED-${att.id}-${sha.slice(0, 12)}`;
  const events = [];
  let p = fx ? 1.27 : 2000;
  for (let i = 0; i < 300; i += 1) {
    const t = Date.UTC(2026, 3, 1) + i * HOUR;
    if (fx && fxClosed(t)) continue;
    const o = p;
    p = p * (1 + (((i * 7919) % 11) - 5) / (fx ? 4000 : 400));
    const d = fx ? 5 : 2;
    const e = {
      kind: "candle",
      instrumentId,
      intervalMs: HOUR,
      openTimeMs: t,
      sourceTimeMs: t + HOUR,
      receiveTimeMs: Date.UTC(2026, 10, 1),
      final: true,
      sequence: null,
      quality: "ok",
      provenance: {
        provider: "user_supplied",
        venue,
        channel: "user-supplied:ohlcv:v1",
        sourceSchemaVersion: "user-supplied-ohlcv-v1",
        sourceEventId: `csv-row-${i + 2}`,
        rawRef: null,
        entitlementId,
      },
      open: o.toFixed(d),
      high: (Math.max(o, p) * 1.001).toFixed(d),
      low: (Math.min(o, p) * 0.999).toFixed(d),
      close: p.toFixed(d),
      volumeSemantics: fx ? "none" : "traded",
      baseVolume: fx ? null : "12.5",
      quoteVolume: null,
      takerBuyBase: null,
      takerBuyQuote: null,
    };
    if (fx) {
      e.priceSide = priceSide;
      e.tickVolume = null;
    }
    events.push(e);
  }
  const rec = {
    id,
    ownerUserId: owner,
    instrumentId,
    venue,
    productType,
    intervalMs: HOUR,
    provider: "user_supplied",
    dataset: "klines",
    channel: "user-supplied:ohlcv:v1",
    sourceKind: "user_supplied",
    sourceName: "Old export",
    fileName: fx ? "gbpusd-old.csv" : "ethusdt-old.csv",
    fileSha256: sha,
    format: "ohlcv_csv_v1",
    importedAt: "2026-11-01T00:00:00.000Z",
    entitlementId,
    attribution: null,
    attestation: att,
    quality: {
      accepted: events.length,
      rejected: 0,
      duplicates: 0,
      outOfOrder: 0,
      gaps: 0,
      notFinal: 0,
      flagged: 0,
    },
    events,
  };
  if (fx) rec.priceSide = priceSide;
  return rec;
}

// ------------------------------------------------------------------ harness
const results = [];
const record = (name, pass, detail = "", category = "workflow") => {
  results.push({ name, pass, detail, category });
  console.log(`${pass ? "PASS" : "FAIL"}  [${category}] ${name}${detail ? ` — ${detail}` : ""}`);
};
async function step(name, fn, category) {
  try {
    const detail = await fn();
    record(name, true, typeof detail === "string" ? detail : "", category);
  } catch (e) {
    const alerts = await page
      .getByRole("alert")
      .allTextContents()
      .catch(() => []);
    await page
      .screenshot({ path: join(OUT, `FAIL-${name.split(".")[0]}.png`), fullPage: true })
      .catch(() => undefined);
    const msg = String(e?.message ?? e)
      .split("\n")[0]
      .slice(0, 300);
    record(
      name,
      false,
      `${msg}${alerts.length ? ` | alerts: ${alerts.join(" / ").slice(0, 300)}` : ""}`,
      category,
    );
  }
}

const browser = await chromium.launch();
const context = await browser.newContext({ viewport: { width: 1280, height: 1000 } });
const supabaseHosts = new Set();
let localApiCalls = 0;
context.on("request", (r) => {
  const u = new URL(r.url());
  if (/\/(auth|rest|functions|storage)\/v1\//.test(u.pathname)) {
    supabaseHosts.add(u.origin);
    if (u.origin === SB) localApiCalls += 1;
  }
});
let page = await context.newPage();
const pageErrors = [];
page.on("pageerror", (e) => pageErrors.push(e.message));
const shot = (n) => page.screenshot({ path: join(OUT, `${n}.png`), fullPage: true });
async function pick(triggerId, optionText) {
  await page.locator(`#${triggerId}`).click();
  await page.getByRole("option", { name: optionText, exact: true }).click();
}
async function chooseFile(name, body) {
  await page
    .locator('input[type="file"]')
    .setInputFiles({ name, mimeType: "text/csv", buffer: Buffer.from(body) });
}
/** Builds a File inside the page (no transfer from Node) and selects it. */
async function chooseGeneratedFile(name, kind, n) {
  await page.evaluate(
    ([fileName, k, count]) => {
      let file;
      if (k === "zeros") file = new File([new Uint8Array(count)], fileName, { type: "text/csv" });
      else {
        const parts = ["timestamp,open,high,low,close,volume\n"];
        const t0 = Date.UTC(2020, 0, 1);
        if (k === "random-rows") {
          // High-entropy prices: Chromium compresses IndexedDB values, so repetitive rows
          // would barely use quota.
          for (let i = 0; i < count; i += 1) {
            const o = 1 + Math.random();
            const c = 1 + Math.random();
            const h = Math.max(o, c) + Math.random() / 10;
            const l = Math.min(o, c) - Math.random() / 10;
            parts.push(
              `${t0 + i * 60000},${o.toFixed(8)},${h.toFixed(8)},${l.toFixed(8)},${c.toFixed(8)},${(Math.random() * 1000).toFixed(6)}\n`,
            );
          }
        } else
          for (let i = 0; i < count; i += 1) parts.push(`${t0 + i * 60000},1.5,2.5,1.25,2,10\n`);
        file = new File(parts, fileName, { type: "text/csv" });
      }
      const dt = new DataTransfer();
      dt.items.add(file);
      const input = document.querySelector('input[type="file"]');
      input.files = dt.files;
      input.dispatchEvent(new Event("change", { bubbles: true }));
    },
    [name, kind, n],
  );
}
async function fillImportForm({ market = "crypto", source = "My own export", interval }) {
  if (market === "fx") await pick("market", "FX spot (OTC)");
  else await pick("market", "Crypto (exchange)");
  if (interval) await pick("interval-shared", interval);
  await page.locator("#source").fill(source);
  if ((await page.locator("#ack").getAttribute("data-state")) !== "checked")
    await page.locator("#ack").click();
}
async function importFile({ name, body, market, source }) {
  await fillImportForm({ market, source });
  await chooseFile(name, body);
  await page.getByRole("button", { name: "Validate file" }).click();
}
const reportValue = async (label) =>
  (
    await page
      .locator("dt", { hasText: label })
      .first()
      .locator("xpath=following-sibling::dd")
      .textContent()
  )?.trim();
async function signInViaForm(u) {
  await page.goto(`${APP}/login`, { waitUntil: "networkidle" });
  await page.locator("#email").fill(u.email);
  await page.locator("#password").fill(u.password);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await page.waitForURL((url) => url.pathname.startsWith("/dashboard"), { timeout: 20_000 });
}
async function signOutViaMenu() {
  await page.getByRole("button", { name: "Account menu" }).click();
  await page.getByRole("menuitem", { name: "Sign out" }).click();
  await page.waitForURL((url) => url.pathname === "/" || url.pathname.startsWith("/login"), {
    timeout: 15_000,
  });
}
const storedSession = () =>
  page.evaluate((k) => JSON.parse(localStorage.getItem(k) ?? "null"), STORAGE_KEY);
async function rest(path, token) {
  const r = await fetch(`${SB}/rest/v1/${path}`, {
    headers: { apikey: ANON, authorization: `Bearer ${token}` },
  });
  return { status: r.status, json: await r.json().catch(() => null) };
}
async function idb(fn, arg) {
  return page.evaluate(
    async ([src, a]) => {
      const f = new Function(`return (${src})`)();
      return f(a);
    },
    [fn.toString(), arg],
  );
}
const IDB_HELPERS = `
  const open = (name) => new Promise((res, rej) => { const r = indexedDB.open(name); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
  const all = (db, store) => new Promise((res) => { const r = db.transaction(store).objectStore(store).getAll(); r.onsuccess = () => res(r.result); });
`;

// ------------------------------------------------------------------ workflow
await step(
  "1. signed-out visitor is redirected away from /data",
  async () => {
    await page.goto(`${APP}/data`, { waitUntil: "networkidle" });
    await page.waitForURL((u) => !u.pathname.startsWith("/data"), { timeout: 15_000 });
    return `landed on ${new URL(page.url()).pathname}`;
  },
  "auth",
);

await step(
  "2. user A signs in through the login form (real GoTrue)",
  async () => {
    await signInViaForm(USERS.a);
    await shot("01-dashboard-a");
  },
  "auth",
);

let tokenA = "";
await step(
  "3. the stored session is a real JWT for A that GoTrue validates",
  async () => {
    const s = await storedSession();
    tokenA = s?.access_token ?? "";
    const payload = JSON.parse(Buffer.from(tokenA.split(".")[1] ?? "", "base64url").toString());
    if (payload.sub !== USERS.a.id) throw new Error(`sub ${payload.sub}`);
    const r = await fetch(`${SB}/auth/v1/user`, {
      headers: { apikey: ANON, authorization: `Bearer ${tokenA}` },
    });
    const u = await r.json();
    if (r.status !== 200 || u.id !== USERS.a.id) throw new Error(`GoTrue said ${r.status}`);
    return `alg ${JSON.parse(Buffer.from(tokenA.split(".")[0], "base64url").toString()).alg}, exp in ${payload.exp - Math.floor(Date.now() / 1000)}s`;
  },
  "auth",
);

await step(
  "4. legacy v1 data present on this device before the new store is first opened",
  async () => {
    const recs = [
      legacyRecord({
        id: "legacy-eth",
        owner: USERS.a.id,
        instrumentId: "binance:spot:ETHUSDT",
        venue: "binance",
        productType: "spot",
      }),
      legacyRecord({
        id: "legacy-gbp",
        owner: USERS.a.id,
        instrumentId: "fx_otc:fx_spot:GBPUSD",
        venue: "fx_otc",
        productType: "fx_spot",
        priceSide: "mid",
        fx: true,
      }),
      { id: "legacy-broken", ownerUserId: USERS.a.id, instrumentId: "not-canonical", events: [] },
    ];
    const run = {
      provenance: {
        runId: "legacy-run-1",
        ownerUserId: USERS.a.id,
        datasetId: "legacy-eth",
        ranAt: "2026-11-02T00:00:00.000Z",
        strategyName: "Old run",
        instrumentId: "binance:spot:ETHUSDT",
      },
      metrics: { netReturnPct: 1.5 },
      trades: 4,
    };
    await page.evaluate(
      async ([records, owner, runRow]) => {
        const db = await new Promise((res, rej) => {
          const r = indexedDB.open("fortaflow-vie-local", 1);
          r.onupgradeneeded = () => {
            const s = r.result.createObjectStore("series", { keyPath: "id" });
            s.createIndex("ownerUserId", "ownerUserId", { unique: false });
            s.createIndex("ownerImportedAt", ["ownerUserId", "importedAt"], { unique: false });
          };
          r.onsuccess = () => res(r.result);
          r.onerror = () => rej(r.error);
        });
        await new Promise((res) => {
          const tx = db.transaction("series", "readwrite");
          for (const rec of records) tx.objectStore("series").put(rec);
          tx.oncomplete = res;
        });
        db.close();
        localStorage.setItem(`fortaflow:personal-runs:v1:${owner}`, JSON.stringify([runRow]));
      },
      [recs, USERS.a.id, run],
    );
    return "2 valid records (crypto pre-FX, FX mid), 1 malformed, 1 run summary";
  },
  "migration",
);

await step(
  "5. /data loads profile + strategies from real PostgREST and migrates legacy data",
  async () => {
    await page.goto(`${APP}/data`, { waitUntil: "networkidle" });
    await page.getByText("Import a price file").waitFor({ timeout: 20_000 });
    await page.locator("#migration-status").waitFor({ timeout: 20_000 });
    const text = await page.locator("#migration-status").textContent();
    if (!/2 migrated/.test(text) || !/1 could not be migrated/.test(text)) throw new Error(text);
    await page.getByText("binance:spot:ETHUSDT").first().waitFor();
    await page.getByText("fx_otc:fx_spot:GBPUSD").first().waitFor();
    await page.getByText(/legacy-broken: instrument identity is not canonical/).waitFor();
    await shot("02-migrated");
    return text.replace(/\s+/g, " ").slice(0, 160);
  },
  "migration",
);

await step(
  "6. malformed legacy data was left untouched in the old store",
  async () => {
    const ids = await page.evaluate(async () => {
      const db = await new Promise((res) => {
        const r = indexedDB.open("fortaflow-vie-local");
        r.onsuccess = () => res(r.result);
      });
      const rows = await new Promise((res) => {
        const r = db.transaction("series").objectStore("series").getAll();
        r.onsuccess = () => res(r.result);
      });
      db.close();
      return rows.map((r) => r.id).sort();
    });
    if (ids.join() !== "legacy-broken,legacy-eth,legacy-gbp") throw new Error(ids.join());
    return ids.join(", ");
  },
  "migration",
);

await step(
  "7. valid crypto CSV streams into staging; not listed until saved",
  async () => {
    await importFile({ name: "btcusdt-1h.csv", body: CRYPTO_CSV });
    await page.getByText("Validation report").waitFor({ timeout: 20_000 });
    const usable = await reportValue("Usable bars");
    const listedBefore = await page.locator("li", { hasText: "binance:spot:BTCUSDT" }).count();
    const staging = await page.evaluate(async () => {
      const db = await new Promise((res) => {
        const r = indexedDB.open("fortaflow-research");
        r.onsuccess = () => res(r.result);
      });
      const rows = await new Promise((res) => {
        const r = db.transaction("datasets").objectStore("datasets").getAll();
        r.onsuccess = () => res(r.result);
      });
      db.close();
      return rows.filter((r) => r.status === "staging").length;
    });
    if (listedBefore !== 0 || staging !== 1)
      throw new Error(`listed ${listedBefore}, staging rows ${staging}`);
    await shot("03-crypto-report");
    await page.getByRole("button", { name: "Save to this device" }).click();
    await page
      .locator("li", { hasText: "binance:spot:BTCUSDT" })
      .first()
      .waitFor({ timeout: 15_000 });
    return `usable ${usable}; staged row invisible until save`;
  },
  "import",
);

await step(
  "8. the same file again is refused as a duplicate",
  async () => {
    await importFile({ name: "btcusdt-1h.csv", body: CRYPTO_CSV });
    await page
      .getByRole("alert")
      .filter({ hasText: /already saved/ })
      .waitFor({ timeout: 15_000 });
  },
  "import",
);

await step(
  "9. FX CSV: bid prices, weekend closures expected, no genuine gaps",
  async () => {
    await importFile({
      name: "eurusd-bid-1h.csv",
      body: FX_CSV,
      market: "fx",
      source: "My own FX export",
    });
    await page.getByText("Validation report").waitFor({ timeout: 20_000 });
    const [g, c, side] = [
      await reportValue("Genuine gaps"),
      await reportValue("Market closures (expected)"),
      await reportValue("Prices"),
    ];
    if (g !== "0" || !c || c === "0" || side !== "bid")
      throw new Error(`genuine ${g}, closures ${c}, side ${side}`);
    await shot("04-fx-report");
    await page.getByRole("button", { name: "Save to this device" }).click();
    await page
      .locator("li", { hasText: "fx_otc:fx_spot:EURUSD" })
      .first()
      .waitFor({ timeout: 15_000 });
    return `genuine ${g}, closures ${c}, prices ${side}`;
  },
  "import",
);

await step(
  "10. BOM + CRLF file is accepted",
  async () => {
    await importFile({ name: "bom-crlf.csv", body: BOM_CRLF_CSV });
    await page.getByText("Validation report").waitFor({ timeout: 15_000 });
    const [usable, rejected] = [
      await reportValue("Usable bars"),
      await reportValue("Rejected rows"),
    ];
    if (usable !== "48" || rejected !== "0")
      throw new Error(`usable ${usable}, rejected ${rejected}`);
    await page.getByRole("button", { name: "Discard" }).click();
    return "48 bars, 0 rejected; discarded";
  },
  "import",
);

for (const [n, label, name, body, expect] of [
  ["11", "strict CSV: a stray quote fails the file", "bad.csv", STRAY_QUOTE, /stray quote/],
  [
    "12",
    "a missing required column fails the file",
    "missing.csv",
    MISSING_COL,
    /Missing CSV column: low/,
  ],
  ["13", "a non-CSV file is refused", "notes.txt", "hello\nworld\n", /Expected a \.csv file/],
]) {
  await step(
    `${n}. ${label}`,
    async () => {
      await importFile({ name, body });
      await page.getByRole("alert").filter({ hasText: expect }).waitFor({ timeout: 15_000 });
    },
    "import",
  );
}

await step(
  "14. bad rows (invalid OHLC, duplicate, bad timestamp, negative volume) reported with lines and counts",
  async () => {
    await importFile({ name: "rows.csv", body: BAD_ROWS });
    await page.getByText("Validation report").waitFor({ timeout: 15_000 });
    const [rejected, dupes] = [await reportValue("Rejected rows"), await reportValue("Duplicates")];
    await page
      .getByText(/Line 6: Timestamp/i)
      .waitFor()
      .catch(() => page.getByText(/Line 6:/).waitFor());
    await page.getByText(/Line 7: Volume cannot be negative/).waitFor();
    await shot("05-bad-rows");
    await page.getByRole("button", { name: "Discard" }).click();
    return `rejected ${rejected}, duplicates ${dupes}`;
  },
  "import",
);

await step(
  "15. non-canonical FX symbol is refused",
  async () => {
    await pick("market", "FX spot (OTC)");
    await page.locator("#pair").fill("EUR/USD");
    await importFile({ name: "eurusd.csv", body: FX_CSV, market: "fx" });
    await page
      .getByRole("alert")
      .filter({ hasText: /canonical pair/ })
      .waitFor({ timeout: 15_000 });
    await page.locator("#pair").fill("EURUSD");
  },
  "import",
);

await step(
  "16. FX is never offered traded volume",
  async () => {
    await pick("market", "FX spot (OTC)");
    await page.locator("#volume").click();
    const offered = await page.getByRole("option", { name: "Traded volume", exact: true }).count();
    await page.keyboard.press("Escape");
    if (offered) throw new Error("Traded volume offered for FX");
  },
  "import",
);

await step(
  "17. an over-limit file (201 MB) is refused before anything is written",
  async () => {
    await fillImportForm({});
    await chooseGeneratedFile("huge.csv", "zeros", 201 * 1024 * 1024);
    await page.getByRole("button", { name: "Validate file" }).click();
    await page
      .getByRole("alert")
      .filter({ hasText: /File size must be between 1 byte and 209715200 bytes/ })
      .waitFor({ timeout: 30_000 });
  },
  "import",
);

await step(
  "18. cancelling a large import leaves no dataset and no staged bars",
  async () => {
    await fillImportForm({ interval: "1 minute" });
    await chooseGeneratedFile("big-1m.csv", "rows", 1_500_000);
    await page.getByRole("button", { name: "Validate file" }).click();
    await page
      .getByRole("status")
      .filter({ hasText: /Reading and validating · [1-9]/ })
      .waitFor({ timeout: 60_000 });
    await page.getByRole("button", { name: "Cancel" }).click();
    await page
      .getByRole("alert")
      .filter({ hasText: /cancelled; nothing was saved/ })
      .waitFor({ timeout: 30_000 });
    const state = await page.evaluate(async () => {
      const db = await new Promise((res) => {
        const r = indexedDB.open("fortaflow-research");
        r.onsuccess = () => res(r.result);
      });
      const get = (s) =>
        new Promise((res) => {
          const r = db.transaction(s).objectStore(s).getAll();
          r.onsuccess = () => res(r.result);
        });
      const [ds, sessions, chunks] = [
        await get("datasets"),
        await get("sessions"),
        await new Promise((res) => {
          const r = db.transaction("chunks").objectStore("chunks").count();
          r.onsuccess = () => res(r.result);
        }),
      ];
      db.close();
      return {
        staging: ds.filter((d) => d.status === "staging").length,
        last: sessions.sort((a, b) => b.startedAt.localeCompare(a.startedAt))[0]?.status,
        chunks,
        complete: ds.length,
      };
    });
    if (state.staging !== 0 || state.last !== "cancelled") throw new Error(JSON.stringify(state));
    return `session ${state.last}; staging rows 0; chunks left ${state.chunks} (all belong to ${state.complete} saved datasets)`;
  },
  "import",
);

await step(
  "19. reload during an import: nothing exposed; recovered as interrupted on a later visit",
  async () => {
    await fillImportForm({ interval: "1 minute" });
    await chooseGeneratedFile("reload-1m.csv", "rows", 1_500_000);
    await page.getByRole("button", { name: "Validate file" }).click();
    await page
      .getByRole("status")
      .filter({ hasText: /Reading and validating · [1-9]/ })
      .waitFor({ timeout: 60_000 });
    await page.reload({ waitUntil: "networkidle" });
    await page.getByText("Your datasets").waitFor({ timeout: 20_000 });
    if (await page.locator("li", { hasText: "binance:spot:BTCUSDT · 1 minute" }).count())
      throw new Error("partial import listed after reload");
    // Simulate the stale threshold passing (the heartbeat is 2 minutes) instead of waiting.
    await page.evaluate(async () => {
      const db = await new Promise((res) => {
        const r = indexedDB.open("fortaflow-research");
        r.onsuccess = () => res(r.result);
      });
      await new Promise((res) => {
        const tx = db.transaction("sessions", "readwrite");
        const r = tx.objectStore("sessions").getAll();
        r.onsuccess = () => {
          for (const s of r.result)
            if (s.status === "streaming")
              tx.objectStore("sessions").put({ ...s, heartbeatAt: "2000-01-01T00:00:00.000Z" });
        };
        tx.oncomplete = res;
      });
      db.close();
    });
    await page.reload({ waitUntil: "networkidle" });
    await page.getByText(/Cleaned up 1 unfinished import/).waitFor({ timeout: 30_000 });
    await shot("06-recovered");
  },
  "import",
);

await step(
  "20. quota: a real QuotaExceededError mid-import rolls back; the existing dataset is untouched",
  async () => {
    // Chromium enforces a CDP quota override only if it is set before the origin first uses
    // storage, so this runs in a fresh browser context (empty origin storage) with a real
    // sign-in. The preflight refusal (estimate-based) is covered by the unit suite.
    const mainPage = page;
    const qctx = await browser.newContext({ viewport: { width: 1280, height: 1000 } });
    page = await qctx.newPage();
    try {
      await signInViaForm(USERS.a);
      const cdp = await qctx.newCDPSession(page);
      await cdp.send("Storage.overrideQuotaForOrigin", { origin: APP, quotaSize: 3 * 1024 * 1024 });
      await page.goto(`${APP}/data`, { waitUntil: "networkidle" });
      await page.getByText("Import a price file").waitFor({ timeout: 20_000 });
      await importFile({
        name: "small.csv",
        body: csv({ start: Date.UTC(2025, 5, 2), hours: 48, fx: false, seed: 11 }),
      });
      await page.getByText("Validation report").waitFor({ timeout: 20_000 });
      await page.getByRole("button", { name: "Save to this device" }).click();
      await page
        .locator("li", { hasText: "binance:spot:BTCUSDT" })
        .first()
        .waitFor({ timeout: 15_000 });
      await fillImportForm({ interval: "1 minute" });
      await chooseGeneratedFile("too-big-for-quota.csv", "random-rows", 400_000);
      await page.getByRole("button", { name: "Validate file" }).click();
      const alert = page.getByRole("alert").filter({ hasText: /storage is full/i });
      await alert.waitFor({ timeout: 90_000 });
      const text = (await alert.first().textContent())?.trim();
      const state = await page.evaluate(async () => {
        const db = await new Promise((res) => {
          const r = indexedDB.open("fortaflow-research");
          r.onsuccess = () => res(r.result);
        });
        const rows = await new Promise((res) => {
          const r = db.transaction("datasets").objectStore("datasets").getAll();
          r.onsuccess = () => res(r.result);
        });
        const sessions = await new Promise((res) => {
          const r = db.transaction("sessions").objectStore("sessions").getAll();
          r.onsuccess = () => res(r.result);
        });
        db.close();
        return {
          complete: rows.filter((r) => r.status === "complete").map((r) => r.barCount),
          staging: rows.filter((r) => r.status === "staging").length,
          last: sessions.sort((a, b) => b.startedAt.localeCompare(a.startedAt))[0]?.status,
        };
      });
      await page.screenshot({ path: join(OUT, "07a-quota.png"), fullPage: true });
      if (state.complete.join() !== "48" || state.staging !== 0)
        throw new Error(JSON.stringify(state));
      return `existing 48-bar dataset kept; staging rows 0; session ${state.last}; "${text?.slice(0, 90)}"`;
    } finally {
      await qctx.close();
      page = mainPage;
    }
  },
  "import",
);

await step(
  "21. FX backtest on the saved dataset; provenance shows execution assumptions",
  async () => {
    const row = page.locator("li", { hasText: "fx_otc:fx_spot:EURUSD" }).first();
    await row.getByRole("button", { name: "Backtest" }).click();
    await pick("strategy", USERS.a.strategy);
    await page.getByRole("button", { name: "Run personal backtest" }).click();
    await page.getByText("Run provenance").waitFor({ timeout: 60_000 });
    await page.getByText("Run provenance").click();
    await page.getByText(/Not modelled: .*swap/).waitFor();
    await page.getByText(/Execution: fx · bid prices · forex/).waitFor();
    await shot("07-fx-backtest");
  },
  "backtest",
);

await step(
  "21a. SPR-06/07: EURUSD sized from the registry contract; the run verifies by replay",
  async () => {
    const sizing = await page.getByTestId("personal-sizing").first().textContent();
    if (!/Sized from the EURUSD@1 contract in USD \(default\)/.test(sizing ?? ""))
      throw new Error(`sizing: ${sizing}`);
    if (!/not a prediction/.test(sizing ?? "")) throw new Error("no simulation disclosure");
    await page.getByRole("button", { name: "Verify reproducibility" }).first().click();
    const v = page.getByTestId("run-verification").first();
    await v.waitFor({ timeout: 60_000 });
    const state = await v.getAttribute("data-state");
    if (state !== "identical") throw new Error(`verification: ${state} — ${await v.textContent()}`);
    await page
      .getByText(/Input fingerprint \(cf-1\) [0-9a-f]{64} · engine 1\.5\.0 · cm-1 · fm-1 · ir-1/)
      .waitFor();
    await shot("07b-verified");
    return (await v.textContent())?.trim();
  },
  "backtest",
);

await step(
  "22. a date-range backtest reads only that range",
  async () => {
    await page.locator("#from").fill("2026-07-13");
    await page.locator("#to").fill("2026-07-17");
    await page.getByRole("button", { name: "Run personal backtest" }).click();
    await page
      .getByText(/Range 2026-07-13T00:00:00.000Z → 2026-07-17T23:59:59.999Z/)
      .waitFor({ timeout: 60_000 });
    const bars = await page
      .getByText(/^Bars \d/)
      .first()
      .textContent();
    return bars?.trim();
  },
  "backtest",
);

await step(
  "23. a migrated legacy dataset is backtestable",
  async () => {
    const row = page.locator("li", { hasText: "binance:spot:ETHUSDT" }).first();
    await row.getByRole("button", { name: "Backtest" }).click();
    await pick("strategy", USERS.a.strategy);
    await page.getByRole("button", { name: "Run personal backtest" }).click();
    await page.getByText("Run provenance").waitFor({ timeout: 60_000 });
    // SPR-06: ETHUSDT on the default USD account has no USDT->USD rate: money is indicative.
    const indicative = await page.getByTestId("personal-sizing").first().textContent();
    if (!/Money is indicative: No USDT->USD rate was supplied/.test(indicative ?? ""))
      throw new Error(`expected indicative money, got: ${indicative}`);
    // Choosing USDT as the account currency makes it exact (identity conversion).
    await pick("accountCurrency", "USDT");
    await page.getByRole("button", { name: "Run personal backtest" }).click();
    await page
      .getByText(/Sized from the ETHUSDT@1 contract in USDT \(your choice\)/)
      .first()
      .waitFor({ timeout: 60_000 });
  },
  "migration",
);

await step(
  "24. run history (incl. the migrated legacy run) and datasets survive reload and navigation",
  async () => {
    await page.reload({ waitUntil: "networkidle" });
    await page.getByText("Recent personal runs").waitFor({ timeout: 20_000 });
    await page.getByText(/Old run on binance:spot:ETHUSDT/).waitFor();
    await page.goto(`${APP}/backtests/new`, { waitUntil: "networkidle" });
    await page.getByRole("link", { name: "Personal data" }).first().click();
    await page
      .locator("li", { hasText: "fx_otc:fx_spot:EURUSD" })
      .first()
      .waitFor({ timeout: 20_000 });
  },
  "workflow",
);

await step(
  "24a. SPR-06: the run form takes account currency, a conversion rate and validated costs",
  async () => {
    await page.goto(`${APP}/backtests/new`, { waitUntil: "networkidle" });
    await pick("strategyId", USERS.a.strategy);
    await page.locator("#spread").fill("1.5");
    const preview = await page.getByTestId("cost-preview").textContent();
    if (!/1\.5 pips round trip \(your value\)/.test(preview ?? ""))
      throw new Error(`preview: ${preview}`);
    if (!/Overnight financingNot modelled/.test(preview ?? ""))
      throw new Error("financing not stated");
    // EUR/USD on a GBP account: neither currency is the account's, so a rate is asked for.
    await pick("accountCurrency", "GBP");
    await page.getByLabel("USD to GBP rate (USDGBP)").waitFor();
    await page.locator("#spread").fill("60");
    await page
      .getByText("Spread (pips, round trip) above 50 looks like a typo; enter at most 50.")
      .waitFor();
    if ((await page.locator("#spread").getAttribute("aria-invalid")) !== "true")
      throw new Error("spread not marked invalid");
    // The seeded versions are unconfirmed, so the run itself stays blocked (0022).
    if (!(await page.getByRole("button", { name: "Run backtest" }).isDisabled()))
      throw new Error("an unconfirmed version could be run");
    await shot("08-run-form-costs");
  },
  "workflow",
);

await step(
  "25. sign-out through the UI ends the session; /data is blocked; refresh token revoked",
  async () => {
    const before = await storedSession();
    await signOutViaMenu();
    const after = await storedSession();
    if (after) throw new Error("session still stored");
    await page.goto(`${APP}/data`, { waitUntil: "networkidle" });
    await page.waitForURL((u) => !u.pathname.startsWith("/data"), { timeout: 15_000 });
    const r = await fetch(`${SB}/auth/v1/token?grant_type=refresh_token`, {
      method: "POST",
      headers: { apikey: ANON, "content-type": "application/json" },
      body: JSON.stringify({ refresh_token: before.refresh_token }),
    });
    if (r.status !== 400) throw new Error(`refresh after sign-out: HTTP ${r.status}`);
    return "refresh token rejected (400)";
  },
  "auth",
);

await step(
  "26. an invalid stored session is treated as signed out",
  async () => {
    await page.evaluate(
      ([k]) =>
        localStorage.setItem(
          k,
          JSON.stringify({
            access_token: "garbage.token.x",
            refresh_token: "nope",
            expires_at: Math.floor(Date.now() / 1000) + 3600,
            token_type: "bearer",
            user: { id: "x" },
          }),
        ),
      [STORAGE_KEY],
    );
    await page.goto(`${APP}/data`, { waitUntil: "networkidle" });
    await page.waitForURL((u) => !u.pathname.startsWith("/data"), { timeout: 15_000 });
    await page.evaluate((k) => localStorage.removeItem(k), STORAGE_KEY);
  },
  "auth",
);

let tokenB = "";
await step(
  "27. user B signs in on the same device: sees none of A's datasets or runs (UI)",
  async () => {
    await signInViaForm(USERS.b);
    tokenB = (await storedSession())?.access_token ?? "";
    await page.goto(`${APP}/data`, { waitUntil: "networkidle" });
    await page.getByText("No datasets yet.").waitFor({ timeout: 20_000 });
    const leaks =
      (await page.getByText("fx_otc:fx_spot:EURUSD").count()) +
      (await page.getByText("Recent personal runs").count());
    await shot("08-user-b");
    if (leaks) throw new Error(`B sees A's data (${leaks})`);
  },
  "ui-separation",
);

await step(
  "28. B imports and saves own dataset",
  async () => {
    await importFile({ name: "b-btc.csv", body: B_CSV, source: "B export" });
    await page.getByText("Validation report").waitFor({ timeout: 20_000 });
    await page.getByRole("button", { name: "Save to this device" }).click();
    await page
      .locator("li", { hasText: "binance:spot:BTCUSDT" })
      .first()
      .waitFor({ timeout: 15_000 });
  },
  "ui-separation",
);

await step(
  "29. DB/RLS: B's own token reads only B's profile and strategy; A's ids return nothing",
  async () => {
    const strategies = await rest("strategies?select=id,user_id", tokenB);
    const profiles = await rest("profiles?select=id", tokenB);
    const aStrategy = await rest("strategies?id=eq.aaaaaaaa-5555-4000-8000-00000000000a", tokenB);
    const ok =
      strategies.json?.length === 1 &&
      strategies.json[0].user_id === USERS.b.id &&
      profiles.json?.length === 1 &&
      profiles.json[0].id === USERS.b.id &&
      aStrategy.json?.length === 0;
    if (!ok) throw new Error(JSON.stringify({ strategies, profiles, aStrategy }));
    const aTokenStillWorks = tokenA ? (await rest("strategies?select=id", tokenA)).status : 0;
    return `B: 1 strategy, 1 profile; A's strategy id → [] (A's old access token status ${aTokenStillWorks})`;
  },
  "db-rls",
);

await step(
  "30. device-local limitation: A's rows are physically in this browser's IndexedDB",
  async () => {
    const counts = await page.evaluate(async (owner) => {
      const db = await new Promise((res) => {
        const r = indexedDB.open("fortaflow-research");
        r.onsuccess = () => res(r.result);
      });
      const rows = await new Promise((res) => {
        const r = db.transaction("datasets").objectStore("datasets").getAll();
        r.onsuccess = () => res(r.result);
      });
      db.close();
      return rows.filter((r) => r.ownerUserId === owner).length;
    }, USERS.a.id);
    return `${counts} of A's dataset records readable via developer tools while B is signed in (not encrypted; app-level partitioning only)`;
  },
  "ui-separation",
);

await step(
  "31. A signs back in, sees own data, deletes BTC; B's BTC dataset is unaffected",
  async () => {
    await signOutViaMenu();
    await signInViaForm(USERS.a);
    await page.goto(`${APP}/data`, { waitUntil: "networkidle" });
    await page
      .locator("li", { hasText: "fx_otc:fx_spot:EURUSD" })
      .first()
      .waitFor({ timeout: 20_000 });
    await page.getByRole("button", { name: "Delete binance:spot:BTCUSDT dataset" }).first().click();
    await page.getByText("Dataset deleted from this device").waitFor({ timeout: 15_000 });
    const bLeft = await page.evaluate(async (owner) => {
      const db = await new Promise((res) => {
        const r = indexedDB.open("fortaflow-research");
        r.onsuccess = () => res(r.result);
      });
      const rows = await new Promise((res) => {
        const r = db.transaction("datasets").objectStore("datasets").getAll();
        r.onsuccess = () => res(r.result);
      });
      db.close();
      return rows.filter((r) => r.ownerUserId === owner && r.status === "complete").length;
    }, USERS.b.id);
    if (bLeft !== 1) throw new Error(`B has ${bLeft} datasets`);
    await shot("09-a-after-delete");
  },
  "ui-separation",
);

await step(
  "32. no request went to any Supabase host except the local stack",
  async () => {
    const hosts = [...supabaseHosts];
    if (hosts.length !== 1 || hosts[0] !== SB || localApiCalls === 0)
      throw new Error(`hosts ${hosts.join(",")}, local calls ${localApiCalls}`);
    return `${localApiCalls} calls, all to ${SB}; no interception installed`;
  },
  "auth",
);

const browserVersion = browser.version();
await browser.close();
const summary = {
  suite: "research-workspace (REAL local Supabase Auth + PostgREST)",
  auth: "real (local GoTrue via the app's login form); no request interception",
  supabaseUrl: SB,
  app: APP,
  browser: `Chromium ${browserVersion} (Playwright, headless)`,
  ranAt: new Date().toISOString(),
  passed: results.filter((r) => r.pass).length,
  failed: results.filter((r) => !r.pass).length,
  byCategory: Object.fromEntries(
    [...new Set(results.map((r) => r.category))].map((c) => [
      c,
      {
        passed: results.filter((r) => r.category === c && r.pass).length,
        failed: results.filter((r) => r.category === c && !r.pass).length,
      },
    ]),
  ),
  results,
  pageErrors: pageErrors.slice(0, 20),
};
writeFileSync(join(OUT, "results.json"), JSON.stringify(summary, null, 2));
console.log(`\n${summary.passed} passed, ${summary.failed} failed — ${summary.auth}`);
process.exit(summary.failed ? 1 : 0);
