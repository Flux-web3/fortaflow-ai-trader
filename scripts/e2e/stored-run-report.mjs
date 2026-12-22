#!/usr/bin/env node
/**
 * REAL-AUTH browser check of a STORED run's report, comparison and stress pages (SPR-06/07).
 * Run seed-stored-runs.ts first; it prints {"base": id, "wider": id}.
 *
 *   node scripts/e2e/stored-run-report.mjs <outDir> '<ids json>' [chromium|firefox|webkit]
 *
 * No request interception. The local stack has no market-data function, so the chart and
 * the stress page must say they cannot load the data — never show a reconstruction as the
 * evaluated input.
 */
import { createRequire } from "node:module";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const require = createRequire(import.meta.url);
const pw = require("playwright");
const OUT = process.argv[2] ?? "e2e-stored-out";
const IDS = JSON.parse(process.argv[3] ?? "{}");
const ENGINE = process.argv[4] ?? "chromium";
mkdirSync(OUT, { recursive: true });
const APP = process.env.E2E_APP_URL ?? "http://127.0.0.1:4319";
const SB = process.env.LOCAL_SUPABASE_URL ?? "";
if (!/^http:\/\/(127\.0\.0\.1|localhost):\d+$/.test(SB) || !IDS.base || !IDS.wider) {
  console.error("LOCAL_SUPABASE_URL (loopback) and the two run ids are required");
  process.exit(2);
}
const results = [];
const browser = await pw[ENGINE].launch();
const page = await (
  await browser.newContext({ viewport: { width: 1400, height: 1100 } })
).newPage();
const errors = [];
page.on("pageerror", (e) => errors.push(e.message));
const check = async (label, fn) => {
  try {
    const detail = await fn();
    results.push({ label, pass: true, detail });
    console.log(`PASS  ${label}${detail ? ` — ${detail}` : ""}`);
  } catch (e) {
    await page
      // Artifact paths may not contain ":" and similar characters.
      .screenshot({
        path: join(OUT, `FAIL-${label.slice(0, 24).replace(/[^a-z0-9-]+/gi, "-")}.png`),
        fullPage: true,
      })
      .catch(() => {});
    results.push({ label, pass: false, detail: String(e?.message ?? e).split("\n")[0] });
    console.log(`FAIL  ${label} — ${String(e?.message ?? e).split("\n")[0]}`);
  }
};

await check("sign in", async () => {
  await page.goto(`${APP}/login`, { waitUntil: "networkidle" });
  // A fill that lands before React hydrates the form is wiped when it hydrates (seen in
  // Firefox CI on PR #35: the failure screenshot shows both fields empty). Only that case is
  // retried: if the fields still hold what was typed, the sign-in itself failed, and so do we.
  for (let attempt = 1; ; attempt++) {
    await page.locator("#email").fill("trader.a@fortaflow.example.test");
    await page.locator("#password").fill("local-only-trader-a-1");
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    const arrived = await page
      .waitForURL((u) => u.pathname.startsWith("/dashboard"), { timeout: 10_000 })
      .then(
        () => true,
        () => false,
      );
    if (arrived) break;
    const wiped =
      (await page
        .locator("#email")
        .inputValue()
        .catch(() => "x")) === "";
    if (!wiped || attempt >= 3) {
      await page.waitForURL((u) => u.pathname.startsWith("/dashboard"), { timeout: 20_000 });
      break;
    }
    console.log(`note  sign-in form was reset before submit (attempt ${attempt}); filling again`);
  }
  // The signed-in app has rendered, so the sign-in navigation is over (as in the smoke).
  await page.getByRole("button", { name: "Account menu" }).waitFor({ timeout: 30_000 });
});

/** Navigate and prove we stay there — no retry, so a stray redirect fails the check. */
async function go(url) {
  await page.goto(url, { waitUntil: "networkidle" });
  const at = new URL(page.url()).pathname;
  if (at !== new URL(url).pathname)
    throw new Error(`expected ${new URL(url).pathname}, ended on ${at}`);
}

await check("report: assumptions and reproducibility panel from the stored records", async () => {
  await go(`${APP}/backtests/${IDS.wider}`);
  const panel = page.getByTestId("run-assumptions");
  await panel.waitFor({ timeout: 30_000 });
  const text = (await panel.textContent()) ?? "";
  for (const want of [
    "Contract (EURUSD@1), lots floored to the step",
    "USD (your choice)",
    "2.5 pips round trip (your value)",
    "per side (default)",
    "FinancingNot modelled",
    "fm-1",
    "Not retained",
    "engine 1.5.0 · ir-1 · cm-1 · fm-1 · sz-1",
  ])
    if (!text.includes(want)) throw new Error(`missing "${want}"`);
  await page
    .getByText(/not a prediction, a guarantee or advice/)
    .first()
    .waitFor();
  await page.screenshot({ path: join(OUT, `${ENGINE}-report.png`), fullPage: true });
});

await check("report: undefined metrics read n/a, never a stand-in number", async () => {
  // 0 trades over a 60-day window: profit factor, Sharpe, CAGR are not defined.
  // The headline cell's value element itself must read n/a (a truncated value is a
  // failure). The headline figures are a StatStrip: one <dl>, a <dt>/<dd> pair per cell.
  for (const label of ["Profit factor", "Win rate", "Max drawdown"]) {
    const tile = page
      .locator("dl > div", { has: page.locator("dt", { hasText: new RegExp(`^${label}$`) }) })
      .first();
    const value = (await tile.locator("dd.type-metric").textContent())?.trim();
    if (value !== "n/a") throw new Error(`${label} tile shows "${value}"`);
  }
  for (const label of ["CAGR", "Sharpe", "Sortino", "Calmar"]) {
    const row = page.locator("div", { has: page.getByText(label, { exact: true }) }).last();
    const t = (await row.textContent()) ?? "";
    if (!t.includes("n/a")) throw new Error(`${label} shows "${t}"`);
  }
  const body = (await page.locator("main").textContent()) ?? "";
  if (/NaN|Infinity|∞/.test(body)) throw new Error("non-finite value on the page");
  return "profit factor, win rate, max drawdown tiles and CAGR, Sharpe, Sortino, Calmar: n/a";
});

await check(
  "report: the chart does not present a re-fetch it could not make as the input",
  async () => {
    await page.getByText("The chart could not load price history.").waitFor({ timeout: 30_000 });
    if (await page.getByTestId("input-verification").count())
      throw new Error("verification shown without data");
  },
);

await check("compare: cost differences are separated from strategy differences", async () => {
  await go(`${APP}/backtests/compare?ids=${IDS.base},${IDS.wider}`);
  const diff = page.getByTestId("assumption-differences");
  await diff.waitFor({ timeout: 30_000 });
  const t = (await diff.textContent()) ?? "";
  // The page lists runs newest first, so the direction depends on run order; both values
  // and the cost label must be present.
  if (
    !/differs in costs \(spread (1\.2 pips round trip → 2\.5|2\.5 pips round trip → 1\.2) pips round trip\)/.test(
      t,
    )
  )
    throw new Error(t);
  if (/strategy version/.test(t)) throw new Error("strategy version listed as a difference");
  await page.screenshot({ path: join(OUT, `${ENGINE}-compare.png`), fullPage: true });
  return t.trim().slice(0, 160);
});

await check("stress: no score; unavailable data is said, not guessed", async () => {
  await go(`${APP}/backtests/${IDS.base}/stress-test`);
  await page.getByText("The scenarios could not run").waitFor({ timeout: 30_000 });
  const body = (await page.locator("main").textContent()) ?? "";
  if (/robustness score|\/ ?100|Overfit|Robust\b/i.test(body))
    throw new Error("score language present");
  await page.screenshot({ path: join(OUT, `${ENGINE}-stress.png`), fullPage: true });
});

results.push({
  label: "no uncaught page errors",
  pass: errors.length === 0,
  detail: errors.slice(0, 2).join(" | "),
});
await browser.close();
writeFileSync(join(OUT, "results.json"), JSON.stringify(results, null, 2));
const failed = results.filter((r) => !r.pass);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
process.exit(failed.length ? 1 : 0);
