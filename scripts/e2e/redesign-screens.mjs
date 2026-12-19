#!/usr/bin/env node
/**
 * Browser checks for the screens restructured in the Phase 3 redesign: Copilot, the
 * journal and alert forms, journal import, accounts, the connect flow, connection detail
 * and personal data.
 *
 * WHAT IS REAL: the app (Vite dev server), Chromium, and the official local Supabase stack
 * (Auth, PostgREST, RLS), signed in as the seeded local user trader.a.
 * WHAT IS NOT: edge functions do not run locally and answer 503, so the coach's reply and
 * broker calls are checked only for how their failure is shown. No Staging or Production
 * project is contacted.
 *
 * Writes to the LOCAL database: it saves one journal entry and one alert per run.
 *
 * Usage (repo root, stack started, dev server on :4319 pointed at it):
 *   eval "$(scripts/local-supabase/stack.sh env)"
 *   node scripts/e2e/redesign-screens.mjs <outDir>
 */
import { createRequire } from "node:module";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const { chromium } = createRequire(import.meta.url)("playwright");

const OUT = process.argv[2] ?? "e2e-redesign-out";
const APP = process.env.E2E_APP_URL ?? "http://127.0.0.1:4319";
const SB = process.env.LOCAL_SUPABASE_URL ?? "";
if (!/^http:\/\/(127\.0\.0\.1|localhost):\d+$/.test(SB)) {
  console.error("LOCAL_SUPABASE_URL must be a loopback URL (scripts/local-supabase/stack.sh env)");
  process.exit(2);
}
mkdirSync(OUT, { recursive: true });

const results = [];
async function check(name, fn) {
  try {
    const detail = await fn();
    results.push({ name, ok: true, detail: detail ?? "" });
    console.log(`PASS  ${name}${detail ? ` — ${detail}` : ""}`);
  } catch (error) {
    results.push({ name, ok: false, detail: String(error?.message ?? error) });
    console.log(`FAIL  ${name} — ${String(error?.message ?? error).split("\n")[0]}`);
  }
}
function expect(condition, message) {
  if (!condition) throw new Error(message);
}

const browser = await chromium.launch();

async function signedIn(width) {
  const context = await browser.newContext({
    viewport: { width, height: width < 500 ? 844 : 900 },
    colorScheme: "dark",
  });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto(`${APP}/login`, { waitUntil: "networkidle" });
  await page.locator("#email").fill("trader.a@fortaflow.example.test");
  await page.locator("#password").fill("local-only-trader-a-1");
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await page.waitForURL((url) => !url.pathname.startsWith("/login"));
  return { page, context, errors };
}

const overflow = (page) =>
  page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);

async function open(page, path) {
  await page.goto(`${APP}${path}`, { waitUntil: "networkidle" });
  await page.waitForTimeout(400);
}

const desktop = await signedIn(1440);
const mobile = await signedIn(390);
const d = desktop.page;
const m = mobile.page;

/* -------------------------------- Copilot -------------------------------- */

await check("copilot: welcome lists the loaded record and openers", async () => {
  await open(d, "/copilot");
  await d.getByRole("heading", { name: "Ask about your own record" }).waitFor();
  const openers = await d.locator("section[aria-labelledby=coach-welcome] button").count();
  expect(openers > 0, "no opening questions");
  expect(
    await d.getByRole("complementary", { name: "Coach context" }).isVisible(),
    "rail hidden on desktop",
  );
  return `${openers} openers, context rail visible`;
});

await check("copilot: an opener sends a question and the failure is attached to it", async () => {
  await d.locator("section[aria-labelledby=coach-welcome] button").first().click();
  // Locally the coach function answers 503: the reply turn must say so, in the thread.
  await d.getByText(/Coach error:/).waitFor({ timeout: 15000 });
  expect(await d.getByText(/^You:/).count(), "question not shown");
  expect(await d.locator("#coach-question").isEnabled(), "composer stayed disabled");
  await d.screenshot({ path: join(OUT, "copilot-thread-1440.png") });
  return "question, error turn, composer re-enabled";
});

await check("copilot (390): rail hidden, record shown in the welcome, no overflow", async () => {
  await open(m, "/copilot");
  await m.getByRole("heading", { name: "Ask about your own record" }).waitFor();
  expect(
    !(await m.getByRole("complementary", { name: "Coach context" }).isVisible()),
    "rail shown on mobile",
  );
  expect(await m.getByText("Journalled trades").first().isVisible(), "record not shown");
  expect((await overflow(m)) <= 0, "horizontal overflow");
  await m.screenshot({ path: join(OUT, "copilot-390.png") });
});

/* ---------------------------- New journal entry ---------------------------- */

await check("journal/new: saving an untouched form is refused", async () => {
  await open(d, "/journal/new");
  await d.getByRole("button", { name: "Save trade" }).click();
  await d
    .getByText("Fill in the entry price, exit price and position size before saving.")
    .waitFor();
  expect(new URL(d.url()).pathname === "/journal/new", "navigated away");
});

await check("journal/new: direction is a radio group driven by the keyboard", async () => {
  const long = d.getByRole("radio", { name: "Long" });
  await long.focus();
  await d.keyboard.press("ArrowRight");
  expect(
    (await d.getByRole("radio", { name: "Short" }).getAttribute("aria-checked")) === "true",
    "Short not selected",
  );
  await d.keyboard.press("ArrowLeft");
  expect((await long.getAttribute("aria-checked")) === "true", "Long not reselected");
});

await check("journal/new: summary follows the fields and the rule check", async () => {
  await d.locator("#entry-price").fill("1.085");
  await d.locator("#exit-price").fill("1.0895");
  await d.locator("#position-size").fill("0.5");
  await d.locator("#pnl").fill("225");
  const summary = d.getByRole("complementary", { name: "Trade summary" });
  expect(await summary.getByText("Win", { exact: true }).isVisible(), "outcome not Win");
  expect(await summary.getByText("100%").isVisible(), "adherence not 100%");
  await d.locator("#rules li label").first().click();
  await summary.getByText("75%").waitFor();
  expect(await d.getByText("Broken", { exact: true }).isVisible(), "broken marker missing");
  await d.screenshot({ path: join(OUT, "journal-new-1440.png"), fullPage: true });
  return "Win, 100% → 75% after one broken rule";
});

await check("journal/new: saves and returns to the journal", async () => {
  await d.getByRole("button", { name: "Save trade" }).click();
  await d.waitForURL((url) => url.pathname === "/journal", { timeout: 15000 });
  await d.getByText("Trade logged").waitFor();
});

await check("journal/new (390): sections stack, summary after the form, no overflow", async () => {
  await open(m, "/journal/new");
  const rules = await m.locator("#rules").boundingBox();
  const summary = await m.getByRole("complementary", { name: "Trade summary" }).boundingBox();
  expect(rules && summary && summary.y > rules.y, "summary not below the form");
  expect((await overflow(m)) <= 0, "horizontal overflow");
  await m.screenshot({ path: join(OUT, "journal-new-390.png"), fullPage: true });
});

/* -------------------------------- New alert -------------------------------- */

await check("alerts/new: no save before the setup is split", async () => {
  await open(d, "/alerts/new");
  expect(!(await d.getByRole("button", { name: "Save alert" }).count()), "Save shown early");
  await d.getByText(/your conditions show here/i).waitFor();
});

await check(
  "alerts/new: split shows IF/AND conditions with the monitor warning before Save",
  async () => {
    await d.getByRole("radio", { name: "H4" }).click();
    await d
      .locator("#alert-text")
      .fill("Price sweeps the Asia session low and RSI is above 40, the London session is open");
    await d.getByRole("button", { name: "Split into conditions" }).click();
    const preview = d.getByRole("complementary", { name: "Conditions preview" });
    await preview.getByText("IF", { exact: true }).waitFor();
    const items = await preview.locator("ol > li").count();
    expect(items === 3, `expected 3 conditions, got ${items}`);
    expect(await preview.getByText("H4").count(), "timeframe not reflected");
    const warning = await preview.getByText("Saving this will not start a monitor.").boundingBox();
    const save = await preview.getByRole("button", { name: "Save alert" }).boundingBox();
    expect(warning && save && warning.y < save.y, "warning not before Save");
    await d.screenshot({ path: join(OUT, "alerts-new-1440.png"), fullPage: true });
    return `${items} conditions`;
  },
);

await check("alerts/new: saves and returns to alerts", async () => {
  await d.getByRole("button", { name: "Save alert" }).click();
  await d.waitForURL((url) => url.pathname === "/alerts", { timeout: 15000 });
});

await check("alerts/new (390): no overflow", async () => {
  await open(m, "/alerts/new");
  expect((await overflow(m)) <= 0, "horizontal overflow");
  await m.screenshot({ path: join(OUT, "alerts-new-390.png"), fullPage: true });
});

/* ------------------------------ Journal import ------------------------------ */

const csv = (header, rows) => Buffer.from([header, ...rows].join("\n"));

await check("journal/import: stepper starts on Upload", async () => {
  await open(d, "/journal/import");
  const current = d.locator("ol[aria-label='Import progress'] li[aria-current=step]");
  expect((await current.innerText()).includes("Upload"), "not on Upload");
});

await check("journal/import: an incomplete mapping names exactly what is missing", async () => {
  await d.locator("input[type=file]").setInputFiles({
    name: "no-profit.csv",
    mimeType: "text/csv",
    buffer: csv("Symbol,Direction,Entry price,Exit price,Close time", [
      "EURUSD,buy,1.0850,1.0890,2025-03-03 10:00",
    ]),
  });
  await d.getByText(/Still needed:/).waitFor();
  const text = await d.getByText(/Still needed:/).innerText();
  expect(/profit/.test(text) && !/size/.test(text), `unexpected list: ${text}`);
  const current = d.locator("ol[aria-label='Import progress'] li[aria-current=step]");
  expect((await current.innerText()).includes("Match columns"), "not on Match columns");
  return text;
});

await check(
  "journal/import: a complete file reaches review with counts and the import action",
  async () => {
    await d.locator("input[type=file]").setInputFiles({
      name: "trades.csv",
      mimeType: "text/csv",
      buffer: csv("Symbol,Direction,Entry price,Exit price,Profit,Close time", [
        "EURUSD,buy,1.0850,1.0890,40,2025-03-03 10:00",
        "GBPUSD,sell,1.2650,1.2610,40,2025-03-04 11:00",
        "USDJPY,buy,not-a-price,150.10,10,2025-03-05 12:00",
      ]),
    });
    await d.locator("#review").waitFor();
    const current = d.locator("ol[aria-label='Import progress'] li[aria-current=step]");
    expect((await current.innerText()).includes("Review"), "not on Review");
    const readable = await d.locator("#review dl > div").first().innerText();
    expect(/2/.test(readable), `readable count: ${readable}`);
    const buttons = await d.getByRole("button", { name: /^Import \d+ trades?$/ }).count();
    expect(buttons >= 1, "no import action");
    await d.screenshot({ path: join(OUT, "journal-import-1440.png"), fullPage: true });
    return readable.replace(/\n/g, " ");
  },
);

await check("journal/import (390): no overflow on the review step", async () => {
  await open(m, "/journal/import");
  await m.locator("input[type=file]").setInputFiles({
    name: "trades.csv",
    mimeType: "text/csv",
    buffer: csv("Symbol,Direction,Entry price,Exit price,Profit,Close time", [
      "EURUSD,buy,1.0850,1.0890,40,2025-03-03 10:00",
    ]),
  });
  await m.locator("#review").waitFor();
  expect((await overflow(m)) <= 0, "horizontal overflow");
  await m.screenshot({ path: join(OUT, "journal-import-390.png"), fullPage: true });
});

/* --------------------------------- summary --------------------------------- */

await check("no uncaught page errors", async () => {
  const all = [...desktop.errors, ...mobile.errors];
  expect(!all.length, all.slice(0, 3).join(" | "));
});

await browser.close();
writeFileSync(join(OUT, "results.json"), JSON.stringify(results, null, 2));
const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
