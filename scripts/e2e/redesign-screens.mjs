#!/usr/bin/env node
/**
 * Browser checks for the screens restructured in the Phase 3 redesign: Copilot, the
 * journal and alert forms, journal import, accounts, the connect flow, connection detail
 * and personal data.
 *
 * WHAT IS REAL: the app (Vite dev server), Chromium, and the official local Supabase stack
 * (Auth, PostgREST, RLS), signed in as the seeded local user trader.a.
 * WHAT IS NOT: edge functions do not run locally and answer 503, so the coach's reply is
 * checked only for how its failure is shown. The `integrations` function is MOCKED for the
 * accounts screens (scripts/e2e/fixtures/integrations-mock.mjs): those checks prove the
 * layout and the flow's wiring against synthetic responses, not a real exchange or broker.
 * Legacy MetaTrader/cTrader cards come from the local `broker_connections` table, so they
 * are checked only when that table has rows. No Staging or Production project is contacted.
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
import { MOCK_CONNECTIONS, mockIntegrations } from "./fixtures/integrations-mock.mjs";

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

/* -------------------------------- Accounts ------------------------------- */
// Everything from here on runs against the MOCKED integrations function.
await mockIntegrations(d);
await mockIntegrations(m);
const [exchange, metatrader] = MOCK_CONNECTIONS;

await check("accounts: header action, exchanges section, add-an-account tiles (1440)", async () => {
  await open(d, "/accounts");
  await d.getByRole("link", { name: "Connect an account" }).first().waitFor();
  await d.getByRole("heading", { name: "Exchanges and brokers" }).waitFor();
  await d.getByText(exchange.label).waitFor();
  const panel = d.locator("section[aria-labelledby=add-account-title]");
  const tiles = panel.locator("button[aria-pressed]");
  expect((await tiles.count()) === 3, `expected 3 platform tiles, got ${await tiles.count()}`);
  const pressed = await panel.locator("button[aria-pressed=true]").count();
  expect(pressed === 1, `expected one selected platform, got ${pressed}`);
  // A platform that cannot connect here is disabled and points at the note explaining why.
  const disabled = panel.locator("button[aria-pressed]:disabled");
  if (await disabled.count()) {
    const note = await disabled.first().getAttribute("aria-describedby");
    expect(note && (await d.locator(`[id="${note}"]`).count()) === 1, "disabled tile has no note");
  }
  await d.screenshot({ path: join(OUT, "accounts-1440.png"), fullPage: true });
  return `${await d.locator("#trading-accounts article").count()} legacy card(s) in the local DB`;
});

await check("accounts: legacy disconnect asks first and can be cancelled", async () => {
  const cards = d.locator("#trading-accounts article");
  if (!(await cards.count())) return "skipped — no broker_connections rows locally";
  const card = cards.first();
  await card.getByRole("button", { name: "Disconnect" }).click();
  await card
    .getByRole("alert")
    .getByText(/cannot be undone/)
    .waitFor();
  await card.getByRole("button", { name: "Keep it" }).click();
  await card.getByRole("button", { name: "Disconnect" }).waitFor();
});

await check("accounts: no horizontal overflow at 390", async () => {
  await open(m, "/accounts");
  await m.getByRole("heading", { name: "Exchanges and brokers" }).waitFor();
  const x = await overflow(m);
  await m.screenshot({ path: join(OUT, "accounts-390.png"), fullPage: true });
  expect(x <= 0, `overflows by ${x}px`);
});

await check("connect: provider → credentials → accounts → sync (mocked)", async () => {
  await open(d, "/accounts/connect");
  const progress = d.getByRole("list", { name: "Connection progress" });
  await progress.locator("[aria-current=step]").getByText("Provider").waitFor();
  await d.getByText("Pick a provider to see its scope").waitFor();
  await d
    .getByRole("button", { name: /Example Exchange/ })
    .first()
    .click();
  await d.getByRole("heading", { name: "What Example Exchange will share" }).waitFor();
  await d.screenshot({ path: join(OUT, "connect-provider-1440.png"), fullPage: true });
  await d.getByRole("button", { name: "Continue" }).click();

  await progress.locator("[aria-current=step]").getByText("Credentials").waitFor();
  await d.getByRole("heading", { name: "Your Example Exchange API key" }).waitFor();
  const inputs = d.locator("#credentials form input:not(#connection-label)");
  for (let i = 0; i < (await inputs.count()); i++) await inputs.nth(i).fill(`synthetic-${i}`);
  await d.screenshot({ path: join(OUT, "connect-credentials-1440.png"), fullPage: true });
  await d.getByRole("button", { name: "Validate and connect" }).click();

  await progress.locator("[aria-current=step]").getByText("Accounts").waitFor();
  const ticked = () => d.locator("[role=checkbox][aria-checked=true]").count();
  await d.getByRole("checkbox").first().waitFor();
  expect((await ticked()) === 2, "every discovered account should start selected");
  await d.getByRole("checkbox").first().click();
  await d.getByText(/1 will be synced/).waitFor();
  await d.screenshot({ path: join(OUT, "connect-accounts-1440.png"), fullPage: true });
  await d.getByRole("button", { name: "Start the first sync" }).click();

  await progress.locator("[aria-current=step]").getByText("Sync").waitFor();
  await d.getByRole("link", { name: "Open this connection" }).waitFor();
  await d.screenshot({ path: join(OUT, "connect-sync-1440.png"), fullPage: true });
});

await check("connect: no horizontal overflow at 390", async () => {
  await open(m, "/accounts/connect?provider=example-exchange");
  await m.getByRole("heading", { name: "What Example Exchange will share" }).waitFor();
  const x = await overflow(m);
  await m.screenshot({ path: join(OUT, "connect-provider-390.png"), fullPage: true });
  expect(x <= 0, `overflows by ${x}px`);
});

await check("connection detail: summary, actions, accounts, rail (1440)", async () => {
  await open(d, `/accounts/connections/${exchange.id}`);
  await d.getByRole("heading", { level: 1, name: exchange.label }).waitFor();
  await d.getByRole("button", { name: "Sync now" }).waitFor();
  await d.getByRole("button", { name: "Check credentials" }).click();
  await d
    .getByText(/Nothing needs your attention|Your credentials work/)
    .first()
    .waitFor();
  const rail = d.getByRole("complementary", { name: "Connection details" });
  await rail.getByText("Last checked", { exact: false }).waitFor();
  await rail.getByRole("link", { name: "Reconnect with a new key" }).waitFor();
  await rail.getByRole("button", { name: "Disconnect" }).click();
  await d.getByRole("alertdialog").waitFor();
  await d.keyboard.press("Escape");
  await d.getByRole("alertdialog").waitFor({ state: "detached" });
  const accounts = await d
    .locator("#connection-accounts")
    .getByRole("button", { name: "Sync" })
    .count();
  expect(
    accounts === exchange.accounts.length,
    `expected ${exchange.accounts.length} accounts, got ${accounts}`,
  );
  await d.screenshot({ path: join(OUT, "connection-detail-1440.png"), fullPage: true });
});

await check("connection detail: connector connection with an error (390)", async () => {
  await open(m, `/accounts/connections/${metatrader.id}`);
  await m.getByRole("heading", { level: 1, name: metatrader.label }).waitFor();
  await m.getByText(metatrader.lastError, { exact: false }).first().waitFor();
  await m.getByRole("button", { name: "Pair a machine" }).waitFor();
  const x = await overflow(m);
  await m.screenshot({ path: join(OUT, "connection-detail-390.png"), fullPage: true });
  expect(x <= 0, `overflows by ${x}px`);
});

await check("failed reads: provider list and connection detail say so, with a retry", async () => {
  const context = await browser.newContext({
    viewport: { width: 1440, height: 900 },
    colorScheme: "dark",
  });
  await context.addCookies(await desktop.context.cookies());
  const page = await context.newPage();
  await page.goto(`${APP}/dashboard`);
  // Copy the session so the page is signed in, then fail every integrations call.
  const storage = await d.evaluate(() => JSON.stringify(window.localStorage));
  await page.evaluate((s) => {
    for (const [k, v] of Object.entries(JSON.parse(s))) window.localStorage.setItem(k, v);
  }, storage);
  await mockIntegrations(page, { fail: true });

  await open(page, "/accounts/connect");
  await page
    .getByRole("alert")
    .getByText("Could not load the provider list")
    .waitFor({ timeout: 15000 });
  await page.getByRole("button", { name: "Try again" }).waitFor();

  await open(page, `/accounts/connections/${exchange.id}`);
  await page
    .getByRole("heading", { name: "Could not load this connection" })
    .waitFor({ timeout: 15000 });
  const missing = await page.getByText("That connection no longer exists").count();
  expect(missing === 0, "a failed read was reported as a deleted connection");
  await page.screenshot({ path: join(OUT, "connection-detail-failed-1440.png"), fullPage: true });
  await context.close();
});

/* ------------------------------ Personal data ----------------------------- */
// Real app, real sign-in; datasets live in this browser's IndexedDB. The full import →
// save → backtest flow is covered by scripts/e2e/personal-data.mjs.

await check("personal data: datasets, numbered import groups, privacy rail (1440)", async () => {
  await open(d, "/data");
  await d.getByRole("heading", { name: "Your datasets" }).waitFor();
  await d.getByRole("heading", { name: "Import a price file" }).waitFor();
  for (const id of ["import-file", "import-instrument", "import-format", "import-rights"]) {
    expect((await d.locator(`section#${id}`).count()) === 1, `missing import group ${id}`);
  }
  const rail = d.getByRole("complementary", { name: "Privacy and storage" });
  await rail.getByText("Your files never leave this browser.").waitFor();
  await d.getByRole("button", { name: "Validate file" }).click();
  await d.getByRole("alert").getByText("Choose a file first.").waitFor();
  await d.screenshot({ path: join(OUT, "data-1440.png"), fullPage: true });
});

await check("personal data (390): no overflow", async () => {
  await open(m, "/data");
  await m.getByRole("heading", { name: "Import a price file" }).waitFor();
  const x = await overflow(m);
  await m.screenshot({ path: join(OUT, "data-390.png"), fullPage: true });
  expect(x <= 0, `overflows by ${x}px`);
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
