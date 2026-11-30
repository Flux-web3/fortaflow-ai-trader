#!/usr/bin/env node
/**
 * Authenticated browser walkthrough of the Personal data workflow (/data), crypto + FX.
 *
 * WHAT IS REAL: the FortaFlow app (Vite dev server), Chromium, React UI, IndexedDB,
 * localStorage, the importer, the entitlement gate and the backtest engine.
 * WHAT IS STUBBED: Supabase Auth and REST responses. The app is pointed at a fake
 * MOCKED AUTH. This suite does not talk to Supabase at all; it is kept as a fast UI
 * regression. Real Auth/PostgREST is covered by scripts/e2e/research-workspace.mjs.
 * Supabase URL (VITE_SUPABASE_URL=http://127.0.0.1:59999) and Playwright answers
 * /auth/v1/user, /rest/v1/profiles and /rest/v1/strategies for two synthetic users.
 * This is NOT hosted acceptance and proves nothing about real Supabase Auth/RLS.
 *
 * Usage (from the repo root, dev server started with the env above on :4318):
 *   VITE_SUPABASE_URL=http://127.0.0.1:59999 VITE_SUPABASE_ANON_KEY=e2e-anon \
 *     npx vite dev --host 127.0.0.1 --port 4318 &
 *   node scripts/e2e/personal-data.mjs <outDir>
 * All bar data is generated here (synthetic). Writes results.json + screenshots to outDir.
 */
import { createRequire } from "node:module";
const { chromium } = createRequire(import.meta.url)("playwright");
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const OUT = process.argv[2] ?? "e2e-out";
mkdirSync(OUT, { recursive: true });
const APP = "http://127.0.0.1:4318";
const SB = "http://127.0.0.1:59999";
const STORAGE_KEY = "sb-127-auth-token";
const HOUR = 3_600_000;

const USERS = {
  a: { id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", email: "user.a@example.test" },
  b: { id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", email: "user.b@example.test" },
};

const session = (u) => ({
  access_token: `token-${u.id}`,
  refresh_token: `refresh-${u.id}`,
  token_type: "bearer",
  expires_in: 3600,
  expires_at: Math.floor(Date.now() / 1000) + 3600,
  user: {
    id: u.id,
    email: u.email,
    aud: "authenticated",
    role: "authenticated",
    app_metadata: {},
    user_metadata: {},
    created_at: "2026-11-01T00:00:00Z",
  },
});

const strategyRow = {
  id: "11111111-2222-4333-8444-555555555555",
  name: "E2E level reclaim",
  description: "Enter long on the retest. Synthetic fixture.",
  market: "Forex",
  instruments: ["EUR/USD"],
  timeframe: "H1",
  status: "draft",
  tags: [],
  sessions: [],
  entry_conditions: [
    {
      id: "c1",
      category: "price",
      subject: "Price",
      operator: "crosses_above",
      value: "1.125",
      join: "IF",
    },
  ],
  exit_conditions: [],
  actions: [{ id: "a1", kind: "entry", label: "Enter long", detail: "Buy the next bar open" }],
  risk: {
    riskPerTradePct: 1,
    maxConcurrentPositions: 1,
    maxDailyLossPct: 0,
    stopLoss: "2 x ATR(14)",
    takeProfit: "2R",
    positionSizing: "Fixed fractional risk",
  },
  stats: null,
  version: "v1.0",
  created_at: "2026-11-01T00:00:00Z",
  updated_at: "2026-11-01T00:00:00Z",
  strategy_versions: [],
};
// Its saved version, as 0023 guarantees one exists: the data page replays a version's own
// definition (never the live row), so the mock serves the snapshot of these same rules.
strategyRow.strategy_versions = [
  {
    id: "aaaaaaaa-6666-4000-8000-00000000000a",
    version: "1.0",
    change_summary: "Mocked version (labelled mocked E2E)",
    win_rate_snapshot: null,
    net_return_snapshot: null,
    created_at: "2026-11-01T00:00:00Z",
    definition: {
      name: strategyRow.name,
      description: strategyRow.description,
      market: strategyRow.market,
      instruments: strategyRow.instruments,
      timeframe: strategyRow.timeframe,
      sessions: strategyRow.sessions,
      entryConditions: strategyRow.entry_conditions,
      exitConditions: strategyRow.exit_conditions,
      actions: strategyRow.actions,
      risk: strategyRow.risk,
    },
    definition_source: "snapshot",
    authoring: null,
    parent_version_id: null,
    lineage: "root",
    definition_md5: "mocked",
    strategy_version_confirmations: [],
  },
];

/** FX week: closed Fri 17:00 → Sun 17:00 America/New_York. */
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
function csv({ start, hours, fx, header = "timestamp,open,high,low,close,volume" }) {
  let price = fx ? 1.1 : 100;
  let s = 7;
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
  return `${header}\n${rows.join("\n")}\n`;
}
const CRYPTO_CSV = csv({ start: Date.UTC(2026, 0, 5), hours: 24 * 21, fx: false });
const FX_CSV = csv({ start: Date.UTC(2026, 6, 6), hours: 24 * 28, fx: true });
const STRAY_QUOTE = 'timestamp,open,high,low,close,volume\n1767571200000,1,2,0.5,1.5,1"0\n';
const MISSING_COL = "timestamp,open,high,close,volume\n1767571200000,1,2,1.5,10\n";
const BAD_ROWS =
  "timestamp,open,high,low,close,volume\n1767571200000,1,2,0.5,1.5,10\n1767574800000,1,0.5,0.9,1,10\n1767578400000,1,2,0.5,1.5,10\n1767571200000,1,2,0.5,1.5,10\nnot-a-time,1,2,0.5,1.5,10\n";

const results = [];
const record = (name, pass, detail = "") => {
  results.push({ name, pass, detail });
  console.log(`${pass ? "PASS" : "FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`);
};
async function step(name, fn) {
  try {
    const detail = await fn();
    record(name, true, typeof detail === "string" ? detail : "");
  } catch (e) {
    record(
      name,
      false,
      String(e?.message ?? e)
        .split("\n")[0]
        .slice(0, 240),
    );
  }
}

const browser = await chromium.launch();
const context = await browser.newContext({ viewport: { width: 1280, height: 1000 } });
let currentUser = USERS.a;
await context.route(`${SB}/**`, async (route) => {
  const url = new URL(route.request().url());
  const auth = route.request().headers()["authorization"] ?? "";
  const who = Object.values(USERS).find((u) => auth.includes(u.id)) ?? currentUser;
  const json = (body, status = 200) =>
    route.fulfill({
      status,
      contentType: "application/json",
      body: JSON.stringify(body),
      headers: { "access-control-allow-origin": "*" },
    });
  if (route.request().method() === "OPTIONS")
    return route.fulfill({
      status: 204,
      headers: {
        "access-control-allow-origin": "*",
        "access-control-allow-headers": "*",
        "access-control-allow-methods": "*",
      },
    });
  if (url.pathname === "/auth/v1/user") return json(session(who).user);
  if (url.pathname.startsWith("/auth/v1/token")) return json(session(who));
  if (url.pathname === "/rest/v1/profiles")
    return json({
      id: who.id,
      email: who.email,
      name: "E2E User",
      initials: "EU",
      onboarded: true,
    });
  if (url.pathname === "/rest/v1/strategies") return json([strategyRow]);
  return json([]);
});

const page = await context.newPage();
const consoleErrors = [];
page.on("pageerror", (e) => consoleErrors.push(`pageerror: ${e.message}`));
async function signIn(u) {
  currentUser = u;
  await page.goto(`${APP}/login`, { waitUntil: "domcontentloaded" });
  await page.evaluate(
    ([k, v]) => localStorage.setItem(k, v),
    [STORAGE_KEY, JSON.stringify(session(u))],
  );
}
const shot = (n) => page.screenshot({ path: join(OUT, `${n}.png`), fullPage: true });
async function pick(triggerId, optionText) {
  await page.locator(`#${triggerId}`).click();
  await page.getByRole("option", { name: optionText, exact: true }).click();
}
async function importFile({
  name,
  body,
  market = "crypto",
  source = "My own export",
  mime = "text/csv",
}) {
  if (market === "fx") await pick("market", "FX spot (OTC)");
  else await pick("market", "Crypto (exchange)");
  await page
    .locator('input[type="file"]')
    .setInputFiles({ name, mimeType: mime, buffer: Buffer.from(body) });
  await page.locator("#source").fill(source);
  if ((await page.locator("#ack").getAttribute("data-state")) !== "checked")
    await page.locator("#ack").click();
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

await step("signed-out visitor is redirected away from /data", async () => {
  await page.goto(`${APP}/data`, { waitUntil: "networkidle" });
  await page.waitForURL((u) => !u.pathname.startsWith("/data"), { timeout: 10_000 });
  return `landed on ${new URL(page.url()).pathname}`;
});

await signIn(USERS.a);
await step("user A signs in and reaches Personal data", async () => {
  await page.goto(`${APP}/data`, { waitUntil: "networkidle" });
  await page.getByText("Import a price file").waitFor({ timeout: 15_000 });
  await shot("01-data-signed-in");
});

await step("valid crypto CSV: validation report, then explicit save", async () => {
  await importFile({ name: "btcusdt-1h.csv", body: CRYPTO_CSV });
  await page.getByText("Validation report").waitFor({ timeout: 15_000 });
  const accepted = await reportValue("Usable bars");
  await shot("02-crypto-report");
  await page.getByRole("button", { name: "Save to this device" }).click();
  await page.getByText("binance:spot:BTCUSDT").first().waitFor({ timeout: 10_000 });
  return `accepted bars ${accepted}`;
});

await step("same crypto file again is refused as a duplicate", async () => {
  await importFile({ name: "btcusdt-1h.csv", body: CRYPTO_CSV });
  await page
    .getByRole("alert")
    .filter({ hasText: /already saved/ })
    .waitFor({ timeout: 10_000 });
});

await step("valid FX CSV: weekend closures are expected, not genuine gaps", async () => {
  await importFile({
    name: "eurusd-bid-1h.csv",
    body: FX_CSV,
    market: "fx",
    source: "My own FX export",
  });
  await page.getByText("Validation report").waitFor({ timeout: 15_000 });
  const genuine = await reportValue("Genuine gaps");
  const closures = await reportValue("Market closures (expected)");
  const side = await reportValue("Prices");
  await shot("03-fx-report");
  if (genuine !== "0") throw new Error(`genuine gaps ${genuine}`);
  if (!closures || closures === "0") throw new Error("no expected closures reported");
  if (side !== "bid") throw new Error(`price side ${side}`);
  await page.getByRole("button", { name: "Save to this device" }).click();
  await page.getByText("fx_otc:fx_spot:EURUSD").first().waitFor({ timeout: 10_000 });
  return `genuine ${genuine}, closures ${closures}, prices ${side}`;
});

for (const [label, name, body, expect] of [
  ["malformed CSV with a stray quote is rejected", "bad.csv", STRAY_QUOTE, /stray quote/],
  [
    "CSV missing a required column is rejected",
    "missing.csv",
    MISSING_COL,
    /Missing CSV column: low/,
  ],
  [
    "non-CSV content (invalid file type) is rejected",
    "notes.txt",
    "hello world\nthis is not data\n",
    /Expected a \.csv file/,
  ],
]) {
  await step(label, async () => {
    await importFile({ name, body, mime: "text/plain" });
    await page.getByRole("alert").filter({ hasText: expect }).waitFor({ timeout: 10_000 });
  });
}

await step(
  "bad rows (inverted OHLC, duplicate, unparseable time) are reported with line numbers",
  async () => {
    await importFile({ name: "rows.csv", body: BAD_ROWS });
    await page.getByText("Validation report").waitFor({ timeout: 10_000 });
    const rejected = await reportValue("Rejected rows");
    const dupes = await reportValue("Duplicates");
    await page.getByText(/Line 6:/).waitFor();
    await shot("04-bad-rows");
    return `rejected ${rejected}, duplicates ${dupes}`;
  },
);

await step("FX declared with traded volume is refused (no fabricated volume)", async () => {
  await pick("market", "FX spot (OTC)");
  // Traded volume is not offered for FX in the UI; confirm the option is absent.
  await page.locator("#volume").click();
  const offered = await page.getByRole("option", { name: "Traded volume", exact: true }).count();
  await page.keyboard.press("Escape");
  if (offered !== 0) throw new Error("Traded volume offered for FX");
});

await step("unsupported instrument (non-canonical FX pair) is rejected", async () => {
  await pick("market", "FX spot (OTC)");
  await page.locator("#pair").fill("EUR/USD");
  await importFile({ name: "eurusd.csv", body: FX_CSV, market: "fx" });
  await page
    .getByRole("alert")
    .filter({ hasText: /canonical pair/ })
    .waitFor({ timeout: 10_000 });
  await page.locator("#pair").fill("EURUSD");
});

await step(
  "oversized file (> 200 MB streaming limit) is refused with a clear message",
  async () => {
    await pick("market", "Crypto (exchange)");
    await page.evaluate(() => {
      const dt = new DataTransfer();
      dt.items.add(new File([new Uint8Array(201 * 1024 * 1024)], "huge.csv", { type: "text/csv" }));
      const input = document.querySelector('input[type="file"]');
      input.files = dt.files;
      input.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await page.getByRole("button", { name: "Validate file" }).click();
    await page
      .getByRole("alert")
      .filter({ hasText: /File size must be/ })
      .waitFor({ timeout: 30_000 });
    return (await page.getByRole("alert").first().textContent())?.slice(0, 120) ?? "";
  },
);

await step("FX backtest runs on the saved dataset; provenance shows FX assumptions", async () => {
  const row = page.locator("li", { hasText: "fx_otc:fx_spot:EURUSD" }).first();
  await row.getByRole("button", { name: "Backtest" }).click();
  await pick("strategy", `${strategyRow.name} (${strategyRow.version})`);
  await page.getByRole("button", { name: "Run personal backtest" }).click();
  await page.getByText("Run provenance").waitFor({ timeout: 30_000 });
  await page.getByText("Run provenance").click();
  await page.getByText(/Not modelled: .*swap/).waitFor();
  await page.getByText(/Execution: fx · bid prices · forex/).waitFor();
  await shot("05-fx-backtest");
  return (
    (
      await page
        .locator("dt", { hasText: "Trades" })
        .first()
        .locator("xpath=following-sibling::dd")
        .textContent()
    )?.trim() + " trades"
  );
});

await step("run history lists the run; datasets and history survive a reload", async () => {
  await page.reload({ waitUntil: "networkidle" });
  await page.getByText("Recent personal runs").waitFor({ timeout: 15_000 });
  await page.getByText("fx_otc:fx_spot:EURUSD").first().waitFor();
  await page.getByText("binance:spot:BTCUSDT").first().waitFor();
});

await step("navigating away and back keeps the library", async () => {
  await page.goto(`${APP}/backtests/new`, { waitUntil: "networkidle" });
  await page.getByRole("link", { name: "Personal data" }).first().click();
  await page.getByText("binance:spot:BTCUSDT").first().waitFor({ timeout: 15_000 });
});

await step("user B on the same device sees none of user A's datasets or runs", async () => {
  await signIn(USERS.b);
  await page.goto(`${APP}/data`, { waitUntil: "networkidle" });
  await page.getByText("No datasets yet.").waitFor({ timeout: 15_000 });
  const leaked = await page.getByText("fx_otc:fx_spot:EURUSD").count();
  const runs = await page.getByText("Recent personal runs").count();
  await shot("06-user-b");
  if (leaked || runs) throw new Error(`user B sees A's data (datasets ${leaked}, runs ${runs})`);
});

await step(
  "device-local limitation: A's records remain in this browser's IndexedDB (app-level owner filter only)",
  async () => {
    const count = await page.evaluate(async (owner) => {
      const db = await new Promise((res, rej) => {
        const r = indexedDB.open("fortaflow-research");
        r.onsuccess = () => res(r.result);
        r.onerror = () => rej(r.error);
      });
      const all = await new Promise((res) => {
        const r = db.transaction("datasets").objectStore("datasets").getAll();
        r.onsuccess = () => res(r.result);
      });
      return all.filter((x) => x.ownerUserId === owner).length;
    }, USERS.a.id);
    return `raw IndexedDB still holds ${count} of A's records on this device (device-local storage is not encrypted per user)`;
  },
);

await step("user A deletes the crypto dataset; it disappears and FX remains", async () => {
  await signIn(USERS.a);
  await page.goto(`${APP}/data`, { waitUntil: "networkidle" });
  await page.getByRole("button", { name: "Delete binance:spot:BTCUSDT dataset" }).click();
  await page.getByText("Dataset deleted from this device").waitFor({ timeout: 10_000 });
  await page.reload({ waitUntil: "networkidle" });
  await page.getByText("fx_otc:fx_spot:EURUSD").first().waitFor();
  if (await page.getByText("binance:spot:BTCUSDT").count())
    throw new Error("deleted dataset still listed");
  await shot("07-after-delete");
});

await step("signing out (clearing the session) blocks /data again", async () => {
  await page.evaluate((k) => localStorage.removeItem(k), STORAGE_KEY);
  currentUser = { id: "none", email: "" };
  await context.unroute(`${SB}/**`);
  await context.route(`${SB}/**`, (r) =>
    r.fulfill({
      status: 401,
      contentType: "application/json",
      body: '{"message":"no session"}',
      headers: { "access-control-allow-origin": "*" },
    }),
  );
  await page.goto(`${APP}/data`, { waitUntil: "networkidle" });
  await page.waitForURL((u) => !u.pathname.startsWith("/data"), { timeout: 10_000 });
  return `landed on ${new URL(page.url()).pathname}`;
});

await browser.close();
const summary = {
  browser: "Chromium (Playwright preinstalled)",
  app: APP,
  supabase:
    "MOCKED — route interception; NOT real Supabase Auth (see research-workspace.mjs for the real-auth suite)",
  auth: "mocked",
  passed: results.filter((r) => r.pass).length,
  failed: results.filter((r) => !r.pass).length,
  results,
  pageErrors: consoleErrors.slice(0, 10),
};
writeFileSync(join(OUT, "results.json"), JSON.stringify(summary, null, 2));
console.log(`\n${summary.passed} passed, ${summary.failed} failed`);
process.exit(summary.failed ? 1 : 0);
