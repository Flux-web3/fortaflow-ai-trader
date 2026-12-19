#!/usr/bin/env node
/**
 * Layout regression sweep: public pages and the signed-in app at phone, tablet and
 * desktop widths, in both colour schemes. A page fails if it scrolls sideways (an element
 * pokes past the viewport and no ancestor clips or scrolls it) or throws an uncaught error.
 * A full-page screenshot of every page, width and scheme goes to <outDir>, so a reviewer
 * can compare a change against the last run by eye.
 *
 * The signed-in app uses a stubbed Supabase. Nothing real is contacted: /auth/v1/user and
 * /rest/v1/profiles return one onboarded user and every other REST or function call
 * returns []. So this checks the empty states and layout, not data. Start the dev server
 * against the stub origin first:
 *
 *   VITE_SUPABASE_URL=http://127.0.0.1:59999 VITE_SUPABASE_ANON_KEY=e2e-anon \
 *     npx vite dev --port 4318 --strictPort
 *   node scripts/e2e/layout-regression.mjs <outDir>
 *
 * E2E_APP_URL overrides the app origin (default http://127.0.0.1:4318).
 */
import { createRequire } from "node:module";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const require = createRequire(import.meta.url);
const { chromium } = require("playwright");

const OUT = process.argv[2] ?? "e2e-layout-out";
mkdirSync(OUT, { recursive: true });
const APP = process.env.E2E_APP_URL ?? "http://127.0.0.1:4318";
const SB = "http://127.0.0.1:59999";
const WIDTHS = [375, 768, 1440];
const SCHEMES = ["dark", "light"];
const PUBLIC = ["/", "/login", "/signup", "/privacy", "/terms"];
const APP_ROUTES = [
  "/dashboard",
  "/strategies",
  "/strategies/new",
  "/backtests",
  "/journal",
  "/alerts",
  "/accounts",
  "/settings",
  "/copilot",
];

const USER = { id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", email: "layout@example.test" };
const session = {
  access_token: `token-${USER.id}`,
  refresh_token: "r",
  token_type: "bearer",
  expires_in: 3600,
  expires_at: Math.floor(Date.now() / 1000) + 3600,
  user: {
    id: USER.id,
    email: USER.email,
    aud: "authenticated",
    role: "authenticated",
    app_metadata: {},
    user_metadata: {},
    created_at: "2026-11-01T00:00:00Z",
  },
};

async function stubSupabase(context) {
  const cors = { "access-control-allow-origin": "*" };
  await context.route(`${SB}/**`, (route) => {
    const req = route.request();
    if (req.method() === "OPTIONS") {
      return route.fulfill({
        status: 204,
        headers: {
          ...cors,
          "access-control-allow-headers": "*",
          "access-control-allow-methods": "*",
        },
      });
    }
    const path = new URL(req.url()).pathname;
    const body =
      path === "/auth/v1/user"
        ? session.user
        : path === "/rest/v1/profiles"
          ? { id: USER.id, email: USER.email, name: "Layout", initials: "L", onboarded: true }
          : [];
    return route.fulfill({
      status: 200,
      contentType: "application/json",
      headers: cors,
      body: JSON.stringify(body),
    });
  });
}

function overflowing() {
  const vw = document.documentElement.clientWidth;
  const out = [];
  for (const el of document.querySelectorAll("body *")) {
    const r = el.getBoundingClientRect();
    if (r.width === 0 || r.right <= vw + 1) continue;
    let clipped = false;
    for (let p = el.parentElement; p; p = p.parentElement) {
      if (/(auto|scroll|hidden|clip)/.test(getComputedStyle(p).overflowX)) {
        clipped = true;
        break;
      }
    }
    if (!clipped) out.push(`${el.tagName.toLowerCase()} right=${Math.round(r.right)}`);
  }
  return out.slice(0, 5);
}

const failures = [];
const browser = await chromium.launch();
for (const scheme of SCHEMES) {
  for (const width of WIDTHS) {
    const context = await browser.newContext({
      viewport: { width, height: 900 },
      colorScheme: scheme,
    });
    // The theme lives in a cookie the server reads, so set it before the first paint.
    await context.addCookies([{ name: "theme", value: scheme, url: APP }]);
    await stubSupabase(context);
    const page = await context.newPage();
    const errors = [];
    page.on("pageerror", (e) => errors.push(e.message));
    await page.goto(`${APP}/login`);
    await page.evaluate(([k]) => localStorage.removeItem(k), ["sb-127-auth-token"]);

    const visit = async (path) => {
      errors.length = 0;
      await page.goto(APP + path, { waitUntil: "networkidle" });
      await page.waitForTimeout(300);
      const over = await page.evaluate(overflowing);
      const file = `${path === "/" ? "home" : path.slice(1).replaceAll("/", "_")}-${width}-${scheme}.png`;
      await page.screenshot({ path: join(OUT, file), fullPage: true });
      const ok = over.length === 0 && errors.length === 0;
      if (!ok) failures.push({ path, width, scheme, overflow: over, errors: [...errors] });
      console.log(`${ok ? "ok  " : "FAIL"} ${path} ${width} ${scheme}`);
    };

    for (const path of PUBLIC) await visit(path);
    await page.evaluate(
      ([k, v]) => localStorage.setItem(k, v),
      ["sb-127-auth-token", JSON.stringify(session)],
    );
    for (const path of APP_ROUTES) await visit(path);
    await context.close();
  }
}
await browser.close();

writeFileSync(join(OUT, "layout-report.json"), JSON.stringify({ failures }, null, 2));
if (failures.length) {
  console.error(`\n${failures.length} layout failure(s); see ${join(OUT, "layout-report.json")}`);
  process.exit(1);
}
console.log("\nNo horizontal overflow and no uncaught errors.");
