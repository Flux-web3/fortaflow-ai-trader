// Shared helpers for the Sprint 03 local browser acceptance journeys.
const { chromium } = require("playwright");
const { execFileSync } = require("node:child_process");
const path = require("node:path");

const APP = "http://127.0.0.1:5179";
const STACK = "http://127.0.0.1:54390";
const OUT = process.env.EVIDENCE_DIR ?? path.join(__dirname, "evidence");
const PASSWORD = "local-acceptance-pw";

const sql = (q) =>
  execFileSync(
    "psql",
    [
      "-h",
      process.env.PGHOST ?? "/tmp",
      "-p",
      process.env.PGPORT ?? "55418",
      "-U",
      process.env.PGUSER ?? "postgres",
      "-d",
      process.env.STACK_DB ?? "e2e",
      "-XtA",
      "-c",
      q,
    ],
    {
      encoding: "utf8",
    },
  ).trim();

async function setMode(m) {
  const r = await fetch(`${STACK}/__mode`, { method: "POST", body: JSON.stringify(m) });
  return r.json();
}

const results = [];
function check(name, ok, detail = "") {
  results.push({ name, ok: Boolean(ok), detail });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? " — " + detail : ""}`);
}

async function browser(viewport = { width: 1280, height: 900 }) {
  const b = await chromium.launch();
  const ctx = await b.newContext({ viewport, deviceScaleFactor: 1 });
  const page = await ctx.newPage();
  const consoleErrors = [];
  page.on("pageerror", (e) => consoleErrors.push(String(e)));
  page.on("console", (m) => {
    if (m.type() === "error") consoleErrors.push(m.text());
  });
  return { b, ctx, page, consoleErrors };
}

async function signIn(page, email) {
  await page.goto(`${APP}/login`, { waitUntil: "networkidle" });
  await page.waitForTimeout(500);
  await page.fill("#email", email);
  await page.fill("#password", PASSWORD);
  await page.click('button[type="submit"]');
  await page.waitForURL((u) => !u.pathname.startsWith("/login"), { timeout: 20000 });
}

async function shot(page, name) {
  require("node:fs").mkdirSync(OUT, { recursive: true });
  await page.screenshot({ path: path.join(OUT, `${name}.png`), fullPage: true });
}

function summary(label) {
  const failed = results.filter((r) => !r.ok);
  console.log(`\n${label}: ${results.length - failed.length}/${results.length} passed`);
  require("node:fs").writeFileSync(
    path.join(OUT, `${label}.json`),
    JSON.stringify({ label, at: new Date().toISOString(), results }, null, 2),
  );
  process.exitCode = failed.length ? 1 : 0;
}

module.exports = { APP, STACK, OUT, sql, setMode, check, browser, signIn, shot, summary, results };
