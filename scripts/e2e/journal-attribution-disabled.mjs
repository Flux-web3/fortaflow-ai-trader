#!/usr/bin/env node
/**
 * REAL-AUTH browser E2E: SPR-08 with VITE_JOURNAL_ATTRIBUTION_UI_ENABLED ABSENT, against a
 * local database WITHOUT migration 0027 (rebuilt at 0026 with `stack.sh reset-at 0026`).
 *
 * That is production today: main deploys with the flag unset and 0027 is not applied. The
 * journal must work exactly as before and never ask for anything 0027 adds. Every request
 * the page makes is recorded; nothing is intercepted.
 *
 *   P. Precondition: the database has no journal_entry_events (0027 is absent).
 *   A. Log a trade through the existing form (seeded strategy): saved, listed, trade page
 *      opens; no attribution UI anywhere.
 *   B. Import a small CSV through the legacy importer: imported.
 *   C. Strategy page, versions tab: no per-version journal summary.
 *   D. Across the whole journey: zero requests naming a 0027 table, column or function, and
 *      zero failed (4xx/5xx) Supabase REST responses.
 *
 * Usage: stack at 0026 and env exported, vite dev on :4322 WITHOUT the flag:
 *   node scripts/e2e/journal-attribution-disabled.mjs <outDir>
 */
import { createRequire } from "node:module";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";

const require = createRequire(import.meta.url);
const { chromium } = require("playwright");

const OUT = process.argv[2] ?? "e2e-journal-attribution-off-out";
mkdirSync(OUT, { recursive: true });
const APP = process.env.E2E_APP_URL ?? "http://127.0.0.1:4322";
const SB = process.env.LOCAL_SUPABASE_URL ?? "";
const SERVICE = process.env.LOCAL_SUPABASE_SERVICE_ROLE_KEY ?? "";
if (!/^http:\/\/(127\.0\.0\.1|localhost):\d+$/.test(SB) || !SERVICE) {
  console.error("LOCAL_SUPABASE_URL (loopback) and LOCAL_SUPABASE_SERVICE_ROLE_KEY are required");
  process.exit(2);
}
const A = {
  id: "aaaaaaaa-0000-4000-8000-00000000000a",
  email: "trader.a@fortaflow.example.test",
  password: "local-only-trader-a-1",
  strategyId: "aaaaaaaa-5555-4000-8000-00000000000a",
  strategyName: "Alpha EURUSD breakout",
};
const NAMES_0027 = [
  "entered_local",
  "exited_local",
  "time_zone_kind",
  "entered_at",
  "exited_at",
  "entered_offset_seconds",
  "exited_offset_seconds",
  "actual_risk_pct",
  "import_batch_id",
  "import_row_fingerprint",
  "journal_import_batches",
  "journal_import_rows",
  "journal_entry_events",
  "import_journal_batch",
  "journal_resolve_local_time",
  "journal_attribution_problem",
];
// strategy_version_id, stop_price and time_zone are 0027 columns too, but other tables (backtest trades, broker
// orders, profiles) already have columns of those names, so they are checked only on
// journal_entries requests.
const JOURNAL_ONLY = ["strategy_version_id", "stop_price", "time_zone"];

const results = [];
const record = (name, pass, detail = "") => {
  results.push({ name, pass, detail });
  console.log(`${pass ? "PASS" : "FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`);
};

{
  const r = await fetch(`${SB}/rest/v1/journal_entry_events?select=id&limit=1`, {
    headers: { apikey: SERVICE, authorization: `Bearer ${SERVICE}` },
  });
  record(
    "precondition: the local database does NOT have migration 0027",
    r.status === 404,
    `HTTP ${r.status}`,
  );
  const j = await fetch(`${SB}/rest/v1/journal_entries?select=entered_at&limit=1`, {
    headers: { apikey: SERVICE, authorization: `Bearer ${SERVICE}` },
  });
  record("precondition: journal_entries has no 0027 column", j.status === 400, `HTTP ${j.status}`);
}

const RUN = randomUUID().slice(0, 8);
// The legacy importer drops rows whose values match a journal trade, so a rerun on the same
// local database needs values of its own.
const PNL = ((Number.parseInt(RUN, 16) % 9000) / 100 + 10).toFixed(2);
const SEED = Number.parseInt(RUN, 16);
const PNL_MANUAL = (SEED % 900) + 100;
const MS = `${String(Math.floor(SEED / 64) % 60).padStart(2, "0")}:${String(SEED % 60).padStart(2, "0")}`;
const CSV = [
  "Ticket,Open Time,Type,Symbol,Volume,Open Price,Close Time,Close Price,Profit",
  `${RUN}-1,2025.02.03 10:${MS},buy,EURUSD,0.10,1.10000,2025.02.03 12:${MS},1.10100,${PNL}`,
  `${RUN}-2,2025.02.04 10:${MS},sell,GBPUSD,0.10,1.30000,2025.02.04 12:${MS},1.29900,${PNL}`,
].join("\n");
writeFileSync(join(OUT, "legacy.csv"), `${CSV}\n`);

const browser = await chromium.launch();
const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
const page = await context.newPage();
const offending = [];
let journalRequests = 0;
const failed = [];
page.on("request", (req) => {
  const url = decodeURIComponent(req.url());
  if (!url.includes("/rest/v1/")) return;
  if (url.includes("/rest/v1/journal_entries")) journalRequests += 1;
  const body = req.postData() ?? "";
  const text = `${url} ${body}`;
  const names = NAMES_0027.filter((n) => text.includes(n));
  if (url.includes("/rest/v1/journal_entries"))
    names.push(...JOURNAL_ONLY.filter((n) => text.includes(n)));
  if (names.length) offending.push(`${req.method()} ${url.slice(0, 160)} [${names.join(",")}]`);
});
page.on("response", (res) => {
  if (res.url().includes("/rest/v1/") && res.status() >= 400)
    failed.push(`${res.status()} ${res.url().slice(0, 160)}`);
});

async function signIn() {
  await page.goto(`${APP}/login`, { waitUntil: "networkidle" });
  for (let attempt = 0; attempt < 3; attempt += 1) {
    await page.locator("#email").fill(A.email);
    await page.locator("#password").fill(A.password);
    if ((await page.locator("#email").inputValue()) !== A.email) continue;
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    try {
      await page.waitForURL((url) => url.pathname.startsWith("/dashboard"), { timeout: 20_000 });
      return;
    } catch {
      if ((await page.locator("#email").inputValue()) === A.email)
        throw new Error("sign-in did not complete");
    }
  }
  throw new Error("sign-in form kept resetting");
}

async function step(name, fn) {
  try {
    await fn();
  } catch (e) {
    record(`${name}: completed`, false, String(e).slice(0, 400));
    await page
      .screenshot({ path: join(OUT, `failed-${name.replace(/\W+/g, "-")}.png`), fullPage: true })
      .catch(() => {});
  }
}

const ATTRIBUTION_UI =
  /Timing and plan|Strategy version|Times are in|Attribution and plan|Planned versus actual|Journalled trades by version/;

try {
  await signIn();

  await step("A. log a trade (legacy form)", async () => {
    await page.goto(`${APP}/journal/new`, { waitUntil: "networkidle" });
    await page.locator("#entry-price").waitFor({ timeout: 20_000 });
    const leaked = await page.getByText(ATTRIBUTION_UI).count();
    const legacyRisk = await page.locator("#risk-pct").count();
    record(
      "A1 the form is the pre-SPR-08 form (no time, zone or version fields)",
      leaked === 0 && legacyRisk === 1,
      `attributionText=${leaked} riskPct=${legacyRisk}`,
    );
    await page.locator("#strategy").click();
    await page.getByRole("option", { name: A.strategyName }).click();
    await page.locator("#entry-price").fill("1.2");
    await page.locator("#exit-price").fill("1.21");
    await page.locator("#position-size").fill("0.2");
    await page.locator("#pnl").fill(String(PNL_MANUAL));
    await page.getByRole("button", { name: "Save trade" }).click();
    await page.waitForURL((u) => u.pathname === "/journal", { timeout: 20_000 });
    const saved = await fetch(
      `${SB}/rest/v1/journal_entries?user_id=eq.${A.id}&source=eq.manual&pnl=eq.${PNL_MANUAL}&select=id,strategy_id`,
      { headers: { apikey: SERVICE, authorization: `Bearer ${SERVICE}` } },
    ).then((r) => r.json());
    const href =
      saved.length === 1 && saved[0].strategy_id === A.strategyId ? `/journal/${saved[0].id}` : "";
    const listed = href
      ? await page
          .locator(`button[aria-controls="journal-entry-${saved[0].id}"]`)
          .waitFor({ timeout: 20_000 })
          .then(() => true)
          .catch(() => false)
      : false;
    record("A2 saved and listed", listed, `${href} listed=${listed}`);
    const list = await page.getByRole("group", { name: /attribution/i }).count();
    record("A3 the journal list has no attribution filter", list === 0, `groups=${list}`);
    const entries = await fetch(
      `${SB}/rest/v1/journal_entries?user_id=eq.${A.id}&source=eq.manual&order=created_at.desc&limit=1&select=id`,
      { headers: { apikey: SERVICE, authorization: `Bearer ${SERVICE}` } },
    ).then((r) => r.json());
    await page.goto(`${APP}/journal/${entries[0].id}`, { waitUntil: "networkidle" });
    await page.getByText("Rule checklist").first().waitFor({ timeout: 20_000 });
    const leakedDetail = await page.getByText(ATTRIBUTION_UI).count();
    record(
      "A4 the trade page opens with no attribution section",
      leakedDetail === 0,
      `attributionText=${leakedDetail}`,
    );
  });

  await step("B. legacy import", async () => {
    await page.goto(`${APP}/journal/import`, { waitUntil: "networkidle" });
    await page.locator('input[type="file"]').setInputFiles(join(OUT, "legacy.csv"));
    const button = page.getByRole("button", { name: /^Import \d+ trades?$/ }).first();
    await button.waitFor({ timeout: 20_000 });
    const label = (await button.textContent()) ?? "";
    const leaked = await page.getByText(/Account, dates and time zone|Check file/).count();
    record(
      "B1 the legacy importer is shown (no account/zone step)",
      leaked === 0 && /Import 2 trades/.test(label),
      `${label} attributionText=${leaked}`,
    );
    await button.click();
    await page.waitForURL((u) => u.pathname === "/journal", { timeout: 30_000 });
    const imported = await fetch(
      `${SB}/rest/v1/journal_entries?user_id=eq.${A.id}&source=eq.import&notes=like.*${RUN}*&select=id`,
      { headers: { apikey: SERVICE, authorization: `Bearer ${SERVICE}` } },
    ).then((r) => r.json());
    record(
      "B2 two trades imported through the legacy path",
      imported.length === 2,
      `rows=${imported.length}`,
    );
  });

  await step("C. strategy page", async () => {
    await page.goto(`${APP}/strategies/${A.strategyId}`, { waitUntil: "networkidle" });
    await page.getByRole("tab", { name: /^Versions/ }).click();
    await page.getByText("Version history").first().waitFor({ timeout: 20_000 });
    const leaked = await page.getByText(ATTRIBUTION_UI).count();
    record(
      "C1 the versions tab has no per-version journal summary",
      leaked === 0,
      `attributionText=${leaked}`,
    );
    await page.screenshot({ path: join(OUT, "strategy-versions.png"), fullPage: true });
  });
} catch (e) {
  record("journey completed", false, String(e));
} finally {
  await browser.close();
}

record(
  "D0 the journey made journal requests (the check below is not vacuous)",
  journalRequests >= 3,
  `journal requests=${journalRequests}`,
);
record(
  "D1 zero requests name a 0027 table, column or function",
  offending.length === 0,
  offending.join(" | ").slice(0, 600),
);
record(
  "D2 zero failed Supabase REST responses",
  failed.length === 0,
  failed.join(" | ").slice(0, 600),
);

writeFileSync(join(OUT, "results.json"), JSON.stringify(results, null, 2));
const failures = results.filter((r) => !r.pass).length;
console.log(`\n${results.length - failures} passed, ${failures} failed`);
process.exit(failures ? 1 : 0);
