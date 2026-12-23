#!/usr/bin/env node
/**
 * The browser contacts our own app and our own database project, and nobody else.
 *
 * Opens the public pages and, unless "public" is given, signs in for real and opens the main
 * signed-in ones. Every request to any other host is blocked and recorded, so this proves two
 * things at once: no page asks for one, and every page works when Google's font hosts cannot
 * be reached. It also proves the bundled fonts load and are the ones being drawn.
 *
 *   node scripts/e2e/external-requests.mjs <outDir> [chromium,firefox,webkit] [public]
 */
import { createRequire } from "node:module";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { formHydrated } from "./hydrated.mjs";

const pw = createRequire(import.meta.url)("playwright");
const OUT = process.argv[2] ?? "e2e-external-out";
const ENGINES = (process.argv[3] ?? "chromium").split(",");
const PUBLIC_ONLY = process.argv[4] === "public";
const APP = process.env.E2E_APP_URL ?? "http://127.0.0.1:4320";
const SB = process.env.LOCAL_SUPABASE_URL ?? "";
if (!PUBLIC_ONLY && !/^http:\/\/(127\.0\.0\.1|localhost):\d+$/.test(SB)) {
  console.error("LOCAL_SUPABASE_URL (loopback) is required, or pass 'public'");
  process.exit(2);
}
mkdirSync(OUT, { recursive: true });

const A = { email: "trader.a@fortaflow.example.test", password: "local-only-trader-a-1" };
const FAMILIES = ["Hanken Grotesk Variable", "Inter Variable", "JetBrains Mono Variable"];
const PUBLIC = ["/", "/login", "/signup", "/privacy", "/terms"];
const SIGNED_IN = [
  "/dashboard",
  "/strategies",
  "/strategies/new",
  "/backtests",
  "/journal",
  "/analytics",
  "/copilot",
  "/accounts",
  "/alerts",
  "/data",
  "/settings",
];
const own = new Set([APP, ...(SB ? [SB] : [])].map((url) => new URL(url).host));
const results = [];

for (const engine of ENGINES) {
  const browser = await pw[engine].launch();
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const outside = [];
  const failedFonts = [];
  const loaded = new Set();
  const isOutside = (url) => /^(https?|wss?):/.test(url) && !own.has(new URL(url).host);
  await context.route(
    (url) => isOutside(url.href),
    (route) => {
      outside.push(route.request().url());
      return route.abort();
    },
  );
  context.on("requestfailed", (r) => {
    if (r.resourceType() === "font" && !isOutside(r.url())) failedFonts.push(r.url());
  });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));

  const check = async (label, fn) => {
    let detail = null;
    try {
      await fn();
    } catch (e) {
      detail = String(e?.message ?? e).split("\n")[0];
      await page.screenshot({ path: join(OUT, `FAIL-${engine}-${results.length}.png`) });
    }
    results.push({ engine, label, pass: detail === null, detail });
    console.log(`${detail === null ? "PASS " : "FAIL "} [${engine}] ${label} ${detail ?? ""}`);
  };

  /**
   * Wait for the page to finish loading its scripts. Late requests are recorded too, and
   * leaving earlier makes Firefox abort the next navigation and WebKit report the cancelled
   * import as a page error.
   */
  const settled = () => page.waitForLoadState("networkidle");
  const visit = async (path) => {
    await page.goto(APP + path, { waitUntil: "load" });
    await page.locator("h1").first().waitFor({ timeout: 30_000 });
    await settled();
    const seen = await page.evaluate(async () => {
      await document.fonts.ready;
      const faces = [...document.fonts];
      return {
        at: location.pathname,
        loaded: faces.filter((f) => f.status === "loaded").map((f) => f.family),
        failed: faces.filter((f) => f.status === "error").map((f) => f.family),
        body: getComputedStyle(document.body).fontFamily,
      };
    });
    if (seen.at !== path) throw new Error(`ended on ${seen.at}`);
    if (seen.failed.length) throw new Error(`font failed: ${seen.failed.join(", ")}`);
    if (!/^["']?Inter Variable/.test(seen.body)) throw new Error(`body font is ${seen.body}`);
    for (const family of seen.loaded) loaded.add(family.replace(/["']/g, ""));
    if (!seen.loaded.some((f) => f.includes("Inter Variable"))) throw new Error("Inter not loaded");
  };

  for (const path of PUBLIC) await check(`${path} renders with our own fonts`, () => visit(path));

  if (!PUBLIC_ONLY) {
    await check("sign in", async () => {
      await page.goto(`${APP}/login`, { waitUntil: "load" });
      await settled();
      await formHydrated(page, "#email");
      await page.locator("#email").fill(A.email);
      await page.locator("#password").fill(A.password);
      await page.getByRole("button", { name: "Sign in", exact: true }).click();
      await page.waitForURL((u) => u.pathname.startsWith("/dashboard"), { timeout: 30_000 });
      await page.getByRole("button", { name: "Account menu" }).waitFor({ timeout: 30_000 });
      await settled();
    });
    for (const path of SIGNED_IN)
      await check(`${path} renders with our own fonts`, () => visit(path));
  }

  await check("each of the three fonts was loaded and drawn", async () => {
    // A local fallback has other widths, so equal widths would mean the font is not in use.
    const same = await page.evaluate(async (families) => {
      const ctx = document.createElement("canvas").getContext("2d");
      const width = (font) => {
        ctx.font = `600 40px ${font}`;
        return ctx.measureText("Risk 1,234.56 — Wgmi").width;
      };
      await Promise.all(families.map((f) => document.fonts.load(`600 40px "${f}"`)));
      return families.filter(
        (f) =>
          width(`"${f}", serif`) === width("serif") || !document.fonts.check(`600 40px "${f}"`),
      );
    }, FAMILIES);
    if (same.length) throw new Error(`not drawn: ${same.join(", ")}`);
    if (failedFonts.length) throw new Error(`failed: ${failedFonts.join(", ")}`);
  });
  await check("no request went to any other host", async () => {
    if (outside.length) throw new Error([...new Set(outside)].slice(0, 5).join(" "));
  });
  await check("no page error", async () => {
    if (errors.length) throw new Error(errors[0]);
  });
  console.log(`      [${engine}] fonts loaded by pages: ${[...loaded].sort().join(", ")}`);
  await browser.close();
}

const failed = results.filter((r) => !r.pass).length;
writeFileSync(join(OUT, "results.json"), JSON.stringify(results, null, 2));
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
