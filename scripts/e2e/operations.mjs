#!/usr/bin/env node
/**
 * REAL-AUTH browser E2E for SPR-09, in two modes:
 *
 *   on   VITE_ACCOUNT_DATA_UI_ENABLED, VITE_BACKTEST_ATTEMPTS_ENABLED and
 *        VITE_PRODUCT_MEASUREMENT_ENABLED = true, database at the latest migration, and the
 *        real account-data function served by serve-account-data.ts on :4399.
 *   off  the production default (all unset) against a database rebuilt at 0024, which is
 *        production's migration. The app must never ask for anything SPR-09 adds.
 *
 * Both walk the main screens at 375, 768 (dark theme) and 1440 px (no sideways scrolling, axe finds no
 * serious or critical problem) and drive a backtest by keyboard: cancel it, then run it.
 * Only the price provider is replaced, with synthetic bars. Automated checks do not
 * establish WCAG conformance; docs/operations/release-readiness.md lists what is manual.
 *
 *   node scripts/e2e/operations.mjs <outDir> on|off
 *   node scripts/e2e/operations.mjs <outDir> delete firefox|webkit    export and deletion only
 */
import { createRequire } from "node:module";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createHmac, randomUUID } from "node:crypto";
import { formHydrated } from "./hydrated.mjs";

const require = createRequire(import.meta.url);
const playwright = require("playwright");
const AXE = readFileSync(require.resolve("axe-core/axe.min.js"), "utf8");

const OUT = process.argv[2] ?? "e2e-operations-out";
const ONLY_DELETE = process.argv[3] === "delete";
const ON = process.argv[3] === "on" || ONLY_DELETE;
const chromium = playwright[process.argv[4] ?? "chromium"];
mkdirSync(OUT, { recursive: true });
const APP = process.env.E2E_APP_URL ?? `http://127.0.0.1:${ON ? 4323 : 4324}`;
const FN = process.env.E2E_ACCOUNT_DATA_URL ?? "http://127.0.0.1:4399";
const SB = process.env.LOCAL_SUPABASE_URL ?? "";
const SERVICE = process.env.LOCAL_SUPABASE_SERVICE_ROLE_KEY ?? "";
if (!/^http:\/\/(127\.0\.0\.1|localhost):\d+$/.test(SB) || !SERVICE) {
  console.error("LOCAL_SUPABASE_URL (loopback) and LOCAL_SUPABASE_SERVICE_ROLE_KEY are required");
  process.exit(2);
}
const A = {
  id: "aaaaaaaa-0000-4000-8000-00000000000a",
  email: "trader.a@fortaflow.example.test",
  password: "local-only-trader-a-1",
  strategyId: "aaaaaaaa-5555-4000-8000-00000000000a",
  versionId: "aaaaaaaa-6666-4000-8000-00000000000a",
};
const NEW_NAMES =
  /backtest_attempt|account_deletion|account-data|account_footprint|my_data_coverage|product_event|product_measurement|presentation_event|ops_health|ops_threshold/;

const results = [];
const record = (name, pass, detail = "") => {
  results.push({ name, pass, detail });
  console.log(`${pass ? "PASS" : "FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`);
};
const admin = (path, init = {}) =>
  fetch(`${SB}${path}`, {
    ...init,
    headers: {
      apikey: SERVICE,
      authorization: `Bearer ${SERVICE}`,
      "content-type": "application/json",
      ...init.headers,
    },
  });
const rows = async (path) => {
  const res = await admin(`/rest/v1/${path}`);
  if (!res.ok) throw new Error(`${path}: HTTP ${res.status}`);
  return res.json();
};

/** SQL on the local container, for what no API can do: make a stray copy. */
const database = (sql) => {
  const names = execFileSync("docker", ["ps", "--format", "{{.Names}}"], { encoding: "utf8" });
  const container = names.split("\n").find((name) => name.startsWith("supabase_db_"));
  const psql = "psql -h 127.0.0.1 -U postgres -XqAt -v ON_ERROR_STOP=1 -c".split(" ");
  execFileSync("docker", ["exec", "-e", "PGPASSWORD=postgres", container, ...psql, sql]);
};

/** The six digits an authenticator app shows (RFC 6238). */
function totp(secret, at = Date.now()) {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  const bits = [...secret.replace(/=+$/, "")]
    .map((c) => alphabet.indexOf(c).toString(2).padStart(5, "0"))
    .join("");
  const key = Buffer.from(bits.match(/.{8}/g).map((b) => parseInt(b, 2)));
  const step = Buffer.alloc(8);
  step.writeBigUInt64BE(BigInt(Math.floor(at / 30_000)));
  const mac = createHmac("sha1", key).update(step).digest();
  const from = mac.at(-1) & 15;
  return String((mac.readUInt32BE(from) & 0x7fffffff) % 1_000_000).padStart(6, "0");
}
const asJson = (part) => JSON.parse(Buffer.from(part, "base64url").toString());
/** The same token as if Google had signed the person in, made with the local stack's own key. */
function fromGoogle(jwt) {
  const claims = asJson(jwt.split(".")[1]);
  claims.amr = [{ method: "oauth", timestamp: Math.floor(Date.now() / 1000) }];
  const encode = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const text = `${encode({ alg: "HS256", typ: "JWT" })}.${encode(claims)}`;
  const mac = createHmac("sha256", process.env.LOCAL_SUPABASE_JWT_SECRET ?? "").update(text);
  return `${text}.${mac.digest("base64url")}`;
}
/** Somebody new, who has finished onboarding. */
async function newPerson(prefix) {
  const login = {
    email: `${prefix}-${randomUUID()}@fortaflow.example.test`,
    password: randomUUID(),
  };
  const made = await (
    await admin("/auth/v1/admin/users", {
      method: "POST",
      body: JSON.stringify({ ...login, email_confirm: true }),
    })
  ).json();
  await admin(`/rest/v1/profiles?id=eq.${made.id}`, {
    method: "PATCH",
    body: JSON.stringify({ onboarded: true }),
  });
  return { ...login, id: made.id };
}
const passwordSession = async (who) =>
  (
    await admin("/auth/v1/token?grant_type=password", {
      method: "POST",
      body: JSON.stringify({ email: who.email, password: who.password }),
    })
  ).json();
const exists = async (id) => (await admin(`/auth/v1/admin/users/${id}`)).status === 200;

const HOUR = 3_600_000;
function bars(from, to) {
  const out = [];
  let price = 1.124;
  let s = 11;
  const rand = () => (s = (s * 16807) % 2147483647) / 2147483647;
  for (let t = Date.parse(from); t < Date.parse(to); t += HOUR) {
    if ([0, 6].includes(new Date(t).getUTCDay())) continue;
    const open = price;
    price *= 1 + (rand() - 0.5) * 0.003 + 0.00004 * Math.sin(t / (HOUR * 30));
    out.push([t, open, Math.max(open, price) * 1.0006, Math.min(open, price) * 0.9994, price, 0]);
  }
  return out;
}

const browser = await chromium.launch();
const named = [];
const failed = [];
let restRequests = 0;
/** "answer" returns bars; "hang" never answers. */
let provider = "answer";

async function session(who, viewport = { width: 1440, height: 1000 }) {
  const context = await browser.newContext({
    viewport,
    acceptDownloads: true,
    reducedMotion: "reduce",
  });
  const page = await context.newPage();
  page.on("request", (req) => {
    if (!req.url().startsWith(SB)) return;
    restRequests += 1;
    if (NEW_NAMES.test(`${decodeURIComponent(req.url())} ${req.postData() ?? ""}`))
      named.push(`${req.method()} ${req.url().slice(0, 140)}`);
  });
  page.on("response", (res) => {
    if (res.url().startsWith(`${SB}/rest/`) && res.status() >= 400)
      failed.push(`${res.status()} ${res.url().slice(0, 140)}`);
  });
  const cors = {
    "access-control-allow-origin": "*",
    "access-control-allow-headers": "*",
    "access-control-allow-methods": "*",
  };
  await context.route(`${SB}/functions/v1/market-data`, async (route) => {
    if (route.request().method() === "OPTIONS")
      return route.fulfill({ status: 200, headers: cors });
    if (provider === "hang") return undefined;
    const { from, to } = route.request().postDataJSON();
    return route.fulfill({
      status: 200,
      headers: cors,
      json: {
        candles: bars(from, to),
        provider: "yahoo",
        providerSymbol: "E2E",
        sourceLabel: "Synthetic (E2E)",
        clampedFrom: null,
      },
    });
  });
  // The gateway's part: forward to the function, which applies its own CORS and auth.
  await context.route(`${SB}/functions/v1/account-data`, async (route) => {
    const request = route.request();
    const answer = await fetch(FN, {
      method: request.method(),
      headers: {
        origin: APP,
        authorization: request.headers()["authorization"] ?? "",
        "content-type": "application/json",
      },
      ...(request.method() === "POST" ? { body: request.postData() } : {}),
    });
    await route.fulfill({
      status: answer.status,
      headers: Object.fromEntries(answer.headers),
      body: await answer.text(),
    });
  });
  await page.goto(`${APP}/login`, { waitUntil: "networkidle" });
  await formHydrated(page, "#email");
  await page.locator("#email").fill(who.email);
  await page.locator("#password").fill(who.password);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await page.waitForURL((url) => url.pathname.startsWith("/dashboard"), { timeout: 30_000 });
  // The signed-in app has rendered, so the sign-in navigation is over. Firefox and WebKit
  // abort a goto that starts while it is still going on.
  await page.getByRole("button", { name: "Account menu" }).waitFor({ timeout: 30_000 });
  return { context, page };
}

async function step(name, page, fn) {
  if (ONLY_DELETE && !/^[CDEFG]\./.test(name)) return;
  try {
    await fn();
  } catch (e) {
    record(`${name}: completed`, false, String(e).slice(0, 500));
    await page
      ?.screenshot({ path: join(OUT, `failed-${name.replace(/\W+/g, "-")}.png`), fullPage: true })
      .catch(() => {});
  }
}

async function audit(page, label) {
  const sideways = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  await page.evaluate(AXE);
  const found = await page.evaluate(async () => {
    const { violations } = await globalThis.axe.run(document, {
      runOnly: ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"],
    });
    return violations
      .filter((v) => v.impact === "critical" || v.impact === "serious")
      .map(
        (v) =>
          `${v.id}: ${v.nodes
            .slice(0, 3)
            .map((n) => `${n.target.join(" ")} (${n.any[0]?.message ?? ""})`)
            .join("; ")}`,
      );
  });
  return [...(sideways > 0 ? [`scrolls sideways by ${sideways}px`] : []), ...found].map(
    (problem) => `${label}: ${problem}`,
  );
}

// ------------------------------------------------------------------ arrange
{
  const present = (await admin("/rest/v1/backtest_attempts?select=id&limit=1")).status;
  record(
    `precondition: the database ${ON ? "has" : "does NOT have"} the SPR-09 migrations`,
    ON ? present === 200 : present === 404,
    `HTTP ${present}`,
  );
}

const { page, context } = await session(A);

let runId = "";
await step("A. backtest by keyboard", page, async () => {
  // Confirm the seeded version as its owner, through the same RPC the review screen uses.
  const confirmed = await page.evaluate(
    async ({ sb, version }) => {
      const key = Object.keys(localStorage).find((k) => k.endsWith("-auth-token"));
      const token = JSON.parse(localStorage.getItem(key)).access_token;
      const headers = {
        apikey: token,
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      };
      const got = await fetch(
        `${sb}/rest/v1/strategy_versions?id=eq.${version}&select=definition`,
        { headers },
      );
      const [{ definition }] = await got.json();
      const res = await fetch(`${sb}/rest/v1/rpc/confirm_strategy_version`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          p_version_id: version,
          p_reviewed_definition: definition,
          p_dispositions: [],
        }),
      });
      return res.status;
    },
    { sb: SB, version: A.versionId },
  );
  record("A0 the seeded version is confirmed", confirmed === 200, `HTTP ${confirmed}`);

  const before = (await rows(`backtests?user_id=eq.${A.id}&select=id`)).length;
  provider = "hang";
  await page.goto(`${APP}/backtests/new?strategyId=${A.strategyId}`, { waitUntil: "networkidle" });
  await page.locator("#periodStart").fill("2025-03-03");
  await page.locator("#periodEnd").fill("2025-05-02");
  const submit = page.locator('form button[type="submit"]').first();
  await submit.focus();
  await page.keyboard.press("Enter");
  const cancel = page.getByRole("button", { name: "Cancel this run" });
  await cancel.waitFor({ timeout: 20_000 });
  record(
    "A1 progress is announced while prices load",
    (await page.locator('[role="status"], [aria-live]').count()) > 0,
  );
  await cancel.focus();
  await page.keyboard.press("Enter");
  await page.getByText("Run cancelled", { exact: true }).waitFor({ timeout: 10_000 });
  const after = (await rows(`backtests?user_id=eq.${A.id}&select=id`)).length;
  record("A2 cancelling stores nothing and says so", after === before, `runs ${before}→${after}`);
  await page.screenshot({ path: join(OUT, "cancelled.png"), fullPage: true });

  provider = "answer";
  await page.locator("#periodEnd").fill("2025-05-05");
  await submit.focus();
  await page.keyboard.press("Enter");
  await page.waitForURL((u) => /^\/backtests\/[0-9a-f-]{36}$/.test(u.pathname), {
    timeout: 30_000,
  });
  runId = new URL(page.url()).pathname.split("/").pop();
  const [run] = await rows(`backtests?id=eq.${runId}&select=status,backtest_trades(id)`);
  record(
    "A3 the run is stored complete, with its trades",
    run?.status === "complete" && run.backtest_trades.length > 0,
    `${run?.status}, ${run?.backtest_trades.length} trades`,
  );
  if (ON) {
    await page.waitForTimeout(500);
    const attempts = await rows(
      `backtest_attempts?user_id=eq.${A.id}&select=state,reason_code,backtest_id&order=accepted_at.desc&limit=2`,
    );
    record(
      "A4 both attempts are on record: cancelled, then succeeded",
      attempts[0]?.state === "succeeded" &&
        attempts[0].backtest_id === runId &&
        attempts[1]?.reason_code === "cancelled_by_user",
      JSON.stringify(attempts.map((a) => [a.state, a.reason_code])),
    );
  }
});

await step("B. golden path at three widths", page, async () => {
  const paths = [
    "/dashboard",
    "/strategies",
    `/strategies/${A.strategyId}`,
    "/strategies/new",
    "/backtests",
    "/backtests/new",
    ...(runId ? [`/backtests/${runId}`, `/backtests/${runId}/stress-test`] : []),
    "/journal",
    "/journal/new",
    "/alerts",
    "/accounts",
    "/data",
    "/settings",
    "/privacy",
  ];
  const problems = [];
  const state = await context.storageState();
  await Promise.all(
    [375, 768, 1440].map(async (width) => {
      const ctx = await browser.newContext({
        viewport: { width, height: 900 },
        storageState: state,
        reducedMotion: "reduce",
        colorScheme: width === 768 ? "dark" : "light",
      });
      const p = await ctx.newPage();
      for (const path of paths) {
        await p.goto(`${APP}${path}`, { waitUntil: "networkidle" });
        await p.locator("h1").first().waitFor({ timeout: 20_000 });
        problems.push(...(await audit(p, `${width}px ${path.replace(/[0-9a-f-]{36}/, ":id")}`)));
      }
      await ctx.close();
    }),
  );
  writeFileSync(join(OUT, "accessibility.json"), JSON.stringify(problems, null, 2));
  record(
    `B1 ${paths.length} screens × 3 widths: no sideways scrolling, no serious or critical axe finding`,
    problems.length === 0,
    problems.join(" | ").slice(0, 3000),
  );
});

if (!ON) {
  await step("C. settings and privacy as shipped", page, async () => {
    await page.goto(`${APP}/settings`, { waitUntil: "networkidle" });
    const shown = await page
      .getByText(/Delete my account|Download my data|Product measurement/)
      .count();
    record("C1 settings offers no export, deletion or measurement", shown === 0, `found=${shown}`);
    await page.goto(`${APP}/privacy`, { waitUntil: "networkidle" });
    const text = (await page.locator("body").textContent()) ?? "";
    record(
      "C2 the notice describes this build, and names all three AI uses",
      /There is no analytics, no telemetry/.test(text) &&
        /not yet a way to delete your whole account/.test(text) &&
        /There is no export button/.test(text) &&
        /The AI coach\./.test(text) &&
        /Reading a chart\./.test(text) &&
        /Reading a strategy description\./.test(text),
    );
  });
} else {
  const email = `spr09-e2e-${randomUUID()}@fortaflow.example.test`;
  const person = { email, password: randomUUID() };
  const made = await (
    await admin("/auth/v1/admin/users", {
      method: "POST",
      body: JSON.stringify({ ...person, email_confirm: true }),
    })
  ).json();
  await admin(`/rest/v1/profiles?id=eq.${made.id}`, {
    method: "PATCH",
    body: JSON.stringify({ onboarded: true }),
  });
  await admin(`/storage/v1/object/journal-images/${made.id}/${randomUUID()}.png`, {
    method: "POST",
    headers: { "content-type": "image/png" },
    body: Buffer.from([0x89, 0x50, 0x4e, 0x47]),
  });
  const own = await session(person);
  await step("D. export", own.page, async () => {
    await own.page.goto(`${APP}/settings`, { waitUntil: "networkidle" });
    const waiting = own.page.waitForEvent("download", { timeout: 30_000 });
    await own.page.getByRole("button", { name: "Download my data" }).click();
    const file = join(OUT, "export.zip");
    await (await waiting).saveAs(file);
    const names = execFileSync(
      "python3",
      [
        "-I",
        "-c",
        "import sys,zipfile\nz=zipfile.ZipFile(sys.argv[1]);assert z.testzip() is None;print('\\n'.join(z.namelist()))",
        file,
      ],
      { encoding: "utf8" },
    );
    record(
      "D1 the file opens and holds the manifest, the records and the image",
      /manifest\.json/.test(names) &&
        /data\/strategies\.json/.test(names) &&
        /files\/.+\.png/.test(names),
      `${names.trim().split("\n").length} entries`,
    );
    record(
      "D2 measurement is off for everyone until the owner approves it",
      await own.page
        .getByText(/switched off for everyone/)
        .isVisible()
        .catch(() => false),
    );
  });
  await step("C. a copy nobody linked to the account stops the deletion", own.page, async () => {
    const p = own.page;
    const copy = "public.e2e_people_backup";
    database(`create table ${copy} as select email as contact from public.profiles`);
    try {
      await p.getByRole("button", { name: "Delete my account" }).click();
      await p.locator("#confirm-email").fill(email);
      await p.locator("#confirm-password").fill("not the password");
      await p.keyboard.press("Enter");
      const wrong = p.getByRole("dialog").getByText(/password is not right/);
      await wrong.waitFor({ timeout: 30_000 });
      record("C0 a wrong password deletes nothing", await wrong.isVisible());
      await p.locator("#confirm-password").fill(person.password);
      // With the mouse this time: E uses the keyboard.
      await p.getByRole("button", { name: "Delete permanently" }).click();
      await wrong.waitFor({ state: "hidden", timeout: 30_000 });
      const alert = p.getByRole("dialog").getByRole("alert");
      await alert.waitFor({ timeout: 30_000 });
      const said = await alert.textContent();
      const kept = await rows(`strategies?user_id=eq.${A.id}&select=id`);
      const login = await (await admin(`/auth/v1/admin/users/${made.id}`)).json();
      record(
        "C1 the person is told nothing was deleted, and nothing was",
        /^Nothing was deleted/.test(said ?? "") && login.id === made.id && kept.length > 0,
        said ?? "",
      );
      await p.keyboard.press("Escape");
      const waiting = p.waitForEvent("download", { timeout: 30_000 });
      await p.getByRole("button", { name: "Download my data" }).click();
      await (await waiting).path();
      record(
        "C2 the export says it is incomplete",
        await p
          .getByText(/This file is incomplete/)
          .waitFor({ timeout: 10_000 })
          .then(
            () => true,
            () => false,
          ),
      );
    } finally {
      database(`drop table if exists ${copy}`);
    }
  });
  await step("E. delete by keyboard", own.page, async () => {
    const p = own.page;
    const opener = p.getByRole("button", { name: "Delete my account" });
    await opener.focus();
    await p.keyboard.press("Enter");
    await p.getByRole("dialog").waitFor();
    const problems = await audit(p, "delete dialog");
    record("E1 the dialog has no serious axe finding", problems.length === 0, problems.join(" | "));
    let inside = true;
    for (let i = 0; i < 6; i += 1) {
      await p.keyboard.press("Tab");
      inside &&= await p.evaluate(() =>
        Boolean(document.activeElement?.closest('[role="dialog"]')),
      );
    }
    await p.keyboard.press("Escape");
    await p.getByRole("dialog").waitFor({ state: "hidden" });
    const back = await opener.evaluate((el) => el === document.activeElement);
    record(
      "E2 focus stays in the dialog and returns to its button on Escape",
      inside && back,
      `inside=${inside} returned=${back}`,
    );
    await p.keyboard.press("Enter");
    await p.locator("#confirm-email").fill(email);
    await p.locator("#confirm-password").fill(person.password);
    await p.screenshot({ path: join(OUT, "delete-dialog.png") });
    await p.keyboard.press("Enter");
    await p.getByText(/Your account and its data were deleted/).waitFor({ timeout: 30_000 });
    const left = await (
      await admin("/rest/v1/rpc/account_footprint", {
        method: "POST",
        body: JSON.stringify({ p_user: made.id }),
      })
    ).json();
    record(
      "E3 no row, file, session or login is left",
      Object.keys(left).length === 0,
      JSON.stringify(left),
    );
    const kept = await p.evaluate(() =>
      Object.keys(localStorage).filter((k) => k.includes("auth-token")),
    );
    record("E4 this browser is signed out", kept.length === 0, kept.join(","));
    const again = await fetch(`${SB}/auth/v1/token?grant_type=password`, {
      method: "POST",
      headers: { apikey: SERVICE, "content-type": "application/json" },
      body: JSON.stringify(person),
    });
    record("E5 the deleted login no longer works", again.status === 400, `HTTP ${again.status}`);
    const others = await rows(`strategies?user_id=eq.${A.id}&select=id`);
    record("E6 another person's data is untouched", others.length > 0, `rows=${others.length}`);
  });
  const withCode = await newPerson("e2e-code");
  // Set up first: adding it ends every session there is.
  const { access_token: jwt } = await passwordSession(withCode);
  const asPerson = async (path, body) =>
    (
      await admin(path, {
        method: "POST",
        headers: { authorization: `Bearer ${jwt}` },
        body: JSON.stringify(body),
      })
    ).json();
  const factor = await asPerson("/auth/v1/factors", { factor_type: "totp" });
  const challenge = await asPerson(`/auth/v1/factors/${factor.id}/challenge`, {});
  await asPerson(`/auth/v1/factors/${factor.id}/verify`, {
    challenge_id: challenge.id,
    code: totp(factor.totp.secret),
  });
  // Adding it makes everybody wait a day. That is tested elsewhere; here a day has passed.
  database(
    `update public.account_credential_changes set changed_at = now() - interval '25 hours' where user_id = '${withCode.id}'`,
  );
  const app = await session(withCode);
  await step("F. a second step is asked for again", app.page, async () => {
    const p = app.page;
    await p.goto(`${APP}/settings`, { waitUntil: "networkidle" });
    await p.getByRole("button", { name: "Delete my account" }).click();
    await p.locator("#confirm-code").waitFor({ timeout: 30_000 });
    await p.locator("#confirm-email").fill(withCode.email);
    await p.locator("#confirm-password").fill(withCode.password);
    const button = p.getByRole("button", { name: "Delete permanently" });
    record("F1 without a code it cannot be sent", await button.isDisabled());
    const problems = await audit(p, "delete dialog with a code");
    record(
      "F2 the code field has no serious axe finding",
      problems.length === 0,
      problems.join(" | "),
    );
    const next = totp(factor.totp.secret, Date.now() + 30_000);
    await p.locator("#confirm-code").fill(String((Number(next) + 1) % 1_000_000).padStart(6, "0"));
    await p.keyboard.press("Enter");
    const said = p.getByRole("dialog").getByText(/code is not right/);
    await said.waitFor({ timeout: 30_000 });
    record("F3 a wrong code deletes nothing", await exists(withCode.id));
    // Auth takes each code once, and the first one was used to set it up.
    await p.locator("#confirm-code").fill(totp(factor.totp.secret, Date.now() + 30_000));
    await p.keyboard.press("Enter");
    await p.getByText(/Your account and its data were deleted/).waitFor({ timeout: 30_000 });
    record("F4 with password and code it is deleted", !(await exists(withCode.id)));
  });
  await app.context.close();

  const [viaGoogle, stranger] = [await newPerson("e2e-google"), await newPerson("e2e-other")];
  const tab = await session(viaGoogle);
  await step("G. somebody who only uses Google", tab.page, async () => {
    const p = tab.page;
    database(
      `insert into auth.identities (provider_id, user_id, identity_data, provider, created_at, updated_at)
         values ('g-${viaGoogle.id}', '${viaGoogle.id}', '{"sub": "g-${viaGoogle.id}"}', 'google', now(), now());
       delete from auth.identities where user_id = '${viaGoogle.id}' and provider = 'email';
       delete from public.account_credential_changes where user_id = '${viaGoogle.id}'`,
    );
    // Google itself is not here. What it leads to is: Auth sends the browser back with a session.
    let asked = "";
    let back = async () => "";
    await tab.context.route(`${SB}/auth/v1/settings`, (route) =>
      route.fulfill({
        headers: { "access-control-allow-origin": "*" },
        json: { external: { google: true } },
      }),
    );
    await tab.context.route(`${SB}/auth/v1/authorize**`, async (route) => {
      asked = route.request().url();
      const to = `${APP}/auth/callback${await back()}`;
      await route.fulfill({
        contentType: "text/html",
        body: `<script>location.replace(${JSON.stringify(to)})</script>`,
      });
    });
    const returnAs = (who) => async () => {
      const made = await passwordSession(who);
      return `#${new URLSearchParams({
        access_token: fromGoogle(made.access_token),
        refresh_token: made.refresh_token,
        expires_in: "3600",
        expires_at: String(made.expires_at),
        token_type: "bearer",
      })}`;
    };
    const leave = async () => {
      await p.getByRole("button", { name: "Sign in with Google again" }).click();
      await p.waitForURL((at) => at.pathname !== "/settings", { timeout: 30_000 }).catch(() => {});
    };
    await p.goto(`${APP}/settings`, { waitUntil: "networkidle" });
    await p.getByRole("button", { name: "Delete my account" }).click();
    await p.getByRole("button", { name: "Sign in with Google again" }).waitFor({ timeout: 30_000 });
    record("G1 no password is asked for", (await p.locator("#confirm-password").count()) === 0);

    back = async () => "#error=access_denied&error_description=refused";
    await leave();
    await p.getByText(/You cancelled that sign-in/).waitFor({ timeout: 30_000 });
    record("G2 cancelled at Google: it says so", true);
    await p.getByRole("link", { name: "Back to settings" }).click();
    await p.getByRole("dialog").waitFor({ timeout: 30_000 });

    back = returnAs(viaGoogle);
    await leave();
    await p.waitForURL((at) => at.pathname === "/settings", { timeout: 30_000 });
    await p.getByRole("dialog").waitFor({ timeout: 30_000 });
    const query = new URL(asked).searchParams;
    record(
      "G3 back in the dialog, with nothing typed and nothing deleted",
      (await p.locator("#confirm-email").inputValue()) === "" &&
        (await p.getByRole("button", { name: "Delete permanently" }).isDisabled()) &&
        query.get("login_hint") === viaGoogle.email &&
        (await exists(viaGoogle.id)),
      `prompt=${query.get("prompt")}`,
    );

    back = returnAs(stranger);
    await p.getByRole("button", { name: "Sign in with Google again" }).waitFor({ timeout: 30_000 });
    await leave();
    await p.getByText("That is a different account").waitFor({ timeout: 30_000 });
    record(
      "G4 another Google account: it says so, and both accounts are there",
      (await exists(viaGoogle.id)) && (await exists(stranger.id)),
    );

    // The right one after all.
    back = returnAs(viaGoogle);
    const right = await back();
    await p.evaluate(
      (id) =>
        sessionStorage.setItem(
          "fortaflow-return-to-deletion",
          JSON.stringify({ userId: id, at: Date.now() }),
        ),
      viaGoogle.id,
    );
    await p.goto("about:blank");
    await p.goto(`${APP}/auth/callback${right}`);
    await p.getByRole("dialog").waitFor({ timeout: 30_000 });
    await p.locator("#confirm-email").fill(viaGoogle.email);
    // A click waits until the page knows how they sign in; Enter would not.
    await p.getByRole("button", { name: "Delete permanently" }).click();
    await p.getByText(/Your account and its data were deleted/).waitFor({ timeout: 30_000 });
    record(
      "G5 signed in with Google just now, it is deleted, and only that account",
      !(await exists(viaGoogle.id)) && (await exists(stranger.id)),
    );
  });
  await tab.context.close();
}

await browser.close();
record("Z0 the journey made requests", restRequests > 20, `requests=${restRequests}`);
if (!ON)
  record(
    "Z1 zero requests name anything SPR-09 adds",
    named.length === 0,
    named.join(" | ").slice(0, 800),
  );
record("Z2 zero failed database requests", failed.length === 0, failed.join(" | ").slice(0, 800));
writeFileSync(join(OUT, "results.json"), JSON.stringify(results, null, 2));
const bad = results.filter((r) => !r.pass).length;
console.log(`${results.length - bad}/${results.length} passed`);
process.exit(bad ? 1 : 0);
