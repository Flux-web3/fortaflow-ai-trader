#!/usr/bin/env node
/**
 * REAL-AUTH browser E2E: SPR-08 journal attribution with VITE_JOURNAL_ATTRIBUTION_UI_ENABLED
 * on, against the LOCAL Supabase stack with migration 0027. Nothing is mocked or intercepted.
 *
 * Fixture (through the API, as the product would leave it): trader A owns a strategy whose
 * version v1.0 carries a structured spec (EURUSD, long, London, 1% risk, 20-pip stop) and
 * is confirmed through the real confirm_strategy_version RPC, so confirmed_at is the
 * server's now(). Every run uses a fresh strategy and account label, so it is repeatable on
 * the same database.
 *
 *   A. Log a trade: a DST-gap time is refused in the form; a trade entered BEFORE the
 *      confirmation cannot pick v1.0; one entered after can. Saved with times, zone, risk,
 *      stop and the version.
 *   B. Trade page: times as recorded and in UTC; planned versus actual (all six checks with
 *      their expected status); history has "created".
 *   C. Correction: risk 1 -> 2 makes the risk check "deviated (above plan)"; the history
 *      keeps the old and the new value.
 *   D. Import (atomic, identity-based), with date order and zone declared:
 *      D1 first import: 5 new (two identical rows both kept; a row entered before the
 *         confirmation imported without attribution, with the reason);
 *      D2 the same file again: 0 new, 5 already imported;
 *      D3 renamed and reordered: 0 new;
 *      D4 overlapping export (an extra identical copy + a new trade): the copy inside the
 *         covered period needs an acknowledgement; then 2 new;
 *      D5 changed columns (no ticket): identity cannot link the rows, every row is a
 *         possible duplicate and needs a decision; skipped -> 0 new.
 *   E. Journal list attribution filter; strategy per-version summary.
 *   F. Trader B: A's trade page is "not found"; B cannot read A's events or batches,
 *      cannot change A's trade, and cannot attribute to A's version.
 *
 * Usage: stack started with 0027, env exported, vite dev on :4321 WITH the flag:
 *   node scripts/e2e/journal-attribution.mjs <outDir>
 */
import { createRequire } from "node:module";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";

const require = createRequire(import.meta.url);
const { chromium } = require("playwright");

const OUT = process.argv[2] ?? "e2e-journal-attribution-out";
mkdirSync(OUT, { recursive: true });
const APP = process.env.E2E_APP_URL ?? "http://127.0.0.1:4321";
const SB = process.env.LOCAL_SUPABASE_URL ?? "";
const ANON = process.env.LOCAL_SUPABASE_ANON_KEY ?? "";
const SERVICE = process.env.LOCAL_SUPABASE_SERVICE_ROLE_KEY ?? "";
if (!/^http:\/\/(127\.0\.0\.1|localhost):\d+$/.test(SB) || !SERVICE || !ANON) {
  console.error("LOCAL_SUPABASE_URL (loopback), _ANON_KEY and _SERVICE_ROLE_KEY are required");
  process.exit(2);
}
const A = {
  id: "aaaaaaaa-0000-4000-8000-00000000000a",
  email: "trader.a@fortaflow.example.test",
  password: "local-only-trader-a-1",
};
const B = {
  id: "bbbbbbbb-0000-4000-8000-00000000000b",
  email: "trader.b@fortaflow.example.test",
  password: "local-only-trader-b-1",
};

const results = [];
const record = (name, pass, detail = "") => {
  results.push({ name, pass, detail });
  console.log(`${pass ? "PASS" : "FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`);
};

async function rest(path, { key = SERVICE, token = key, ...init } = {}) {
  const res = await fetch(`${SB}${path}`, {
    ...init,
    headers: {
      apikey: key,
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      ...(init.headers ?? {}),
    },
  });
  const text = await res.text();
  let body = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = text;
  }
  return { status: res.status, body };
}

async function tokenFor(user) {
  const r = await rest("/auth/v1/token?grant_type=password", {
    key: ANON,
    method: "POST",
    body: JSON.stringify({ email: user.email, password: user.password }),
  });
  if (r.status !== 200) throw new Error(`sign-in for ${user.email}: HTTP ${r.status}`);
  return r.body.access_token;
}

/* ------------------------------------------------------------------ fixture */

const RUN = randomUUID().slice(0, 8);
const STRATEGY_ID = randomUUID();
const VERSION_ID = randomUUID();
const STRATEGY_NAME = `E2E attribution ${RUN}`;
const ACCOUNT = `E2E account ${RUN}`;

{
  const r = await rest("/rest/v1/journal_entry_events?select=id&limit=1");
  record(
    "precondition: the local database has migration 0027",
    r.status === 200,
    `HTTP ${r.status}`,
  );
}

const spec = {
  schema: "fortaflow.strategy/1",
  name: STRATEGY_NAME,
  description: "",
  market: "Forex",
  instruments: ["EURUSD"],
  direction: "long",
  sessions: ["London"],
  contexts: [],
  entry: null,
  exit: null,
  risk: {
    riskPerTradePct: 1,
    stop: { kind: "pips", pips: 20 },
    target: null,
    breakEvenAtR: null,
    trailAtr: null,
    maxBarsInTrade: null,
    flatAtUtcDayEnd: false,
    maxConcurrentPositions: 1,
    maxDailyLossPct: null,
  },
  creation: { method: "visual", methodsUsed: ["visual"] },
  origins: {},
  unresolved: [],
  unsupported: [],
};
// One entry rule, as a real strategy has. (A strategy with NO entry rules cannot be logged
// against in the existing form: its adherence score divides by zero; reported separately.)
const ENTRY_RULES = [
  {
    id: "c1",
    category: "price",
    subject: "Price",
    operator: "crosses_above",
    value: "1.1",
    join: "IF",
  },
];
const definition = {
  name: STRATEGY_NAME,
  description: "SPR-08 E2E fixture (synthetic).",
  market: "Forex",
  instruments: ["EURUSD"],
  timeframe: "H1",
  sessions: ["London"],
  entryConditions: ENTRY_RULES,
  exitConditions: [],
  actions: [],
  risk: {
    riskPerTradePct: 1,
    maxConcurrentPositions: 1,
    maxDailyLossPct: 0,
    stopLoss: "20 pips",
    takeProfit: "2R",
    positionSizing: "Fixed fractional risk",
  },
  spec,
};
{
  const s = await rest("/rest/v1/strategies", {
    method: "POST",
    headers: { prefer: "return=minimal" },
    body: JSON.stringify({
      id: STRATEGY_ID,
      user_id: A.id,
      name: STRATEGY_NAME,
      description: definition.description,
      market: "Forex",
      instruments: ["EURUSD"],
      timeframe: "H1",
      sessions: ["London"],
      status: "draft",
      entry_conditions: ENTRY_RULES,
      exit_conditions: [],
      actions: [],
      risk: definition.risk,
      spec,
      version: "1.0",
    }),
  });
  const v = await rest("/rest/v1/strategy_versions", {
    method: "POST",
    headers: { prefer: "return=minimal" },
    body: JSON.stringify({
      id: VERSION_ID,
      strategy_id: STRATEGY_ID,
      user_id: A.id,
      version: "1.0",
      change_summary: "SPR-08 E2E fixture.",
      definition,
      definition_source: "snapshot",
      lineage: "root",
    }),
  });
  const tokenA = await tokenFor(A);
  const c = await rest("/rest/v1/rpc/confirm_strategy_version", {
    key: ANON,
    token: tokenA,
    method: "POST",
    body: JSON.stringify({
      p_version_id: VERSION_ID,
      p_reviewed_definition: definition,
      p_dispositions: [],
    }),
  });
  record(
    "fixture: strategy, version with spec, confirmed by trader A through the RPC",
    s.status === 201 && v.status === 201 && c.status === 200,
    `strategy ${s.status}, version ${v.status}, confirm ${c.status}`,
  );
}

/* ------------------------------------------------------------------ helpers */

const pad = (n) => String(n).padStart(2, "0");
const now = new Date();
const tomorrow = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1));
const ymd = (d) => `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
const NEXT_YEAR = now.getUTCFullYear() + 1;

async function signIn(page, user) {
  await page.goto(`${APP}/login`, { waitUntil: "networkidle" });
  for (let attempt = 0; attempt < 3; attempt += 1) {
    await page.locator("#email").fill(user.email);
    await page.locator("#password").fill(user.password);
    if ((await page.locator("#email").inputValue()) !== user.email) continue;
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    try {
      await page.waitForURL((url) => url.pathname.startsWith("/dashboard"), { timeout: 20_000 });
      return;
    } catch {
      if ((await page.locator("#email").inputValue()) === user.email)
        throw new Error("sign-in did not complete");
    }
  }
  throw new Error("sign-in form kept resetting");
}

async function pick(page, trigger, option) {
  await page.locator(trigger).click();
  await page.getByRole("option", { name: option }).click();
}

async function step(name, fn) {
  try {
    await fn();
  } catch (e) {
    record(`${name}: completed`, false, String(e).slice(0, 400));
    const shot = globalThis.__page;
    if (shot)
      await shot
        .screenshot({ path: join(OUT, `failed-${name.replace(/\W+/g, "-")}.png`), fullPage: true })
        .catch(() => {});
  }
}

/* ------------------------------------------------------------------ CSV files */

const HEADER = "Open Time,Type,Symbol,Volume,Open Price,S/L,Close Time,Close Price,Profit";
// A run-specific volume makes this run's files differ in bytes from an earlier run's (on a
// reused local database the same bytes under another account would rightly ask for the
// same-file acknowledgement). Volume is not part of the possible-duplicate comparison.
const VOL = `0.${10 + (parseInt(RUN, 16) % 80)}`;
// Likewise a run-specific P&L offset, so a rerun's trades are not value-equal to an earlier
// run's (which the import would rightly flag as possible duplicates).
const CENTS = (parseInt(RUN, 16) % 97) / 100;
const pl = (n) => (n + (n < 0 ? -CENTS : CENTS)).toFixed(2);
const r1 = `05/03/${NEXT_YEAR} 09:00,buy,EURUSD,${VOL},1.10000,1.09800,05/03/${NEXT_YEAR} 11:00,1.10100,${pl(10.0)}`;
const r2 = `06/03/${NEXT_YEAR} 09:00,buy,EURUSD,${VOL},1.10000,1.09800,06/03/${NEXT_YEAR} 12:00,1.10200,${pl(20.0)}`;
const r3 = `06/03/${NEXT_YEAR} 10:00,buy,EURUSD,${VOL},1.20000,1.19800,06/03/${NEXT_YEAR} 12:00,1.19900,${pl(-10.0)}`;
const old = `04/03/2024 10:00,buy,EURUSD,${VOL},1.08000,1.07800,04/03/2024 11:00,1.08100,${pl(10.0)}`;
const fresh = `10/03/${NEXT_YEAR} 09:00,buy,EURUSD,${VOL},1.10000,1.09800,10/03/${NEXT_YEAR} 11:00,1.10100,${pl(10.0)}`;
const csv = (rows, header = HEADER) => `${header}\n${rows.join("\n")}\n`;
const FILES = {
  first: ["history.csv", csv([old, r1, r2, r2, r3])],
  again: ["history.csv", csv([old, r1, r2, r2, r3])],
  reordered: ["history-copy.csv", csv([r3, r2, old, r1, r2])],
  overlap: ["history-march.csv", csv([old, r1, r2, r2, r2, r3, fresh])],
  changed: [
    "history-new-layout.csv",
    csv(
      [old, r1, r2, r2, r2, r3, fresh].map((r) => `${r},`),
      `${HEADER},Comment`,
    ),
  ],
};
for (const [key, [, text]] of Object.entries(FILES)) writeFileSync(join(OUT, `${key}.csv`), text);

/* ------------------------------------------------------------------ journey A */

const browser = await chromium.launch();
const context = await browser.newContext({
  viewport: { width: 1440, height: 1000 },
  timezoneId: "Europe/London",
});
const page = await context.newPage();
globalThis.__page = page;
const consoleErrors = [];
page.on("console", (m) => m.type() === "error" && consoleErrors.push(m.text()));
let entryId = "";

try {
  await signIn(page, A);

  await step("A. log a trade", async () => {
    await page.goto(`${APP}/journal/new`, { waitUntil: "networkidle" });
    await page.locator("#entered-local").waitFor({ timeout: 20_000 });
    await pick(page, "#strategy", STRATEGY_NAME);

    await page.locator("#entered-local").fill("2024-03-31T01:30");
    const gap = (await page.getByTestId("entered-resolved").textContent()) ?? "";
    record(
      "A1 a time in the spring-forward gap is refused in the form",
      /never happened/i.test(gap),
      gap,
    );

    await page.locator("#entered-local").fill("2024-10-27T01:30");
    const repeat = (await page.getByTestId("entered-resolved").textContent()) ?? "";
    record(
      "A2 a time in the repeated autumn hour is refused in the form",
      /twice/i.test(repeat),
      repeat,
    );

    await page.locator("#entered-local").fill("2024-06-03T09:30");
    await page.getByTestId("strategy-version").click();
    const early = page.getByRole("option", { name: /^v1\.0/ });
    const disabled =
      (await early.getAttribute("aria-disabled")) === "true" ||
      (await early.getAttribute("data-disabled")) !== null;
    record("A3 a version confirmed after the entry time cannot be chosen", disabled);
    await page.keyboard.press("Escape");

    await page.locator("#entered-local").fill(`${ymd(tomorrow)}T09:30`);
    await page.locator("#exited-local").fill(`${ymd(tomorrow)}T11:00`);
    const resolved = (await page.getByTestId("entered-resolved").textContent()) ?? "";
    record(
      "A4 the entry time resolves to its UTC instant (Europe/London, winter)",
      resolved.includes(`${ymd(tomorrow)} 09:30:00 UTC`),
      resolved,
    );
    await pick(page, '[data-testid="strategy-version"]', /^v1\.0/);
    await page.locator("#entry-price").fill("1.1");
    await page.locator("#exit-price").fill("1.101");
    await page.locator("#position-size").fill("0.1");
    await page.locator("#pnl").fill("10");
    await page.locator("#actual-risk").fill("1");
    await page.locator("#stop-price").fill("1.098");
    await page.getByRole("button", { name: "Save trade" }).click();
    await page.waitForURL((u) => u.pathname === "/journal", { timeout: 20_000 });
    const rows = await rest(
      `/rest/v1/journal_entries?user_id=eq.${A.id}&strategy_id=eq.${STRATEGY_ID}&source=eq.manual&select=id,strategy_version_id,entered_at,time_zone,actual_risk_pct,stop_price`,
    );
    const row = rows.body?.[0];
    entryId = row?.id ?? "";
    record(
      "A5 saved with version, derived UTC entry, zone, risk and stop",
      row?.strategy_version_id === VERSION_ID &&
        row?.entered_at?.startsWith(`${ymd(tomorrow)}T09:30:00`) &&
        row?.time_zone === "Europe/London" &&
        Number(row?.actual_risk_pct) === 1 &&
        Number(row?.stop_price) === 1.098,
      JSON.stringify(row),
    );
  });

  await step("B. trade page", async () => {
    await page.goto(`${APP}/journal/${entryId}`, { waitUntil: "networkidle" });
    await page.getByTestId("pva-table").waitFor({ timeout: 20_000 });
    const status = async (id) =>
      page.locator(`[data-testid="pva-table"] tr[data-check="${id}"]`).getAttribute("data-status");
    const got = {};
    for (const id of ["instrument", "direction", "session", "risk", "stop", "dayEnd"])
      got[id] = await status(id);
    record(
      "B1 planned versus actual: matched x5, day end not applicable",
      JSON.stringify(got) ===
        JSON.stringify({
          instrument: "matched",
          direction: "matched",
          session: "matched",
          risk: "matched",
          stop: "matched",
          dayEnd: "not-applicable",
        }),
      JSON.stringify(got),
    );
    const created = await page
      .locator('[data-testid="event-history"] [data-event="created"]')
      .count();
    record("B2 history shows the trade being logged", created === 1, `created=${created}`);
    await page.screenshot({ path: join(OUT, "trade-page.png"), fullPage: true });
  });

  await step("C. correction", async () => {
    await page.getByRole("button", { name: "Correct details" }).click();
    await page.locator("#c-risk").fill("2");
    await page.getByRole("button", { name: "Save correction" }).click();
    await page
      .locator('[data-testid="pva-table"] tr[data-check="risk"][data-status="deviated"]')
      .waitFor({ timeout: 20_000 });
    const text =
      (await page.locator('[data-testid="pva-table"] tr[data-check="risk"]').textContent()) ?? "";
    record(
      "C1 risk 2% against a 1% target is deviated (above plan)",
      /above plan/.test(text),
      text.slice(0, 120),
    );
    await page
      .locator('[data-testid="event-history"] [data-event="corrected"]')
      .waitFor({ timeout: 20_000 });
    const change =
      (await page
        .locator('[data-testid="event-history"] [data-event="corrected"]')
        .textContent()) ?? "";
    record(
      "C2 history keeps the old and the new value",
      /actual_risk_pct: 1(\.000)? → 2(\.000)?/.test(change),
      change.slice(0, 160),
    );
    const ev = await rest(
      `/rest/v1/journal_entry_events?entry_id=eq.${entryId}&select=event_type,seq&order=seq`,
    );
    record(
      "C3 the database event log is created, corrected",
      JSON.stringify(ev.body?.map((e) => e.event_type)) ===
        JSON.stringify(["created", "corrected"]),
      JSON.stringify(ev.body),
    );
  });

  async function importFile(key, { order = true, version = true, decide, expectNeeds } = {}) {
    await page.goto(`${APP}/journal/import`, { waitUntil: "networkidle" });
    await page.getByTestId("import-file").setInputFiles(join(OUT, `${key}.csv`));
    await page.locator("#account-label").waitFor({ timeout: 20_000 });
    await page.locator("#account-label").fill(ACCOUNT);
    if (order) await page.getByRole("radio", { name: "Day first (31/01)" }).click();
    if (version) {
      await pick(page, "#import-strategy", STRATEGY_NAME);
      await pick(page, '[data-testid="import-version"]', /^v1\.0/);
    }
    await page.getByTestId("import-check").click();
    await page
      .locator('[data-testid="import-summary"], [data-sonner-toast]')
      .first()
      .waitFor({ timeout: 30_000 });
    if (!(await page.getByTestId("import-summary").count())) {
      throw new Error(
        `check refused: ${await page.locator("[data-sonner-toast]").first().textContent()}`,
      );
    }
    const status = await page.getByTestId("import-summary").getAttribute("data-status");
    if (expectNeeds !== undefined)
      record(
        `D ${key}: check says ${expectNeeds ? "needs a decision" : "ready"}`,
        (status === "needs-decision") === expectNeeds,
        status,
      );
    if (decide) await decide();
    await page.getByTestId("import-commit").click();
    await page.getByTestId("import-report").waitFor({ timeout: 30_000 });
    await page.screenshot({ path: join(OUT, `import-${key}.png`), fullPage: true });
    const dispositions = await page
      .locator('[data-testid="import-rows"] tr[data-disposition]')
      .evaluateAll((rows) => rows.map((r) => r.getAttribute("data-disposition")));
    const count = (d) => dispositions.filter((x) => x === d).length;
    return { dispositions, count };
  }

  async function batchEntries() {
    const batches = await rest(
      `/rest/v1/journal_import_batches?user_id=eq.${A.id}&account_label=eq.${encodeURIComponent(ACCOUNT)}&select=id`,
    );
    const ids = (batches.body ?? []).map((b) => b.id);
    if (ids.length === 0) return [];
    const entries = await rest(
      `/rest/v1/journal_entries?import_batch_id=in.(${ids.join(",")})&select=id,strategy_version_id,entered_at`,
    );
    return entries.body ?? [];
  }

  await step("D1 first import", async () => {
    const { count } = await importFile("first", { expectNeeds: false });
    const entries = await batchEntries();
    const attributed = entries.filter((e) => e.strategy_version_id === VERSION_ID).length;
    record(
      "D1 5 new (two identical rows kept as two trades); 4 attributed, the pre-confirmation row not",
      count("imported") === 5 && entries.length === 5 && attributed === 4,
      `imported=${count("imported")} entries=${entries.length} attributed=${attributed}`,
    );
  });
  await step("D2 same file again", async () => {
    const { count } = await importFile("again", { expectNeeds: false });
    record(
      "D2 0 new, 5 already imported",
      count("imported") === 0 &&
        count("already-imported") === 5 &&
        (await batchEntries()).length === 5,
    );
  });
  await step("D3 renamed and reordered", async () => {
    const { count } = await importFile("reordered", { expectNeeds: false });
    record(
      "D3 0 new, 5 already imported",
      count("imported") === 0 &&
        count("already-imported") === 5 &&
        (await batchEntries()).length === 5,
    );
  });
  await step("D4 overlapping export", async () => {
    const { count } = await importFile("overlap", {
      expectNeeds: true,
      decide: async () => page.getByTestId("ack-covered").click(),
    });
    record(
      "D4 the extra identical copy and the new trade: 2 new, 5 already imported",
      count("imported") === 2 &&
        count("already-imported") === 5 &&
        (await batchEntries()).length === 7,
      `imported=${count("imported")} already=${count("already-imported")}`,
    );
  });
  await step("D5 changed columns", async () => {
    const { count } = await importFile("changed", {
      expectNeeds: true,
      decide: async () => {
        const skips = page
          .locator('[data-testid="import-rows"] tr[data-disposition="possible-duplicate"]')
          .getByRole("button", { name: "Skip" });
        const n = await skips.count();
        record(
          "D5 every row of a re-laid-out export is a possible duplicate",
          n === 7,
          `possible duplicates=${n}`,
        );
        for (let i = 0; i < n; i += 1) await skips.nth(i).click();
        const ack = page.getByTestId("ack-covered");
        if (await ack.count()) await ack.click();
      },
    });
    record(
      "D5 skipped by decision: 0 new, nothing added",
      count("imported") === 0 &&
        count("possible-duplicate-skipped") === 7 &&
        (await batchEntries()).length === 7,
      `imported=${count("imported")} skipped=${count("possible-duplicate-skipped")}`,
    );
  });

  await step("E. list filter and strategy summary", async () => {
    await page.goto(`${APP}/journal`, { waitUntil: "networkidle" });
    await page.getByRole("button", { name: "attributed", exact: true }).click();
    await page.waitForTimeout(300);
    record(
      "E1 the attribution filter is shown",
      (await page.getByRole("group", { name: /attribution/i }).count()) === 1,
    );
    await page.goto(`${APP}/strategies/${STRATEGY_ID}`, { waitUntil: "networkidle" });
    await page.getByRole("tab", { name: /^Versions/ }).click();
    await page.getByTestId("attribution-summary").waitFor({ timeout: 20_000 });
    const cell =
      (await page
        .locator('[data-testid="attribution-summary"] tr[data-version="1.0"] td')
        .nth(1)
        .textContent()) ?? "";
    // 1 manual + 5 attributed imports (the pre-confirmation row and the two later ones: see D)
    const attributed = (
      await rest(`/rest/v1/journal_entries?strategy_version_id=eq.${VERSION_ID}&select=id`)
    ).body.length;
    record(
      "E2 the per-version summary counts the attributed trades",
      Number(cell) === attributed && attributed >= 5,
      `shown=${cell} db=${attributed}`,
    );
    await page.screenshot({ path: join(OUT, "strategy-summary.png"), fullPage: true });
  });

  const minimal = { "content-type": "application/json", prefer: "return=representation" };
  const trade = (over) => ({
    user_id: A.id,
    strategy_id: STRATEGY_ID,
    strategy_name: STRATEGY_NAME,
    instrument: "EURUSD",
    direction: "long",
    entry_price: 1.1,
    exit_price: 1.101,
    position_size: 0.1,
    pnl: 10,
    outcome: "win",
    session: "London",
    ...over,
  });
  const insert = async (rows) => {
    const r = await rest(`/rest/v1/journal_entries?select=id`, {
      method: "POST",
      headers: minimal,
      body: JSON.stringify(rows),
    });
    if (r.status !== 201) throw new Error(`fixture: ${r.status} ${JSON.stringify(r.body)}`);
    return r.body.map((row) => row.id);
  };
  const stored = async (id) =>
    (await rest(`/rest/v1/journal_entries?id=eq.${id}&select=*`)).body[0];
  async function correctTrade(id, fill) {
    await page.goto(`${APP}/journal/${id}`, { waitUntil: "networkidle" });
    await page.getByRole("button", { name: "Correct details" }).click();
    await fill();
    await page.getByRole("button", { name: "Save correction" }).click();
    await page.getByTestId("correction-form").waitFor({ state: "detached", timeout: 15_000 });
  }

  await step("G. corrections on trades without a declared zone", async () => {
    const [untimed] = await insert([trade({ traded_at: "2024-06-03T09:30:00Z" })]);
    await correctTrade(untimed, () => page.locator("#c-notes").fill(`note ${RUN}`));
    const a = await stored(untimed);
    record(
      "G1 a trade with no recorded time can be corrected without inventing one",
      a.notes === `note ${RUN}` && a.entered_at === null && a.time_zone_kind === null,
      `notes=${a.notes} entered_at=${a.entered_at}`,
    );
    const [own] = await insert([
      trade({
        entered_local: "2024-06-03T09:30:00",
        time_zone_kind: "source-offset",
        entered_offset_seconds: 10800,
      }),
    ]);
    await correctTrade(own, () => page.locator("#c-entered").fill("2024-06-03 09:45:00"));
    const b = await stored(own);
    record(
      "G2 a time that carried its own offset is corrected and keeps that offset",
      Date.parse(b.entered_at) === Date.parse("2024-06-03T06:45:00Z") &&
        b.time_zone_kind === "source-offset" &&
        b.entered_offset_seconds === 10800,
      `entered_at=${b.entered_at} offset=${b.entered_offset_seconds}`,
    );
    await rest(`/rest/v1/journal_entries?id=in.(${untimed},${own})`, { method: "DELETE" });
  });

  await step("H. more trades than one API response holds", async () => {
    // PostgREST answers at most 1000 rows and does not say it cut any.
    const day = `${NEXT_YEAR}-07-01`;
    const at = (i) => `${day}T${pad(Math.floor(i / 60) % 24)}:${pad(i % 60)}:00`;
    const ids = await insert(
      Array.from({ length: 1000 }, (_, i) =>
        trade({
          strategy_version_id: VERSION_ID,
          entered_local: at(i),
          time_zone_kind: "utc",
          time_zone: "UTC",
        }),
      ),
    );
    const count = async (query) => {
      const r = await fetch(`${SB}/rest/v1/journal_entries?${query}&select=id`, {
        method: "HEAD",
        headers: { apikey: SERVICE, authorization: `Bearer ${SERVICE}`, prefer: "count=exact" },
      });
      return Number(r.headers.get("content-range")?.split("/")[1]);
    };
    const attributed = await count(`strategy_version_id=eq.${VERSION_ID}`);
    await page.goto(`${APP}/strategies/${STRATEGY_ID}`, { waitUntil: "networkidle" });
    await page.getByRole("tab", { name: /^Versions/ }).click();
    const cell = page
      .locator('[data-testid="attribution-summary"] tr[data-version="1.0"] td')
      .nth(1);
    await cell.waitFor({ timeout: 20_000 });
    const shown = Number(await cell.textContent());
    record(
      "H1 the per-version summary counts every attributed trade past 1000",
      shown === attributed && attributed > 1000,
      `shown=${shown} db=${attributed}`,
    );

    await page.goto(`${APP}/journal`, { waitUntil: "networkidle" });
    const listedUnder = async (filter) => {
      await page.getByRole("button", { name: filter, exact: true }).click();
      await page.waitForTimeout(1_000);
      return page
        .locator('button[aria-controls^="journal-entry-"]')
        .evaluateAll((rows) =>
          rows.map((r) => r.getAttribute("aria-controls").replace("journal-entry-", "")),
        );
    };
    const bulk = new Set(ids);
    const right = (await listedUnder("attributed")).filter((id) => bulk.has(id)).length;
    const wrong = (await listedUnder("not attributed")).filter((id) => bulk.has(id)).length;
    record(
      "H2 the attribution filter labels trades past 1000 correctly",
      right > 900 && wrong === 0,
      `attributed=${right} mislabelled=${wrong}`,
    );
    const gone = await rest(
      `/rest/v1/journal_entries?strategy_id=eq.${STRATEGY_ID}&traded_at=gte.${day}T00:00:00Z&traded_at=lt.${NEXT_YEAR}-07-02T00:00:00Z`,
      { method: "DELETE" },
    );
    if (gone.status >= 300) throw new Error(`cleanup: HTTP ${gone.status}`);
  });
} catch (e) {
  record("journey A completed", false, String(e));
} finally {
  await browser.close();
}

/* ------------------------------------------------------------------ trader B */

await step("F. trader B", async () => {
  const tokenB = await tokenFor(B);
  const asB = (path, init = {}) => rest(path, { key: ANON, token: tokenB, ...init });
  const ev = await asB(`/rest/v1/journal_entry_events?entry_id=eq.${entryId}&select=id`);
  record(
    "F1 B reads none of A's events",
    ev.status === 200 && ev.body.length === 0,
    JSON.stringify(ev.body),
  );
  const batches = await asB(`/rest/v1/journal_import_batches?user_id=eq.${A.id}&select=id`);
  record(
    "F2 B reads none of A's import batches",
    batches.status === 200 && batches.body.length === 0,
  );
  const patch = await asB(`/rest/v1/journal_entries?id=eq.${entryId}`, {
    method: "PATCH",
    headers: { prefer: "return=representation" },
    body: JSON.stringify({ strategy_version_id: null }),
  });
  record(
    "F3 B cannot change A's trade",
    patch.status === 200 && patch.body.length === 0,
    `HTTP ${patch.status}`,
  );
  const rpc = await asB("/rest/v1/rpc/import_journal_batch", {
    method: "POST",
    body: JSON.stringify({
      p_batch: {
        file_sha256: "0".repeat(64),
        file_name: "b.csv",
        byte_size: 10,
        account_label: "B",
        mapping: {},
        date_order: "year-first",
        time_zone_kind: "utc",
        time_zone: "UTC",
        strategy_id: STRATEGY_ID,
        strategy_version_id: VERSION_ID,
      },
      p_rows: [
        {
          row_number: 2,
          cells: ["x"],
          entry: {
            instrument: "EURUSD",
            direction: "long",
            entry_price: 1.1,
            exit_price: 1.2,
            pnl: 1,
            position_size: 1,
            r_multiple: 0,
            stop_price: null,
            session: "London",
            entered_local: `${NEXT_YEAR}-01-05 10:00:00`,
            exited_local: null,
            entered_offset_seconds: null,
            exited_offset_seconds: null,
            notes: "",
            ai_review: "",
          },
        },
      ],
      p_commit: false,
    }),
  });
  const attributedForB =
    rpc.status === 200 && rpc.body?.rows?.some((r) => r.attribution === "attributed");
  record(
    "F4 B cannot attribute to A's version",
    !attributedForB,
    `HTTP ${rpc.status} ${JSON.stringify(rpc.body).slice(0, 200)}`,
  );

  const b = await chromium.launch();
  const pageB = await (await b.newContext()).newPage();
  try {
    await signIn(pageB, B);
    await pageB.goto(`${APP}/journal/${entryId}`, { waitUntil: "networkidle" });
    const notFound = await pageB.getByText("Trade not found").isVisible();
    record("F5 A's trade page is 'not found' for B", notFound);
  } finally {
    await b.close();
  }
});

const relevantErrors = consoleErrors.filter((t) =>
  /journal_|import_journal_batch|attribution/i.test(t),
);
record(
  "no console error mentions the attribution tables",
  relevantErrors.length === 0,
  relevantErrors.join(" | ").slice(0, 400),
);

writeFileSync(join(OUT, "results.json"), JSON.stringify(results, null, 2));
const failed = results.filter((r) => !r.pass).length;
console.log(`\n${results.length - failed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
