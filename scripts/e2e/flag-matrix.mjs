#!/usr/bin/env node
/**
 * REAL-AUTH browser check of every combination of the five client switches: 32 builds, Chromium.
 *
 * For each: only what is switched on shows; nothing that belongs to a switch that is off is ever asked for; no
 * page breaks and no request fails. And in every one of them, a request to delete the account, sent straight to the
 * real function in the state it is deployed in (every setting there but ACCOUNT_DELETION_ENABLED), is refused:
 * nothing in the client can turn deletion on.
 *
 *   node scripts/e2e/flag-matrix.mjs <outDir>      stack at the latest migration, env exported. Starts its own servers.
 */
import { createRequire } from "node:module";
import { spawn } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { formHydrated } from "./hydrated.mjs";

const { chromium } = createRequire(import.meta.url)("playwright");
const OUT = process.argv[2] ?? "e2e-flags-out";
mkdirSync(OUT, { recursive: true });
const SB = process.env.LOCAL_SUPABASE_URL ?? "";
const ANON = process.env.LOCAL_SUPABASE_ANON_KEY ?? "";
const SERVICE = process.env.LOCAL_SUPABASE_SERVICE_ROLE_KEY ?? "";
if (!/^http:\/\/(127\.0\.0\.1|localhost):\d+$/.test(SB) || !ANON || !SERVICE) {
  console.error("the LOCAL_SUPABASE_ variables (loopback) are required");
  process.exit(2);
}
const USER = {
  id: "aaaaaaaa-0000-4000-8000-00000000000a",
  email: "trader.a@fortaflow.example.test",
  password: "local-only-trader-a-1",
};
/** Each switch: what it shows, where, and the names that only it may ask for. */
const SWITCHES = [
  {
    name: "VITE_VIE_ALERTS_UI_ENABLED",
    page: "/journal",
    shows: (page) => page.locator('a[href^="/vie-alerts"]').first(),
    asks: /\/rest\/v1\/(rpc\/)?vie_/,
  },
  {
    name: "VITE_JOURNAL_ATTRIBUTION_UI_ENABLED",
    page: "/journal",
    shows: (page) => page.getByRole("group", { name: "Filter by strategy-version attribution" }),
    asks: /strategy_version_id|journal_import_|journal_entry_events|planned_vs_actual|entered_at/,
  },
  {
    name: "VITE_ACCOUNT_DATA_UI_ENABLED",
    page: "/settings",
    shows: (page) => page.locator("#delete-account"),
    asks: /my_data_coverage|functions\/v1\/account-data/,
  },
  {
    name: "VITE_PRODUCT_MEASUREMENT_ENABLED",
    page: "/settings",
    shows: (page) => page.locator("#measurement"),
    asks: /product_measurement|product_event|presentation_event/,
  },
  {
    name: "VITE_BACKTEST_ATTEMPTS_ENABLED",
    page: "/privacy",
    shows: (page) => page.getByText("We do record each backtest attempt you start"),
    asks: /backtest_attempt/,
  },
];
const PAGES = ["/settings", "/journal", "/privacy"];
const results = [];
const record = (name, pass, detail = "") => {
  results.push({ name, pass, detail });
  console.log(`${pass ? "PASS" : "FAIL"}  ${name}${pass ? "" : ` — ${detail}`}`);
};
const alive = async (url) => {
  for (let i = 0; i < 240; i += 1) {
    if (
      await fetch(url).then(
        (r) => r.status > 0,
        () => false,
      )
    )
      return;
    await new Promise((done) => setTimeout(done, 250));
  }
  throw new Error(`${url} did not start`);
};
const start = (command, args, env) =>
  spawn(command, args, { env: { ...process.env, ...env }, stdio: "ignore", detached: true });
const end = (child) =>
  new Promise((done) => {
    child.once("exit", done);
    process.kill(-child.pid, "SIGTERM");
  });

const ORIGIN = "http://127.0.0.1:4330";
const FN = "http://127.0.0.1:4398";
const deployed = start("bun", ["scripts/e2e/serve-account-data.ts", "4398"], {
  APP_ORIGIN: ORIGIN,
  ACCOUNT_DELETION_ENABLED: "",
});
const browser = await chromium.launch();

async function combination(bits, port) {
  const on = SWITCHES.filter((_, i) => bits & (1 << i));
  const label = on.map((s) => s.name.replace(/^VITE_|_(UI_)?ENABLED$/g, "")).join(" + ") || "none";
  const env = { VITE_SUPABASE_URL: SB, VITE_SUPABASE_ANON_KEY: ANON };
  for (const s of SWITCHES) env[s.name] = on.includes(s) ? "true" : "";
  const app = `http://127.0.0.1:${port}`;
  const server = start(
    "npx",
    ["vite", "dev", "--strictPort", "--host", "127.0.0.1", "--port", `${port}`],
    env,
  );
  const wrong = [];
  try {
    await alive(`${app}/login`);
    const context = await browser.newContext();
    const page = await context.newPage();
    const asked = [];
    let token = "";
    page.on("pageerror", (error) => wrong.push(`page error: ${error.message}`));
    page.on("request", (request) => {
      if (!request.url().startsWith(SB)) return;
      asked.push(`${request.url()} ${request.postData() ?? ""}`);
      token = /^Bearer (ey.+)$/.exec(request.headers().authorization ?? "")?.[1] ?? token;
    });
    page.on("response", (response) => {
      if (response.url().startsWith(`${SB}/rest/`) && response.status() >= 400)
        wrong.push(`HTTP ${response.status()} ${new URL(response.url()).pathname}`);
    });
    await page.goto(`${app}/login`);
    await formHydrated(page, 'input[type="email"]');
    await page.fill('input[type="email"]', USER.email);
    await page.fill('input[type="password"]', USER.password);
    await page.keyboard.press("Enter");
    await page.waitForURL((url) => !url.pathname.startsWith("/login"), { timeout: 30_000 });
    for (const path of PAGES) {
      await page.goto(`${app}${path}`);
      await page.waitForLoadState("networkidle");
      for (const s of SWITCHES.filter((one) => one.page === path)) {
        const expected = on.includes(s);
        const shown = await s
          .shows(page)
          .waitFor({ state: "attached", timeout: expected ? 20_000 : 300 })
          .then(
            () => true,
            () => false,
          );
        if (shown !== expected)
          wrong.push(`${s.name} is ${expected ? "on" : "off"}, but it shows ${shown}`);
      }
    }
    for (const s of SWITCHES.filter((one) => !on.includes(one))) {
      const hit = asked.find((text) => s.asks.test(text));
      if (hit) wrong.push(`${s.name} is off, but the app asked ${hit.slice(0, 160)}`);
    }
    if (asked.length < 5 || !token)
      wrong.push("the app asked for almost nothing: this proves nothing");
    const refused = await fetch(`${FN}/`, {
      method: "POST",
      headers: {
        origin: ORIGIN,
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ action: "delete", confirmEmail: USER.email }),
    });
    const said = await refused.text();
    if (refused.status !== 503 || !said.includes("paused"))
      wrong.push(`deletion answered ${refused.status} ${said}`);
    await context.close();
  } catch (error) {
    wrong.push(String(error).slice(0, 300));
  } finally {
    await end(server);
  }
  record(`switches on: ${label}`, wrong.length === 0, [...new Set(wrong)].join("; "));
}

try {
  await alive(FN);
  const todo = Array.from({ length: 1 << SWITCHES.length }, (_, bits) => bits);
  const worker = async (port) => {
    while (todo.length) await combination(todo.shift(), port);
  };
  await Promise.all([4330, 4331, 4332, 4333].map(worker));
  const there = await fetch(`${SB}/auth/v1/admin/users/${USER.id}`, {
    headers: { apikey: SERVICE, authorization: `Bearer ${SERVICE}` },
  });
  record("after all of them the account is still there", there.status === 200, `${there.status}`);
} finally {
  await browser.close();
  await end(deployed);
}
writeFileSync(join(OUT, "results.json"), JSON.stringify(results, null, 2));
const failed = results.filter((r) => !r.pass).length;
console.log(`${results.length - failed}/${results.length} checks passed`);
process.exit(failed || results.length !== 33 ? 1 : 0);
