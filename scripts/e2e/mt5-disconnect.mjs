#!/usr/bin/env node
/**
 * REAL browser E2E: pair MetaTrader 5, disconnect it, and see what is and is not confirmed.
 *
 * Real: the UI, sign-in, the local database, both edge functions (served under Bun by
 * serve-edge-function.ts) and the connector's own `pair`, `run` and `unpair` commands.
 * Not real: the MetaTrader terminal. One push of synthetic data is sent with the token the
 * connector saved, and `run` finds a terminal that is closed.
 *
 * It starts everything it needs beyond the stack (functions, a gateway, Vite) and stops it.
 *
 * Usage: stack started with 0031 and its env exported:
 *   node scripts/e2e/mt5-disconnect.mjs <outDir> [chromium,firefox,webkit]
 */
import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createClient } from "@supabase/supabase-js";
import { formHydrated } from "./hydrated.mjs";

const playwright = createRequire(import.meta.url)("playwright");
const OUT = process.argv[2] ?? "e2e-mt5-out";
const ENGINES = (process.argv[3] ?? "chromium").split(",");
mkdirSync(OUT, { recursive: true });
const SB = process.env.LOCAL_SUPABASE_URL ?? "";
const ANON = process.env.LOCAL_SUPABASE_ANON_KEY ?? "";
const SERVICE = process.env.LOCAL_SUPABASE_SERVICE_ROLE_KEY ?? "";
if (!/^http:\/\/(127\.0\.0\.1|localhost):\d+$/.test(SB) || !SERVICE || !ANON) {
  console.error("LOCAL_SUPABASE_URL (loopback), _ANON_KEY and _SERVICE_ROLE_KEY are required");
  process.exit(2);
}
const ROOT = join(import.meta.dirname, "../..");
const [APP_PORT, GATE_PORT, CONNECTOR_PORT, INTEGRATIONS_PORT] = [4333, 4330, 4331, 4332];
const APP = `http://127.0.0.1:${APP_PORT}`;
const GATE = `http://127.0.0.1:${GATE_PORT}`;

const results = [];
const check = (name, pass, detail = "") => {
  results.push({ name, pass: Boolean(pass), detail: String(detail) });
  console.log(`${pass ? "PASS" : "FAIL"}  ${name}${pass || !detail ? "" : ` — ${detail}`}`);
};

/* ---------------------------------------------------------------- services */

const children = [];
function start(command, args, env = {}) {
  const child = spawn(command, args, {
    cwd: ROOT,
    env: { ...process.env, ...env },
    stdio: "ignore",
    detached: true,
  });
  children.push(child);
}
/** The hosted layout: functions under /functions/v1, everything else is Supabase. */
let functionsDown = false;
const gateway = http.createServer((req, res) => {
  const fn = /^\/functions\/v1\/(connector|integrations)(?=[/?]|$)/.exec(req.url ?? "");
  if (fn && functionsDown && req.method === "POST") {
    res.writeHead(503, { "access-control-allow-origin": "*", "content-type": "application/json" });
    res.end(JSON.stringify({ message: "unavailable" }));
    return;
  }
  const to = fn
    ? new URL(
        `http://127.0.0.1:${fn[1] === "connector" ? CONNECTOR_PORT : INTEGRATIONS_PORT}${req.url.slice(fn[0].length) || "/"}`,
      )
    : new URL(req.url, SB);
  const up = http.request(
    to,
    { method: req.method, headers: { ...req.headers, host: to.host } },
    (answer) => {
      res.writeHead(answer.statusCode ?? 502, answer.headers);
      answer.pipe(res);
    },
  );
  up.on("error", () => {
    if (!res.headersSent) res.writeHead(502);
    res.end();
  });
  req.pipe(up);
});

async function until(what, read, timeoutMs = 60_000) {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const value = await read().catch(() => false);
    if (value) return value;
    if (Date.now() > end) throw new Error(`timed out: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
}

async function startServices() {
  await new Promise((resolve, reject) => {
    gateway.once("error", reject);
    gateway.listen(GATE_PORT, "127.0.0.1", resolve);
  });
  const env = {
    SUPABASE_URL: SB,
    SUPABASE_ANON_KEY: ANON,
    SUPABASE_SERVICE_ROLE_KEY: SERVICE,
    INTEGRATIONS_ALLOWED_ORIGINS: APP,
    INTEGRATIONS_ENCRYPTION_KEY: btoa("local-test-key-32-bytes-long-..."),
  };
  const serve = "scripts/e2e/serve-edge-function.ts";
  start("bun", [serve, "connector", String(CONNECTOR_PORT)], env);
  start("bun", [serve, "integrations", String(INTEGRATIONS_PORT)], env);
  start("npx", ["vite", "dev", "--host", "127.0.0.1", "--port", String(APP_PORT), "--strictPort"], {
    VITE_SUPABASE_URL: GATE,
    VITE_SUPABASE_ANON_KEY: ANON,
  });
  for (const port of [CONNECTOR_PORT, INTEGRATIONS_PORT])
    await until(`port ${port}`, async () => (await fetch(`http://127.0.0.1:${port}`)).status > 0);
  await until("the app", async () => (await fetch(`${APP}/login`)).ok, 120_000);
}
function stopServices() {
  gateway.close();
  gateway.closeAllConnections();
  for (const child of children) {
    try {
      process.kill(-child.pid);
    } catch {
      // Already gone.
    }
  }
}

/* ------------------------------------------------------------------- users */

const service = createClient(SB, SERVICE, { auth: { persistSession: false } });
async function newUser() {
  const user = {
    email: `e2e-${randomUUID()}@fortaflow.example.test`,
    password: `local-only-${randomUUID()}`,
  };
  const made = await service.auth.admin.createUser({ ...user, email_confirm: true });
  if (made.error) throw made.error;
  // Past onboarding, which every other page redirects to until it is answered.
  const done = await service
    .from("profiles")
    .update({ onboarded: true })
    .eq("id", made.data.user.id);
  if (done.error) throw done.error;
  return { ...user, id: made.data.user.id };
}
async function signIn(browser, user) {
  const context = await browser.newContext({
    viewport: { width: 1280, height: 900 },
    deviceScaleFactor: 2,
  });
  const page = await context.newPage();
  await page.goto(`${APP}/login`, { waitUntil: "networkidle" });
  await formHydrated(page, "#email");
  await page.fill("#email", user.email);
  await page.fill("#password", user.password);
  await page.click('button[type="submit"]');
  await page.waitForURL((url) => url.pathname.startsWith("/dashboard"), { timeout: 30_000 });
  // The signed-in app has rendered, so the sign-in navigation is over. Firefox and WebKit
  // abort a goto that starts while it is still going on.
  await page.getByRole("button", { name: "Account menu" }).waitFor({ timeout: 30_000 });
  return { context, page };
}

/* ---------------------------------------------------------------- scenario */

async function scenario(engine) {
  const browser = await playwright[engine].launch();
  const home = mkdtempSync(join(tmpdir(), "ff-connector-"));
  // The terminal package exists only for Windows. This stands in for a terminal that is closed.
  writeFileSync(
    join(home, "MetaTrader5.py"),
    "def __getattr__(name):\n    if name.startswith('__'): raise AttributeError(name)\n    return lambda *a, **k: None\n",
  );
  const users = [];
  const connector = (...args) =>
    new Promise((resolve) => {
      const child = spawn("python3", ["-m", "fortaflow_connector", "--api-url", GATE, ...args], {
        cwd: join(ROOT, "connector"),
        env: { ...process.env, FORTAFLOW_CONFIG_DIR: home, PYTHONPATH: home },
      });
      let text = "";
      child.stdout.on("data", (d) => (text += d));
      child.stderr.on("data", (d) => (text += d));
      child.on("close", (code) => resolve({ code, text }));
    });
  const is = (name, pass, detail) => check(`${engine}: ${name}`, pass, detail);
  try {
    const [owner, other] = await Promise.all([newUser(), newUser()]);
    users.push(owner, other);
    const { context, page } = await signIn(browser, owner);
    const shot = (name) =>
      page.screenshot({ path: join(OUT, `${engine}-${name}.png`), fullPage: true });
    const main = page.locator("main");
    const visible = (text, timeout = 15_000) =>
      page
        .getByText(text)
        .first()
        .waitFor({ timeout })
        .then(
          () => true,
          () => false,
        );

    // Connect and pair with the real program.
    await page.goto(`${APP}/accounts/connect?provider=metatrader5`);
    await page.getByRole("button", { name: /^Continue/ }).click({ timeout: 30_000 });
    await page.getByRole("button", { name: "Create connection" }).click();
    await page.waitForURL(/\/accounts\/connections\//, { timeout: 30_000 });
    const connectionUrl = page.url();
    const connectionId = connectionUrl.split("/").pop();
    await page.getByRole("button", { name: "Pair a machine" }).click();
    const spelled = await page.locator('[aria-label^="Pairing code:"]').getAttribute("aria-label");
    const code = spelled.replace("Pairing code:", "").replaceAll(" ", "");
    const paired = await connector("pair", "--code", code, "--label", "Trading PC");
    is("the connector pairs with the code on the page", paired.code === 0, paired.text);
    const tokenFile = join(home, "device.json");
    const token = JSON.parse(readFileSync(tokenFile, "utf8")).device_token;
    const now = new Date().toISOString();
    const push = async (ticket) =>
      (
        await fetch(`${GATE}/functions/v1/connector`, {
          method: "POST",
          headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
          body: JSON.stringify({
            action: "ingest",
            runId: `run-${ticket}`,
            window: { from: now, to: now },
            final: true,
            account: { login: 555, server: "Demo", currency: "USD", balance: 1000, equity: 1000 },
            positions: [],
            orders: [],
            deals: [{ ticket, symbol: "EURUSD", type: 0, volume: 1, price: 1.1, time: 1700000000 }],
          }),
        })
      ).status;
    const stored = async () => {
      const accounts = await service
        .from("provider_accounts")
        .select("id")
        .eq("connection_id", connectionId);
      const ids = (accounts.data ?? []).map((a) => a.id);
      const trades = await service.from("provider_executions").select("id").in("account_id", ids);
      return { accounts: ids, trades: trades.data?.length ?? 0 };
    };
    is("a push is accepted while connected", (await push(1)) === 200);
    const before = await stored();
    is("the trade is stored", before.trades === 1, JSON.stringify(before));
    // A second tab, opened while the connection is still live.
    const second = await context.newPage();
    await second.goto(connectionUrl);
    await second.getByRole("button", { name: "Disconnect" }).click({ timeout: 30_000 });
    await second.getByRole("alertdialog").waitFor();

    // The service being down is an error, and nothing changes.
    await page.reload();
    await page.getByRole("button", { name: "Disconnect" }).click({ timeout: 30_000 });
    const dialog = page.getByRole("alertdialog");
    const words = await dialog.innerText();
    is(
      "the dialog says it cannot close the connector, and what is kept",
      /cannot close the connector/.test(words) &&
        /already synced/.test(words) &&
        !/API credential|your key/i.test(words),
      words,
    );
    await shot("1-dialog");
    functionsDown = true;
    await dialog.getByRole("button", { name: "Disconnect", exact: true }).click();
    await page.locator("[data-sonner-toast]").first().waitFor({ timeout: 30_000 });
    const failure = await page.locator("[data-sonner-toast]").first().innerText();
    const row = async () =>
      (await service.from("provider_connections").select("*").eq("id", connectionId)).data?.[0];
    is(
      "with the service down it reports a failure and stays connected",
      !/^Disconnected/.test(failure) && (await row()).status !== "disconnected",
      failure,
    );
    functionsDown = false;

    // The retry.
    await dialog.getByRole("button", { name: "Disconnect", exact: true }).click();
    is("the retry disconnects and stays on the page", await visible(/^Not confirmed yet/));
    is("still on the connection's page", page.url() === connectionUrl, page.url());
    const after = await main.innerText();
    is(
      "nothing that would start work is offered",
      !/Sync now|Check credentials|Pair a|Pair another|Run a check|Reconnect/.test(after),
      after,
    );
    await shot("2-disconnected-unconfirmed");
    is("the database agrees", (await row()).status === "disconnected");

    // The other tab repeats it. Its open dialog must still say what it said when it opened,
    // even once that page has read the new status.
    await second.evaluate(() => window.dispatchEvent(new Event("visibilitychange")));
    await second
      .getByText("Disconnected", { exact: true })
      .first()
      .waitFor({ state: "attached", timeout: 15_000 })
      .catch(() => undefined);
    is(
      "a dialog opened before the disconnect never turns into the delete-history one",
      (await second.getByRole("alertdialog").innerText()).includes("Keep it connected"),
    );
    await second
      .getByRole("alertdialog")
      .getByRole("button", { name: "Disconnect", exact: true })
      .click();
    const repeated = await second
      .getByText(/^Not confirmed yet/)
      .waitFor({ timeout: 15_000 })
      .then(
        () => true,
        () => false,
      );
    is("disconnecting again from another tab succeeds", repeated);
    await second.close();

    // The program finds out.
    is("the next push is refused", (await push(2)) === 401);
    const ran = await connector("run");
    is(
      "the real connector stops and says why",
      ran.code === 2 && /no longer authorised/.test(ran.text),
      `${ran.code} ${ran.text}`,
    );
    await page.getByRole("button", { name: "Check again" }).click();
    is("the page shows the refusal as confirmed", await visible(/and was refused/));
    await shot("3-refused");
    const unpaired = await connector("unpair");
    is(
      "unpair removes the token and succeeds",
      unpaired.code === 0 && !existsSync(tokenFile),
      unpaired.text,
    );
    await page.reload();
    is(
      "the page shows the reported removal",
      await visible(/reported removing its pairing/, 60_000),
    );
    await shot("4-unpaired");
    const kept = await stored();
    is("the history is kept and nothing was added", kept.trades === 1, JSON.stringify(kept));

    // Another person.
    const stranger = await signIn(browser, other);
    await stranger.page.goto(connectionUrl);
    is(
      "another person cannot open it",
      await stranger.page
        .getByText("That connection no longer exists")
        .waitFor({ timeout: 30_000 })
        .then(
          () => true,
          () => false,
        ),
    );
    await stranger.context.close();

    // Deleting the history. A journal entry linked to the account must survive.
    const journal = await service
      .from("journal_entries")
      .insert({
        user_id: owner.id,
        traded_at: now,
        instrument: "EURUSD",
        direction: "long",
        entry_price: 1.1,
        exit_price: 1.2,
        outcome: "win",
        session: "London",
        provider_account_id: before.accounts[0],
      })
      .select("id")
      .single();
    if (journal.error) throw journal.error;
    await page.getByRole("button", { name: "Delete the synced history" }).click();
    await shot("5-delete-dialog");
    await dialog.getByRole("button", { name: "Delete the history", exact: true }).click();
    await page.waitForURL(`${APP}/accounts`, { timeout: 30_000 });
    const left = await service
      .from("journal_entries")
      .select("id,provider_account_id")
      .eq("id", journal.data.id)
      .single();
    is(
      "deleting the history removes the connection and keeps the journal entry",
      (await row()) === undefined &&
        (await stored()).accounts.length === 0 &&
        left.data?.provider_account_id === null,
      JSON.stringify(left),
    );
  } catch (error) {
    is("the scenario ran to the end", false, error?.stack ?? error);
    const pages = browser.contexts().flatMap((context) => context.pages());
    for (const [i, page] of pages.entries())
      await page.screenshot({ path: join(OUT, `${engine}-crash-${i}.png`) }).catch(() => undefined);
  } finally {
    functionsDown = false;
    await browser.close();
    rmSync(home, { recursive: true, force: true });
    for (const user of users) await service.auth.admin.deleteUser(user.id);
  }
}

try {
  if (spawnSync("python3", ["--version"]).status !== 0) throw new Error("python3 is required");
  await startServices();
  for (const engine of ENGINES) await scenario(engine);
} catch (error) {
  check("the services started", false, error?.stack ?? error);
} finally {
  stopServices();
}
writeFileSync(join(OUT, "results.json"), JSON.stringify(results, null, 2));
const failed = results.filter((r) => !r.pass).length;
console.log(`${results.length - failed}/${results.length} passed`);
process.exit(failed === 0 && results.length > 0 ? 0 : 1);
