#!/usr/bin/env node
/**
 * REAL-AUTH browser E2E for FFR-070 volume alerts, desktop and mobile.
 *
 * Chromium drives the real app (vite dev) against the LOCAL Supabase stack; no request is
 * intercepted. Observations are LABELLED SYNTHETIC and the evaluator runs locally with TEST
 * policy values (scripts/e2e/vie-evaluate.ts): this proves the product mechanics end to end,
 * not market behaviour, and is not staging or production acceptance.
 *
 *   A. Empty states: no rules, then "never evaluated" (not "all quiet").
 *   B. Watchlist and instrument CRUD, with an exact-symbol validation error.
 *   C. Rule create; the stored rule is A's, version 1.
 *   D. Evaluate: the alert list, the evidence page (why it qualified, venues apart, gates,
 *      versions, invalidation, delivery, previous occurrences) and the evaluation log
 *      (including a suppression and its reason). No buy/sell/trade control anywhere.
 *   E. Rule edit bumps the version; switching off is stored.
 *   F. Isolation: user B sees none of it in the app (direct URL = not found) or via PostgREST.
 *   G. Mobile (Pixel 7 emulation): list, evidence and setup fit the screen with no
 *      horizontal overflow, and the evidence is readable.
 *
 * Usage: stack started and env exported, vite dev on :4319 with the local URL and ANON key
 * and VITE_VIE_ALERTS_UI_ENABLED=true (the alerts UI is off without it):
 *   node scripts/e2e/vie-alerts.mjs <outDir>
 */
import { createRequire } from "node:module";
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const require = createRequire(import.meta.url);
const { chromium, devices } = require("playwright");

const OUT = process.argv[2] ?? "e2e-vie-out";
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
  a: {
    id: "aaaaaaaa-0000-4000-8000-00000000000a",
    email: "trader.a@fortaflow.example.test",
    password: "local-only-trader-a-1",
  },
  b: {
    id: "bbbbbbbb-0000-4000-8000-00000000000b",
    email: "trader.b@fortaflow.example.test",
    password: "local-only-trader-b-1",
  },
};

const results = [];
const record = (name, pass, detail = "") => {
  results.push({ name, pass, detail });
  console.log(`${pass ? "PASS" : "FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`);
};
const assert = (ok, msg) => {
  if (!ok) throw new Error(msg);
};
const rest = async (path, init = {}) => {
  const r = await fetch(`${SB}/rest/v1/${path}`, {
    ...init,
    headers: {
      apikey: SERVICE,
      authorization: `Bearer ${SERVICE}`,
      "content-type": "application/json",
      prefer: "return=representation",
      ...(init.headers ?? {}),
    },
  });
  const text = await r.text();
  return text ? JSON.parse(text) : null;
};
const evaluator = (...args) =>
  JSON.parse(
    execFileSync("bun", ["scripts/e2e/vie-evaluate.ts", ...args], { encoding: "utf8" })
      .trim()
      .split("\n")
      .at(-1),
  );

async function cleanup() {
  await rest(`vie_watchlists?user_id=in.(${USERS.a.id},${USERS.b.id})`, { method: "DELETE" });
  evaluator("clean");
}

const browser = await chromium.launch();
const hosts = new Set();
const pageErrors = [];

async function newPage(contextOptions, label) {
  const context = await browser.newContext(contextOptions);
  context.on("request", (r) => {
    const u = new URL(r.url());
    if (/\/(auth|rest|functions|storage)\/v1\//.test(u.pathname)) hosts.add(u.origin);
  });
  const page = await context.newPage();
  page.on("pageerror", (e) => pageErrors.push(`${label}: ${e.message}`));
  return { context, page };
}

function stepper(page, prefix) {
  return async (name, fn) => {
    try {
      const d = await fn();
      record(`${prefix}${name}`, true, typeof d === "string" ? d : "");
    } catch (e) {
      await page
        .screenshot({ path: join(OUT, `FAIL-${prefix}${name.split(".")[0]}.png`), fullPage: true })
        .catch(() => undefined);
      record(
        `${prefix}${name}`,
        false,
        String(e?.message ?? e)
          .split("\n")[0]
          .slice(0, 300),
      );
    }
  };
}

/** Sign in, refilling the form if hydration wiped it (seen in CI on slow first loads). */
async function signIn(page, u) {
  await page.goto(`${APP}/login`, { waitUntil: "networkidle" });
  for (let attempt = 0; attempt < 3; attempt += 1) {
    await page.locator("#email").fill(u.email);
    await page.locator("#password").fill(u.password);
    if ((await page.locator("#email").inputValue()) !== u.email) continue;
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    try {
      await page.waitForURL((url) => url.pathname.startsWith("/dashboard"), { timeout: 20_000 });
      return;
    } catch {
      if ((await page.locator("#email").inputValue()) === u.email)
        throw new Error("sign-in did not complete");
    }
  }
  throw new Error("sign-in form kept resetting");
}
const noOverflow = (page) =>
  page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1);

await cleanup();

/* ---------------------------------------------------------------- desktop */
const desk = await newPage({ viewport: { width: 1280, height: 1000 } }, "desktop");
const page = desk.page;
const step = stepper(page, "desktop ");
let alertId = "";

await step("A1. sign in as A", () => signIn(page, USERS.a));

await step(
  "A1b. flag on (VITE_VIE_ALERTS_UI_ENABLED=true): the navigation links to volume alerts",
  async () => {
    await page
      .locator('a[href="/analytics"]')
      .first()
      .waitFor({ state: "attached", timeout: 20_000 });
    const links = await page.locator('a[href="/vie-alerts"]').count();
    if (links < 1)
      throw new Error("no /vie-alerts link in the navigation; is the flag set for this server?");
  },
);

await step("A2. no rules: says nothing is evaluated until a rule exists", async () => {
  await page.goto(`${APP}/vie-alerts`, { waitUntil: "networkidle" });
  await page.getByText("No alert rules are switched on.").waitFor();
  await page.getByText("No volume alerts yet").waitFor();
  await page
    .getByText(/not a buy or sell signal/)
    .first()
    .waitFor();
  await page.screenshot({ path: join(OUT, "desktop-01-empty.png"), fullPage: true });
});

await step("B1. create a watchlist and add Binance and OKX instruments", async () => {
  await page.goto(`${APP}/vie-alerts/setup`, { waitUntil: "networkidle" });
  await page.locator("#new-watchlist").fill("E2E majors");
  await page.getByRole("button", { name: "Create", exact: true }).click();
  const form = page.getByRole("form", { name: "Add an instrument to E2E majors" });
  await form.waitFor();
  await form.getByLabel("Venue symbol").fill("BTCUSDT");
  await form.getByLabel("Base asset").fill("BTC");
  await form.getByLabel("Quote asset").fill("USDT");
  await form.getByRole("button", { name: "Add instrument" }).click();
  await page
    .getByRole("list", { name: "Instruments in E2E majors" })
    .getByText("BTCUSDT")
    .waitFor();
  await form.getByRole("radio", { name: "OKX" }).click();
  await form.getByText("e.g. BTC-USDT").waitFor();
  await form.getByLabel("Venue symbol").fill("BTC-USDT");
  await form.getByLabel("Base asset").fill("BTC");
  await form.getByLabel("Quote asset").fill("USDT");
  await form.getByRole("button", { name: "Add instrument" }).click();
  await page
    .getByRole("list", { name: "Instruments in E2E majors" })
    .getByText("BTC-USDT")
    .waitFor();
  const items = await rest(
    `vie_watchlist_items?user_id=eq.${USERS.a.id}&select=instrument_id,market_key&order=instrument_id`,
  );
  assert(
    JSON.stringify(items) ===
      JSON.stringify([
        { instrument_id: "binance:spot:BTCUSDT", market_key: "spot:BTC/USDT" },
        { instrument_id: "okx:spot:BTC-USDT", market_key: "spot:BTC/USDT" },
      ]),
    `stored items ${JSON.stringify(items)}`,
  );
});

await step("B2. a suffixed symbol is refused with a reason (never guessed)", async () => {
  const form = page.getByRole("form", { name: "Add an instrument to E2E majors" });
  await form.getByRole("radio", { name: "Binance" }).click();
  await form.getByLabel("Venue symbol").fill("btcusdt.m");
  await form.getByLabel("Base asset").fill("BTC");
  await form.getByLabel("Quote asset").fill("USDT");
  await form.getByRole("button", { name: "Add instrument" }).click();
  await form.getByText("The instrument was not added.").waitFor();
  await form.getByText(/exactly as the venue publishes it/).waitFor();
  const n = await rest(`vie_watchlist_items?user_id=eq.${USERS.a.id}&select=id`);
  assert(n.length === 2, `items after refusal: ${n.length}`);
});

await step("C1. create a rule; stored as A's, version 1, in-app", async () => {
  const form = page.getByRole("form", { name: "New alert rule" });
  await form.getByLabel("Rule name").fill("BTC spot 5m");
  await form.getByLabel("Watchlist").selectOption({ label: "E2E majors (2)" });
  await form.getByLabel("Multiple of the 7-day average").fill("3");
  await form.getByLabel("Cooldown (minutes)").fill("60");
  await form.getByLabel("Expiry (minutes)").fill("30");
  await form.getByRole("button", { name: "Create rule" }).click();
  await page.getByRole("list", { name: "Alert rules" }).getByText("BTC spot 5m").waitFor();
  const rules = await rest(
    `vie_alert_rules?user_id=eq.${USERS.a.id}&select=name,version,channel,min_multiple,enabled`,
  );
  assert(
    rules.length === 1 &&
      rules[0].version === 1 &&
      rules[0].channel === "in_app" &&
      Number(rules[0].min_multiple) === 3,
    JSON.stringify(rules),
  );
  await page.screenshot({ path: join(OUT, "desktop-02-setup.png"), fullPage: true });
});

await step(
  "C2. a rule with no threshold is refused (no default is chosen for the user)",
  async () => {
    const form = page.getByRole("form", { name: "New alert rule" });
    await form.getByLabel("Rule name").fill("No threshold");
    await form.getByLabel("Watchlist").selectOption({ label: "E2E majors (2)" });
    await form.getByLabel("Cooldown (minutes)").fill("60");
    await form.getByLabel("Expiry (minutes)").fill("30");
    await form.getByRole("button", { name: "Create rule" }).click();
    await form.getByText("The rule was not saved.").waitFor();
    const rules = await rest(`vie_alert_rules?user_id=eq.${USERS.a.id}&select=id`);
    assert(rules.length === 1, `rules: ${rules.length}`);
  },
);

await step(
  "A3. rule on, nothing evaluated: says so instead of implying quiet markets",
  async () => {
    await page.goto(`${APP}/vie-alerts`, { waitUntil: "networkidle" });
    await page.getByText("Your rules have not been evaluated yet.").waitFor();
    await page.goto(`${APP}/vie-alerts/log`, { waitUntil: "networkidle" });
    await page.getByText("Nothing has been evaluated yet").waitFor();
  },
);

await step("D1. evaluate synthetic observations (local evaluator, test policy)", async () => {
  // A second watchlist + rule whose instrument has no data at all, to show a suppression.
  const [wl] = await rest("vie_watchlists", {
    method: "POST",
    body: JSON.stringify({ user_id: USERS.a.id, name: "E2E empty feed" }),
  });
  await rest("vie_watchlist_items", {
    method: "POST",
    body: JSON.stringify({
      watchlist_id: wl.id,
      user_id: USERS.a.id,
      venue: "bybit",
      product_type: "linear_perpetual",
      venue_symbol: "ETHUSDT",
      base_asset: "ETH",
      quote_asset: "USDT",
    }),
  });
  await rest("vie_alert_rules", {
    method: "POST",
    body: JSON.stringify({
      user_id: USERS.a.id,
      watchlist_id: wl.id,
      name: "ETH perp 5m",
      timeframe: "5m",
      min_multiple: 3,
      cooldown_minutes: 60,
      expiry_minutes: 30,
    }),
  });
  evaluator("seed", "binance:spot:BTCUSDT=520.5,okx:spot:BTC-USDT=130");
  const r = evaluator("run");
  assert(r.evaluation.status === "succeeded", JSON.stringify(r.evaluation));
  assert(
    r.evaluation.stats["outcome.opened"] === 1 &&
      r.evaluation.stats["outcome.suppressed_missing"] === 1,
    JSON.stringify(r.evaluation.stats),
  );
  assert(r.delivery.stats.delivered === 1, JSON.stringify(r.delivery.stats));
  return JSON.stringify(r.evaluation.stats);
});

await step(
  "D2. the alert list shows the alert, venues apart, synthetic and delivered",
  async () => {
    await page.goto(`${APP}/vie-alerts`, { waitUntil: "networkidle" });
    const card = page.getByRole("list", { name: "Volume alerts" }).getByRole("listitem").first();
    await card.getByRole("link", { name: "BTC/USDT Spot · 5m" }).waitFor();
    await card.getByText("Binance 5.21×").waitFor();
    await card.getByText("Synthetic data").waitFor();
    await card.getByText(/Delivered to your in-app inbox/).waitFor();
    assert(
      (await page.getByText("Your rules have not been evaluated yet.").count()) === 0,
      "still says never evaluated",
    );
    await page.screenshot({ path: join(OUT, "desktop-03-list.png"), fullPage: true });
  },
);

await step("D3. the evidence page explains why it qualified", async () => {
  await page.getByRole("link", { name: "BTC/USDT Spot · 5m" }).click();
  await page.waitForURL(/\/vie-alerts\/[0-9a-f-]{36}$/);
  alertId = page.url().split("/").at(-1);
  await page.getByRole("heading", { name: "Why it qualified" }).waitFor();
  await page.getByText("Built from synthetic test data.").waitFor();
  const binance = page.getByRole("list", { name: "Checks for Binance" });
  await binance.getByText("Reached your multiple").waitFor();
  for (const t of [
    "520.5 USDT",
    "100 USDT",
    "5.21×",
    "2016 of 2016",
    "Below your multiple",
    "1.30×",
  ])
    await page.getByText(t, { exact: true }).first().waitFor();
  for (const t of ["vie.rvol-7d-mean v1", "v1", "arithmetic mean, 7 days", "100 windows"])
    await page.getByText(t, { exact: true }).first().waitFor();
  await page
    .getByText(/no longer met|fewer than 1 venue/)
    .first()
    .waitFor();
  await page.getByText(/Delivered to your in-app inbox/).waitFor();
  await page.getByText("No earlier alert for this market in the last 30 days.").waitFor();
  await page
    .getByText(/not a buy or sell signal/)
    .first()
    .waitFor();
  const tradeControls = await page
    .getByRole("button", { name: /buy|sell|trade|order|long|short/i })
    .count();
  assert(tradeControls === 0, `${tradeControls} trade-like buttons`);
  await page.screenshot({ path: join(OUT, "desktop-04-evidence.png"), fullPage: true });
});

await step(
  "D4. the evaluation log shows the raise and the suppression with its reason",
  async () => {
    await page.goto(`${APP}/vie-alerts/log`, { waitUntil: "networkidle" });
    await page.getByText("Alert raised").first().waitFor();
    await page.getByText("Suppressed: missing data").first().waitFor();
    await page
      .getByText(/Missing is never treated as zero/)
      .first()
      .waitFor();
    await page.screenshot({ path: join(OUT, "desktop-05-log.png"), fullPage: true });
  },
);

await step("E1. editing the threshold bumps the version; switching off is stored", async () => {
  await page.goto(`${APP}/vie-alerts/setup`, { waitUntil: "networkidle" });
  const rules = page.getByRole("list", { name: "Alert rules" });
  await rules
    .getByRole("listitem")
    .filter({ hasText: "BTC spot 5m" })
    .getByRole("button", { name: "Edit" })
    .click();
  const form = page.getByRole("form", { name: "Edit rule BTC spot 5m" });
  await form.getByLabel("Multiple of the 7-day average").fill("4");
  await form.getByRole("button", { name: "Save rule" }).click();
  await rules.getByText("v2").waitFor();
  await rules.getByRole("switch", { name: "Turn off BTC spot 5m" }).click();
  await rules.getByRole("switch", { name: "Turn on BTC spot 5m" }).waitFor();
  const r = await rest(
    `vie_alert_rules?user_id=eq.${USERS.a.id}&name=eq.BTC%20spot%205m&select=version,enabled,min_multiple`,
  );
  assert(
    r[0].version === 2 && r[0].enabled === false && Number(r[0].min_multiple) === 4,
    JSON.stringify(r),
  );
});

await step("F1. user B sees none of A's alerts, rules or watchlists", async () => {
  await desk.context.clearCookies();
  await page.evaluate(() => localStorage.clear());
  await signIn(page, USERS.b);
  await page.goto(`${APP}/vie-alerts`, { waitUntil: "networkidle" });
  await page.getByText("No volume alerts yet").waitFor();
  await page.goto(`${APP}/vie-alerts/${alertId}`, { waitUntil: "networkidle" });
  await page.getByText("Alert not found").waitFor();
  await page.goto(`${APP}/vie-alerts/setup`, { waitUntil: "networkidle" });
  await page.getByText("No watchlists yet").waitFor();
  const token = await page.evaluate(() => {
    const k = Object.keys(localStorage).find((x) => x.endsWith("-auth-token"));
    return k ? JSON.parse(localStorage.getItem(k)).access_token : null;
  });
  assert(token, "no B session");
  for (const t of [
    "vie_alert_events",
    "vie_alert_rules",
    "vie_watchlists",
    "vie_alert_deliveries",
    "vie_alert_evaluations",
  ]) {
    const r = await fetch(`${SB}/rest/v1/${t}?select=id`, {
      headers: { apikey: ANON, authorization: `Bearer ${token}` },
    });
    const body = await r.json();
    assert(
      Array.isArray(body) && body.length === 0,
      `B read ${t}: ${JSON.stringify(body).slice(0, 80)}`,
    );
  }
});
await desk.context.close();

/* ---------------------------------------------------------------- mobile */
const mob = await newPage({ ...devices["Pixel 7"] }, "mobile");
const mstep = stepper(mob.page, "mobile ");
await mstep("G1. sign in as A on a phone", () => signIn(mob.page, USERS.a));
await mstep("G2. alert list fits the screen", async () => {
  await mob.page.goto(`${APP}/vie-alerts`, { waitUntil: "networkidle" });
  await mob.page.getByRole("link", { name: "BTC/USDT Spot · 5m" }).waitFor();
  assert(await noOverflow(mob.page), "horizontal overflow on the alert list");
  await mob.page.screenshot({ path: join(OUT, "mobile-01-list.png"), fullPage: true });
});
await mstep("G3. evidence page is readable and fits", async () => {
  await mob.page.goto(`${APP}/vie-alerts/${alertId}`, { waitUntil: "networkidle" });
  await mob.page.getByRole("heading", { name: "Why it qualified" }).waitFor();
  await mob.page.getByText("5.21×").first().scrollIntoViewIfNeeded();
  assert(await mob.page.getByText("5.21×").first().isVisible(), "multiple not visible");
  assert(await noOverflow(mob.page), "horizontal overflow on the evidence page");
  await mob.page.screenshot({ path: join(OUT, "mobile-02-evidence.png"), fullPage: true });
});
await mstep("G4. setup forms fit and work on a phone", async () => {
  await mob.page.goto(`${APP}/vie-alerts/setup`, { waitUntil: "networkidle" });
  await mob.page.getByRole("form", { name: "Add an instrument to E2E majors" }).waitFor();
  assert(await noOverflow(mob.page), "horizontal overflow on setup");
  await mob.page.screenshot({ path: join(OUT, "mobile-03-setup.png"), fullPage: true });
});
await mob.context.close();

/* ---------------------------------------------------------------- integrity */
record("H1. no uncaught page errors", pageErrors.length === 0, pageErrors.slice(0, 3).join(" | "));
record(
  "H2. every Supabase call went to the local stack",
  [...hosts].every((h) => h === SB),
  [...hosts].join(", "),
);

await cleanup();
await browser.close();
writeFileSync(
  join(OUT, "results.json"),
  JSON.stringify(
    { labelled: "local stack; synthetic observations; test policy values", results },
    null,
    2,
  ),
);
const failed = results.filter((r) => !r.pass).length;
console.log(`\n${results.length - failed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
