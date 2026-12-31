#!/usr/bin/env node
/**
 * REAL-AUTH browser E2E: the FFR-070 volume-alerts UI with its flag ABSENT.
 *
 * This is the state a production build made from main is in until someone sets
 * VITE_VIE_ALERTS_UI_ENABLED=true for it. The app runs (vite dev, flag unset) against the
 * LOCAL Supabase stack, where the alert tables DO exist: so "no alert request" below means
 * the UI never asked, not that the tables were missing. No request is intercepted; every
 * request the page makes is recorded.
 *
 *   A. Signed in, the navigation (desktop rail and mobile) has no "Volume alerts" entry and
 *      no link to /vie-alerts anywhere on the page.
 *   B. Direct navigation to /vie-alerts, /log, /setup and an alert id: the app's standard
 *      "Page not found" page, nothing from the alerts UI, and ZERO requests to vie_* tables
 *      or RPCs, both on a full page load (SSR + hydration) and on client-side navigation.
 *   C. No console error mentions an alert table.
 *
 * Usage: stack started and env exported, vite dev on :4320 WITHOUT VITE_VIE_ALERTS_UI_ENABLED:
 *   node scripts/e2e/vie-alerts-disabled.mjs <outDir>
 */
import { createRequire } from "node:module";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const require = createRequire(import.meta.url);
const { chromium, devices } = require("playwright");

const OUT = process.argv[2] ?? "e2e-vie-disabled-out";
mkdirSync(OUT, { recursive: true });
const APP = process.env.E2E_APP_URL ?? "http://127.0.0.1:4320";
const SB = process.env.LOCAL_SUPABASE_URL ?? "";
const SERVICE = process.env.LOCAL_SUPABASE_SERVICE_ROLE_KEY ?? "";
if (!/^http:\/\/(127\.0\.0\.1|localhost):\d+$/.test(SB) || !SERVICE) {
  console.error("LOCAL_SUPABASE_URL (loopback) and LOCAL_SUPABASE_SERVICE_ROLE_KEY are required");
  process.exit(2);
}
const USER = { email: "trader.a@fortaflow.example.test", password: "local-only-trader-a-1" };
const PATHS = [
  "/vie-alerts",
  "/vie-alerts/log",
  "/vie-alerts/setup",
  "/vie-alerts/00000000-0000-4000-8000-0000000000aa",
];
const ALERT_REQUEST = /\/rest\/v1\/(rpc\/)?vie_/;

const results = [];
const record = (name, pass, detail = "") => {
  results.push({ name, pass, detail });
  console.log(`${pass ? "PASS" : "FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`);
};

// Precondition: this database has the alert tables, so silence is the UI's doing.
{
  const r = await fetch(`${SB}/rest/v1/vie_alert_rules?select=id&limit=1`, {
    headers: { apikey: SERVICE, authorization: `Bearer ${SERVICE}` },
  });
  record(
    "precondition: the local database has the alert tables",
    r.status === 200,
    `HTTP ${r.status}`,
  );
}

async function signIn(page) {
  await page.goto(`${APP}/login`, { waitUntil: "networkidle" });
  for (let attempt = 0; attempt < 3; attempt += 1) {
    await page.locator("#email").fill(USER.email);
    await page.locator("#password").fill(USER.password);
    if ((await page.locator("#email").inputValue()) !== USER.email) continue;
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    try {
      await page.waitForURL((url) => url.pathname.startsWith("/dashboard"), { timeout: 20_000 });
      return;
    } catch {
      if ((await page.locator("#email").inputValue()) === USER.email)
        throw new Error("sign-in did not complete");
    }
  }
  throw new Error("sign-in form kept resetting");
}

async function journey(label, contextOptions) {
  const browser = await chromium.launch();
  const context = await browser.newContext(contextOptions);
  const page = await context.newPage();
  const alertRequests = [];
  const consoleErrors = [];
  page.on("request", (req) => {
    if (ALERT_REQUEST.test(req.url())) alertRequests.push(`${req.method()} ${req.url()}`);
  });
  page.on("console", (msg) => {
    if (msg.type() === "error") consoleErrors.push(msg.text());
  });
  try {
    await signIn(page);
    await page.waitForLoadState("networkidle");
    // The app shell renders once the session has hydrated. Wait for the navigation itself
    // (Analytics sits in the same group as Volume alerts) so the check below is not vacuous.
    await page
      .locator('a[href="/analytics"]')
      .first()
      .waitFor({ state: "attached", timeout: 20_000 });
    const navLinks = await page.locator('a[href="/analytics"]').count();
    const links = await page.locator('a[href^="/vie-alerts"]').count();
    const label1 = await page.getByText("Volume alerts", { exact: true }).count();
    record(
      `${label}: navigation is rendered and has no volume-alerts entry`,
      navLinks > 0 && links === 0 && label1 === 0,
      `analyticsLinks=${navLinks} vieAlertLinks=${links} labels=${label1}`,
    );

    for (const path of PATHS) {
      const before = alertRequests.length;
      await page.goto(`${APP}${path}`, { waitUntil: "networkidle" });
      const notFound = await page.getByRole("heading", { name: "Page not found" }).isVisible();
      const leaked = await page
        .getByText(/Evaluation log|Watchlists & rules|Set up a rule|volume alerts/i)
        .count();
      record(
        `${label}: full load of ${path} is the standard not-found page`,
        notFound && leaked === 0,
        `notFound=${notFound} alertUiText=${leaked}`,
      );
      record(
        `${label}: full load of ${path} sends no alert request`,
        alertRequests.length === before,
        alertRequests.slice(before).join(", "),
      );
    }

    // Client-side navigation (no reload): from the dashboard, through the router.
    await page.goto(`${APP}/dashboard`, { waitUntil: "networkidle" });
    for (const path of PATHS) {
      const before = alertRequests.length;
      await page.evaluate((p) => {
        window.history.pushState({}, "", p);
        window.dispatchEvent(new PopStateEvent("popstate"));
      }, path);
      await page.waitForLoadState("networkidle");
      await page.waitForTimeout(500);
      const notFound = await page.getByRole("heading", { name: "Page not found" }).isVisible();
      record(
        `${label}: in-app navigation to ${path} is not found, with no alert request`,
        notFound && alertRequests.length === before,
        `notFound=${notFound} ${alertRequests.slice(before).join(", ")}`,
      );
    }
    await page.screenshot({ path: join(OUT, `${label}-not-found.png`), fullPage: true });

    const tableErrors = consoleErrors.filter((t) => /vie_|vie-alert/i.test(t));
    record(
      `${label}: no console error mentions an alert table`,
      tableErrors.length === 0,
      tableErrors.join(" | "),
    );
    record(
      `${label}: zero alert requests in the whole journey`,
      alertRequests.length === 0,
      alertRequests.join(", "),
    );
  } catch (e) {
    record(`${label}: journey completed`, false, String(e));
  } finally {
    await browser.close();
  }
}

await journey("desktop", { viewport: { width: 1440, height: 900 } });
await journey("mobile", { ...devices["Pixel 7"] });

writeFileSync(join(OUT, "results.json"), JSON.stringify(results, null, 2));
const failed = results.filter((r) => !r.pass).length;
console.log(`\n${results.length - failed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
