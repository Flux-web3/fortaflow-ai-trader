#!/usr/bin/env node
/**
 * Firefox and WebKit smoke for the Strategy Builder (real auth, local stack, no
 * interception). Chromium runs the full journeys (strategy-builder.mjs); this checks the
 * other two engines render and drive the same screens: sign-in, the three entry points,
 * the staged builder's native controls, the keyword reader and the Pine rights gate.
 *
 *   node scripts/e2e/cross-browser-smoke.mjs <outDir> [firefox,webkit]
 * Needs those browsers installed (CI: npx playwright install --with-deps firefox webkit).
 */
import { createRequire } from "node:module";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { formHydrated } from "./hydrated.mjs";

const require = createRequire(import.meta.url);
const pw = require("playwright");

const OUT = process.argv[2] ?? "e2e-xb-out";
const ENGINES = (process.argv[3] ?? "firefox,webkit").split(",");
mkdirSync(OUT, { recursive: true });
const APP = process.env.E2E_APP_URL ?? "http://127.0.0.1:4319";
const SB = process.env.LOCAL_SUPABASE_URL ?? "";
if (!/^http:\/\/(127\.0\.0\.1|localhost):\d+$/.test(SB)) {
  console.error("LOCAL_SUPABASE_URL (loopback) is required");
  process.exit(2);
}
const A = { email: "trader.a@fortaflow.example.test", password: "local-only-trader-a-1" };
const results = [];

for (const name of ENGINES) {
  const browser = await pw[name].launch();
  const context = await browser.newContext({ viewport: { width: 1280, height: 1000 } });
  const hosts = new Set();
  context.on("request", (r) => {
    const u = new URL(r.url());
    if (/\/(auth|rest)\/v1\//.test(u.pathname)) hosts.add(u.origin);
  });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  const check = async (label, fn) => {
    try {
      await fn();
      results.push({ engine: name, label, pass: true });
      console.log(`PASS  [${name}] ${label}`);
    } catch (e) {
      await page
        .screenshot({ path: join(OUT, `FAIL-${name}-${label.slice(0, 20)}.png`), fullPage: true })
        .catch(() => undefined);
      results.push({
        engine: name,
        label,
        pass: false,
        detail: String(e?.message ?? e).split("\n")[0],
      });
      console.log(`FAIL  [${name}] ${label} — ${String(e?.message ?? e).split("\n")[0]}`);
    }
  };
  // The server-rendered form is on screen before the app hydrates (see hydrated.mjs).
  // Hold back the sign-in screen's module so that gap is wide in every engine.
  await check("sign in when the app hydrates late", async () => {
    const late = await browser.newContext();
    try {
      const p = await late.newPage();
      await p.route(/AuthScreen/, async (route) => {
        await new Promise((done) => setTimeout(done, 3_000));
        await route.continue().catch(() => {});
      });
      await p.goto(`${APP}/login`, { waitUntil: "commit" });
      await p.locator("#email").waitFor();
      await formHydrated(p, "#email");
      await p.locator("#email").fill(A.email);
      await p.locator("#password").fill(A.password);
      await p.getByRole("button", { name: "Sign in", exact: true }).click();
      await p.waitForURL((u) => u.pathname.startsWith("/dashboard"), { timeout: 30_000 });
    } finally {
      await late.close();
    }
  });
  await check("sign in through the app's form", async () => {
    await page.goto(`${APP}/login`, { waitUntil: "networkidle" });
    await formHydrated(page, "#email");
    await page.locator("#email").fill(A.email);
    await page.locator("#password").fill(A.password);
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    await page.waitForURL((u) => u.pathname.startsWith("/dashboard"), { timeout: 30_000 });
    await page.getByRole("button", { name: "Account menu" }).waitFor({ timeout: 30_000 });
  });
  /**
   * Navigate and prove we STAY there. Deliberately no retry: the next step navigates
   * straight after sign-in, the exact moment the late SIGNED_IN update used to re-navigate
   * to /dashboard and abort this goto (PR #30 Firefox CI). A late redirect fails here.
   */
  const go = async (url) => {
    await page.goto(url, { waitUntil: "load" });
    await page.waitForLoadState("networkidle");
    const at = new URL(page.url()).pathname;
    if (at !== new URL(url).pathname)
      throw new Error(`expected ${new URL(url).pathname}, ended on ${at}`);
  };
  await check("three entry points", async () => {
    await go(`${APP}/strategies/new`);
    for (const h of ["Build visually", "Describe strategy", "Import Pine Script"])
      await page.getByRole("heading", { name: h, exact: true }).waitFor();
    const at = new URL(page.url()).pathname;
    if (at !== "/strategies/new") throw new Error(`redirected away to ${at} after rendering`);
  });
  await check("staged builder native controls and the keyword reader", async () => {
    await page.getByRole("button", { name: "Describe a top-down setup" }).click();
    await page
      .getByLabel(/Describe the setup, the lower-timeframe confluence/)
      .fill(
        "GBPUSD: a bullish engulfing on the 4h, then a higher low on M15, then a hammer on M5 to buy.",
      );
    await page.getByRole("button", { name: "Read my description" }).click();
    const setup = page.getByRole("region", { name: /Higher-timeframe setup/ });
    if ((await setup.getByLabel("Setup rule 1 pattern").inputValue()) !== "bullish engulfing")
      throw new Error("setup pattern not read");
    await setup.getByLabel("Setup rule 1 pattern").selectOption("outside bar");
    await page.getByTestId("validation-status").waitFor();
    await page.screenshot({ path: join(OUT, `${name}-staged.png`), fullPage: true });
  });
  await check("Pine import is gated on the rights confirmation", async () => {
    await go(`${APP}/strategies/new`);
    await page.getByRole("button", { name: "Import Pine Script", exact: true }).click();
    await page
      .getByLabel("Paste the script, or choose a file below")
      .fill('//@version=5\nstrategy("x")');
    await page.getByLabel("Execution timeframe (the chart the script runs on)").selectOption("H1");
    if (!(await page.getByRole("button", { name: "Analyse script" }).isDisabled()))
      throw new Error("analyse enabled without rights");
  });
  results.push({
    engine: name,
    label: "only the local stack was called",
    pass: [...hosts].every((h) => h === SB),
  });
  results.push({
    engine: name,
    label: "no uncaught page errors",
    pass: errors.length === 0,
    detail: errors.slice(0, 3).join(" | "),
  });
  await browser.close();
}

writeFileSync(join(OUT, "results.json"), JSON.stringify(results, null, 2));
const failed = results.filter((r) => !r.pass);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
process.exit(failed.length ? 1 : 0);
