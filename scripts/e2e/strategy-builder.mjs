#!/usr/bin/env node
/**
 * REAL-AUTH browser E2E for Strategy Builder V1 (all three creation paths).
 *
 * Chromium drives the real app (vite dev) against the LOCAL Supabase stack. No request is
 * intercepted; the run fails if any Supabase call goes anywhere but the local stack.
 * Ground truth is read by this Node process with the service-role key, which never
 * reaches the page.
 *
 *   A. Entry points: the three cards.
 *   B. Describe a top-down setup: the EURUSD H1 -> M15 -> M5 description asks about every
 *      undefined concept and the missing M5 trigger, and cannot be confirmed.
 *   C. Build a top-down setup visually, save and confirm; the stored version holds the spec
 *      and workflow, is confirmed, and the strategy page shows the stages.
 *   D. Import Pine Script: rights gate, conversion report, review, draft saved with an
 *      import record that holds no source text; nothing of the source in localStorage.
 *   E. Isolation: user B sees none of A's drafts in the app or through PostgREST.
 *
 * Usage (see research-workspace.mjs): start the stack, export its env, run vite dev on
 * :4319 with the local URL and ANON key, then: node scripts/e2e/strategy-builder.mjs <outDir>
 */
import { createRequire } from "node:module";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const require = createRequire(import.meta.url);
const { chromium } = require("playwright");

const OUT = process.argv[2] ?? "e2e-sb1-out";
mkdirSync(OUT, { recursive: true });
const APP = process.env.E2E_APP_URL ?? "http://127.0.0.1:4319";
const SB = process.env.LOCAL_SUPABASE_URL ?? "";
const ANON = process.env.LOCAL_SUPABASE_ANON_KEY ?? "";
const SERVICE = process.env.LOCAL_SUPABASE_SERVICE_ROLE_KEY ?? "";
if (!/^http:\/\/(127\.0\.0\.1|localhost):\d+$/.test(SB) || !ANON || !SERVICE) {
  console.error(
    "LOCAL_SUPABASE_URL (loopback), LOCAL_SUPABASE_ANON_KEY and LOCAL_SUPABASE_SERVICE_ROLE_KEY are required",
  );
  process.exit(2);
}
const USERS = {
  a: { email: "trader.a@fortaflow.example.test", password: "local-only-trader-a-1" },
  b: { email: "trader.b@fortaflow.example.test", password: "local-only-trader-b-1" },
};
const STAMP = Date.now().toString(36);
const PINE = [
  "//@version=5",
  `strategy("E2E EMA cross ${STAMP}")`,
  "fast = ta.ema(close, 9)",
  "slow = ta.ema(close, 21)",
  "if ta.crossover(fast, slow)",
  '    strategy.entry("L", strategy.long)',
  'strategy.exit("X", "L", stop=strategy.position_avg_price * (1 - 0.01), limit=strategy.position_avg_price * (1 + 0.02))',
  "if ta.crossunder(fast, slow)",
  '    strategy.close("L")',
].join("\n");
const EURUSD =
  "On EURUSD, I look at the H1 chart for bullish market structure and price pulling back into a demand area. " +
  "Then I go to M15 and wait for a structure shift and a retest. Then I enter on M5.";

const results = [];
const record = (name, pass, detail = "") => {
  results.push({ name, pass, detail });
  console.log(`${pass ? "PASS" : "FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`);
};

const browser = await chromium.launch();
const context = await browser.newContext({ viewport: { width: 1280, height: 1100 } });
const hosts = new Set();
context.on("request", (r) => {
  const u = new URL(r.url());
  if (/\/(auth|rest|functions|storage)\/v1\//.test(u.pathname)) hosts.add(u.origin);
});
const page = await context.newPage();
const pageErrors = [];
page.on("pageerror", (e) => pageErrors.push(e.message));
const shot = (n) => page.screenshot({ path: join(OUT, `${n}.png`), fullPage: true });

async function step(name, fn) {
  try {
    const d = await fn();
    record(name, true, typeof d === "string" ? d : "");
  } catch (e) {
    await page
      .screenshot({ path: join(OUT, `FAIL-${name.split(".")[0]}.png`), fullPage: true })
      .catch(() => undefined);
    record(
      name,
      false,
      String(e?.message ?? e)
        .split("\n")[0]
        .slice(0, 300),
    );
  }
}
const assert = (ok, msg) => {
  if (!ok) throw new Error(msg);
};
async function truth(path) {
  const r = await fetch(`${SB}/rest/v1/${path}`, {
    headers: { apikey: SERVICE, authorization: `Bearer ${SERVICE}` },
  });
  return r.json();
}
async function signIn(u) {
  await page.goto(`${APP}/login`, { waitUntil: "networkidle" });
  await page.locator("#email").fill(u.email);
  await page.locator("#password").fill(u.password);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await page.waitForURL((url) => url.pathname.startsWith("/dashboard"), { timeout: 20_000 });
}
async function signOut() {
  await page.getByRole("button", { name: "Account menu" }).click();
  await page.getByRole("menuitem", { name: "Sign out" }).click();
  await page.waitForURL((url) => url.pathname === "/" || url.pathname.startsWith("/login"), {
    timeout: 15_000,
  });
}
const stage = (name) => page.getByRole("region", { name });
async function openBuilder() {
  await page.goto(`${APP}/strategies/new`, { waitUntil: "networkidle" });
}

// ------------------------------------------------------------------ personal data (synthetic)
const M5 = 300_000;
const nyFmt = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/New_York",
  weekday: "short",
  hour: "numeric",
  hourCycle: "h23",
});
function fxClosed(t) {
  const p = nyFmt.formatToParts(new Date(t));
  const wd = p.find((x) => x.type === "weekday").value;
  const h = Number(p.find((x) => x.type === "hour").value);
  return wd === "Sat" || (wd === "Fri" && h >= 17) || (wd === "Sun" && h < 17);
}
function m5Csv({ start, days, fx, seed }) {
  let price = fx ? 1.1 : 100;
  let s = seed;
  const rand = () => (s = (s * 16807) % 2147483647) / 2147483647;
  const rows = [];
  for (let i = 0; i < days * 288; i += 1) {
    const t = start + i * M5;
    if (fx && fxClosed(t)) continue;
    const o = price;
    price = price * (1 + (rand() - 0.5) * (fx ? 0.002 : 0.01));
    const d = fx ? 5 : 2;
    rows.push(
      [
        t,
        o.toFixed(d),
        (Math.max(o, price) * 1.0005).toFixed(d),
        (Math.min(o, price) * 0.9995).toFixed(d),
        price.toFixed(d),
        (10 + rand() * 90).toFixed(2),
      ].join(","),
    );
  }
  return `timestamp,open,high,low,close,volume\n${rows.join("\n")}\n`;
}
async function pick(triggerId, optionText) {
  await page.locator(`#${triggerId}`).click();
  await page.getByRole("option", { name: optionText, exact: true }).click();
}
async function importM5({ fx, name, body }) {
  await page.goto(`${APP}/data`, { waitUntil: "networkidle" });
  await pick("market", fx ? "FX spot (OTC)" : "Crypto (exchange)");
  if (fx) await page.locator("#pair").fill("EURUSD");
  await pick("interval-shared", "5 minutes");
  await page.locator("#source").fill("My own synthetic export");
  if ((await page.locator("#ack").getAttribute("data-state")) !== "checked")
    await page.locator("#ack").click();
  await page
    .locator('input[type="file"]')
    .setInputFiles({ name, mimeType: "text/csv", buffer: Buffer.from(body) });
  await page.getByRole("button", { name: "Validate file" }).click();
  await page.getByText("Validation report").waitFor({ timeout: 30_000 });
  await page.getByRole("button", { name: "Save to this device" }).click();
}
async function personalRun(instrumentId, strategyLabel) {
  const row = page.locator("li", { hasText: instrumentId }).first();
  await row.waitFor({ timeout: 20_000 });
  await row.getByRole("button", { name: "Backtest" }).click();
  await pick("strategy", strategyLabel);
  await page.getByRole("button", { name: "Run personal backtest" }).click();
}

await signIn(USERS.a);

await step(
  "A1. the builder offers Build visually, Describe strategy and Import Pine Script",
  async () => {
    await openBuilder();
    for (const h of ["Build visually", "Describe strategy", "Import Pine Script"]) {
      assert(
        await page.getByRole("heading", { name: h, exact: true }).isVisible(),
        `missing card ${h}`,
      );
    }
    await shot("A1-entry-points");
  },
);

await step(
  "B1. the EURUSD top-down description asks about every undefined concept and the M5 trigger",
  async () => {
    await openBuilder();
    await page.getByRole("button", { name: "Describe a top-down setup" }).click();
    await page.getByLabel(/Describe the setup, the lower-timeframe confluence/).fill(EURUSD);
    await page.getByRole("button", { name: "Read my description" }).click();
    const q = await page.getByRole("region", { name: "Open questions" }).innerText();
    for (const needle of [
      '"bullish market structure" on H1',
      '"demand area" on H1',
      '"structure shift" on M15',
      '"retest" on M15',
      "What exactly triggers the entry on M5?",
    ]) {
      assert(q.includes(needle), `no question for ${needle}`);
    }
    assert(
      (await page.getByTestId("validation-status").innerText()) === "Needs clarification",
      "status is not Needs clarification",
    );
    assert(
      await page.getByRole("button", { name: "Save and confirm this version" }).isDisabled(),
      "confirm is enabled",
    );
    assert(
      (await page.getByLabel("Instrument (every stage reads this same pair)").inputValue()) ===
        "EURUSD",
      "pair not read",
    );
    await shot("B1-describe-top-down");
    return "5 concept/trigger questions shown; confirm disabled";
  },
);

let stagedId = null;
await step("C1. a visually built top-down strategy validates, saves and confirms", async () => {
  await openBuilder();
  await page.getByRole("button", { name: "Top-down: setup → confluence → entry" }).click();
  await page.getByLabel("Strategy name").fill(`E2E top-down ${STAMP}`);
  await page.getByLabel("Instrument (every stage reads this same pair)").fill("EURUSD");
  await page.getByLabel("Direction").selectOption("long");
  const a = stage(/Higher-timeframe setup/);
  await a.getByLabel("Setup timeframe").selectOption("H1");
  await a.getByRole("button", { name: "Add a condition" }).click();
  await a.getByLabel("Setup rule 1 pattern").selectOption("bullish engulfing");
  await a.getByLabel("Confirmation").selectOption("on-close");
  const b = stage(/Lower-timeframe confluence/);
  await b.getByRole("button", { name: "Add confluence" }).click();
  await b.getByLabel("Timeframe").selectOption("M15");
  await b.getByRole("button", { name: "Add a condition" }).click();
  await b.getByLabel("Confluence 1 rule 1 pattern").selectOption("higher low");
  await b.getByLabel("Confluence logic").selectOption("all");
  const c = stage(/Entry trigger/);
  await c.getByLabel("Entry timeframe").selectOption("M5");
  await c.getByRole("button", { name: "Add a condition" }).click();
  await c.getByLabel("Entry rule 1 pattern").selectOption("bullish candle");
  const d = stage(/Management/);
  await d.getByLabel("Invalidation").selectOption("close");
  await d.getByLabel("Setup expires after").selectOption("bars");
  await d.getByLabel("Bars").fill("4");
  await d.getByLabel("Stop (pips)").fill("15");
  await d.getByLabel("Target (R multiple)").fill("2");
  await d.getByLabel("Risk per trade (%)").fill("0.5");
  const status = await page.getByTestId("validation-status").innerText();
  assert(status === "Validated", `status is ${status}`);
  const words = await page.getByRole("list", { name: "Definition in words" }).innerText();
  assert(
    /A\. Setup on 1 hour: Bullish engulfing/.test(words) &&
      /C\. Entry trigger on 5 minutes/.test(words),
    "description wrong",
  );
  await shot("C1-staged-builder-validated");
  await page.getByLabel(/I have reviewed this exact definition/).click();
  await page.getByRole("button", { name: "Save and confirm this version" }).click();
  await page.waitForURL((u) => /^\/strategies\/[0-9a-f-]{36}$/.test(u.pathname), {
    timeout: 20_000,
  });
  stagedId = new URL(page.url()).pathname.split("/").pop();
  await page.getByTestId("staged-description").waitFor({ timeout: 15_000 });
  const vs = await page.getByTestId("version-status").innerText();
  assert(/confirmed on/.test(vs), `version status: ${vs}`);
  await shot("C1-strategy-page-staged");
  return `strategy ${stagedId}`;
});

await step(
  "C2. the stored version snapshot holds the spec and workflow and is confirmed",
  async () => {
    assert(stagedId, "no strategy from C1");
    const [s] = await truth(`strategies?id=eq.${stagedId}&select=timeframe,spec,workflow`);
    assert(s.timeframe === "M5" && s.spec?.schema === "fortaflow.strategy/1", "strategy columns");
    assert(
      s.workflow?.setup?.timeframe === "H1" &&
        s.workflow?.confluence?.items?.[0]?.timeframe === "M15",
      "workflow shape",
    );
    assert(
      s.workflow?.expiry?.bars === 4 && s.workflow?.invalidation?.price?.basis === "close",
      "lifecycle",
    );
    const [v] = await truth(
      `strategy_versions?strategy_id=eq.${stagedId}&select=id,definition,definition_md5`,
    );
    assert(v.definition.workflow && v.definition.spec, "version definition lacks workflow/spec");
    const conf = await truth(
      `strategy_version_confirmations?strategy_version_id=eq.${v.id}&select=definition_md5`,
    );
    assert(
      conf.length === 1 && conf[0].definition_md5 === v.definition_md5,
      "confirmation not bound to this definition",
    );
    return "workflow H1 → M15 → M5, expiry 4 H1 bars, confirmation bound to definition_md5";
  },
);

const STAGED_LABEL = () => `E2E top-down ${STAMP} (v1.0)`;
await step("F1. synthetic EURUSD and BTCUSDT M5 files import as personal datasets", async () => {
  const start = Date.UTC(2026, 6, 6); // Monday
  await importM5({
    fx: true,
    name: "eurusd-m5.csv",
    body: m5Csv({ start, days: 7, fx: true, seed: 11 }),
  });
  await page
    .locator("li", { hasText: "fx_otc:fx_spot:EURUSD" })
    .first()
    .waitFor({ timeout: 20_000 });
  await importM5({
    fx: false,
    name: "btcusdt-m5.csv",
    body: m5Csv({ start, days: 7, fx: false, seed: 5 }),
  });
  await page
    .locator("li", { hasText: "binance:spot:BTCUSDT" })
    .first()
    .waitFor({ timeout: 20_000 });
});

await step("F2. the staged EURUSD strategy is refused on another pair's bars", async () => {
  await personalRun("binance:spot:BTCUSDT", STAGED_LABEL());
  await page
    .getByText(/Every stage must read the same pair, so the run was not started/)
    .waitFor({ timeout: 20_000 });
  await shot("F2-same-pair-refused");
});

await step(
  "F3. the staged strategy runs on its own pair's M5 bars, replaying its saved version",
  async () => {
    await page.goto(`${APP}/data`, { waitUntil: "networkidle" });
    await personalRun("fx_otc:fx_spot:EURUSD", STAGED_LABEL());
    await page.getByText("Run provenance").waitFor({ timeout: 60_000 });
    const alerts = await page.getByRole("alert").allTextContents();
    assert(
      !alerts.some((a) => /not started|cannot|refused/i.test(a)),
      `alerts: ${alerts.join(" / ")}`,
    );
    await shot("F3-staged-personal-run");
  },
);

await step("D1. Pine import: nothing is analysed before the rights confirmation", async () => {
  await openBuilder();
  await page.getByRole("button", { name: "Import Pine Script", exact: true }).click();
  await page.getByLabel("Paste the script, or choose a file below").fill(PINE);
  await page.getByLabel("Execution timeframe (the chart the script runs on)").selectOption("H1");
  await page.getByLabel("Instrument").fill("EURUSD");
  assert(
    await page.getByRole("button", { name: "Analyse script" }).isDisabled(),
    "analyse enabled without rights",
  );
});

await step(
  "D2. Pine import: report, review, and a draft with an import record but no source",
  async () => {
    await page.getByLabel("I have the right to upload and process this script.").click();
    await page.getByRole("button", { name: "Analyse script" }).click();
    const st = await page.getByTestId("conversion-status").innerText();
    assert(st === "Fully mapped within the supported subset", `conversion status: ${st}`);
    const report = await page.getByRole("region", { name: "Conversion report" }).innerText();
    assert(
      /Order semantics/.test(report) && /next bar|bar after the signal bar/.test(report),
      "order semantics missing",
    );
    assert(
      (await page.getByTestId("validation-status").innerText()) === "Conversion review required",
      "review gate missing",
    );
    await page.getByLabel(/I have reviewed this conversion report/).click();
    assert(
      (await page.getByTestId("validation-status").innerText()) === "Validated",
      "not validated after review",
    );
    await shot("D2-pine-report");
    await page.getByRole("button", { name: "Save draft" }).click();
    await page.getByText("Draft saved to your account").waitFor({ timeout: 15_000 });
    const drafts = await truth(
      `strategy_drafts?title=eq.${encodeURIComponent(`E2E EMA cross ${STAMP}`)}&select=id,method,validation_status`,
    );
    assert(
      drafts.length === 1 &&
        drafts[0].method === "pine" &&
        drafts[0].validation_status === "validated",
      "draft row",
    );
    const imports = await truth(`strategy_imports?draft_id=eq.${drafts[0].id}&select=*`);
    assert(imports.length === 1 && imports[0].status === "fully-mapped", "import row");
    assert(!JSON.stringify(imports[0]).includes("ta.crossover"), "import row contains source text");
    const local = await page.evaluate(() =>
      JSON.stringify(Object.fromEntries(Object.entries(localStorage))),
    );
    assert(
      !local.includes("ta.crossover") && !local.includes("strategy.entry"),
      "source written to localStorage",
    );
    return `draft ${drafts[0].id}, import fingerprint ${imports[0].source_fingerprint.slice(0, 12)}…`;
  },
);

await step("D3. the saved draft is listed and resumes into review", async () => {
  await openBuilder();
  const item = page.getByRole("listitem").filter({ hasText: `E2E EMA cross ${STAMP}` });
  await item.getByRole("button", { name: "Resume" }).click();
  await page.getByTestId("validation-status").waitFor();
  assert(
    (await page.getByTestId("validation-status").innerText()) === "Validated",
    "resumed draft not validated",
  );
});

await step("E1. user B sees none of A's drafts or imports", async () => {
  await signOut();
  await signIn(USERS.b);
  await openBuilder();
  assert(
    (await page.getByText(`E2E EMA cross ${STAMP}`).count()) === 0,
    "B sees A's draft in the app",
  );
  const token = await page.evaluate(() => {
    const k = Object.keys(localStorage).find((x) => x.endsWith("-auth-token"));
    return JSON.parse(localStorage.getItem(k) ?? "null")?.access_token;
  });
  const r = await fetch(`${SB}/rest/v1/strategy_drafts?select=id,title`, {
    headers: { apikey: ANON, authorization: `Bearer ${token}` },
  });
  const rows = await r.json();
  assert(
    Array.isArray(rows) && !rows.some((x) => String(x.title).includes(STAMP)),
    "PostgREST returned A's draft to B",
  );
  const i = await fetch(`${SB}/rest/v1/strategy_imports?select=id`, {
    headers: { apikey: ANON, authorization: `Bearer ${token}` },
  });
  assert((await i.json()).length === 0, "B can read imports");
  if (stagedId) {
    const s = await fetch(`${SB}/rest/v1/strategies?id=eq.${stagedId}&select=id`, {
      headers: { apikey: ANON, authorization: `Bearer ${token}` },
    });
    assert((await s.json()).length === 0, "B can read A's staged strategy");
  }
});

record(
  "Z1. every Supabase call went to the local stack",
  [...hosts].every((h) => h === SB) && hosts.size > 0,
  [...hosts].join(", "),
);
record("Z2. no uncaught page errors", pageErrors.length === 0, pageErrors.slice(0, 3).join(" | "));

await browser.close();
writeFileSync(join(OUT, "results.json"), JSON.stringify(results, null, 2));
const failed = results.filter((r) => !r.pass);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
process.exit(failed.length ? 1 : 0);
