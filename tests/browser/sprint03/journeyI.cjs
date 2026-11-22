// Journey I — FFB-006 immutable versions and lineage (migration 0023), on the local stack
// (real PostgREST + Postgres 17 at 0001–0023, real RPCs, RLS and write guards; Auth is the
// labelled local mock):
//   1. create through create_strategy is atomic and idempotent (a replayed request id
//      creates nothing);
//   2. a run of v1.0 is recorded against v1.0 and keeps it after later edits;
//   3. two tabs editing from the same version: the second save is a conflict, nothing is
//      merged or overwritten; "Re-apply my edit" is an explicit re-base that saves a child
//      of the CURRENT version;
//   4. lineage shown in the history; a new version is unconfirmed and not backtestable;
//   5. a replayed save (same request id) creates nothing; direct writes are refused;
//   6. a version saved before lineage tracking is labelled, never guessed;
//   7. a backtest replays the confirmed version's stored definition, even when the live
//      strategy row has drifted from it (the pre-0023 defect this fixes).
const fs = require("node:fs");
const path = require("node:path");
const L = require("./lib.cjs");
const ID = "11111111-1111-4111-8111-111111111111";
const anon = fs.readFileSync(path.join(__dirname, "anon.key"), "utf8").trim();

const tokenOf = (page) =>
  page.evaluate(() => {
    const k = Object.keys(localStorage).find((x) => /^sb-.*-auth-token$/.test(x));
    return JSON.parse(localStorage.getItem(k)).access_token;
  });
const rest = (page, method, p, token, body) =>
  page.evaluate(
    async ({ method, p, token, body, anon }) => {
      const r = await fetch(`http://127.0.0.1:54390/rest/v1/${p}`, {
        method,
        headers: {
          apikey: anon,
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
          Prefer: "return=representation",
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
      return { status: r.status, body: await r.json().catch(() => null) };
    },
    { method, p, token, body, anon },
  );
const cond = (id, subject, operator, value, join = "AND") => ({
  id,
  category: "indicator",
  subject,
  operator,
  value,
  join,
});
const RISK = {
  riskPerTradePct: 0.5,
  maxConcurrentPositions: 1,
  maxDailyLossPct: 0,
  stopLoss: "20 pips",
  takeProfit: "2R",
  positionSizing: "",
};
const versions = (sid) =>
  JSON.parse(
    L.sql(
      `select coalesce(json_agg(json_build_object('id', id, 'v', version, 'parent', parent_version_id, 'lineage', lineage, 'md5', definition_md5, 'rid', request_id) order by created_at, version), '[]') from strategy_versions where strategy_id='${sid}'`,
    ),
  );

async function runBacktest(page, sid) {
  await page.goto(`${L.APP}/backtests/new?strategyId=${sid}`, { waitUntil: "networkidle" });
  await page.getByTestId("strategy-eligibility").waitFor();
  await page.getByRole("button", { name: "Run backtest" }).click();
  await page.waitForURL(/\/backtests\/[0-9a-f-]{36}$/, { timeout: 60000 }).catch(() => {});
  return /\/backtests\/([0-9a-f-]{36})$/.exec(page.url())?.[1] ?? null;
}

(async () => {
  L.sql(`delete from strategies where user_id='${ID}' and name like 'Lineage I%'`);
  const tab1 = await L.browser();
  await L.signIn(tab1.page, "trader-a@local.test");
  const token = await tokenOf(tab1.page);

  // 1. Create through the RPC the app uses, then replay the same request id.
  const RID = require("node:crypto").randomUUID();
  const payload = {
    name: "Lineage I",
    description: "journey I",
    market: "Forex",
    instruments: ["EUR/USD"],
    timeframe: "H1",
    sessions: [],
    tags: ["journey-i"],
    entry_conditions: [
      cond("e1", "RSI(14)", "above", "55", "IF"),
      cond("e2", "EMA(20)", "above", "EMA(50)"),
    ],
    exit_conditions: [cond("x1", "RSI(14)", "below", "45", "IF")],
    actions: [],
    risk: RISK,
    stats: {},
  };
  const body = {
    p_strategy: payload,
    p_change_summary: "Created by journey I",
    p_authoring: null,
    p_request_id: RID,
  };
  const c1 = await rest(tab1.page, "POST", "rpc/create_strategy", token, body);
  const sid = c1.body?.strategy?.id;
  const v10 = c1.body?.version_id;
  const c2 = await rest(tab1.page, "POST", "rpc/create_strategy", token, body);
  L.check(
    "I1 create_strategy writes the strategy and a ROOT v1.0 in one call",
    c1.status === 200 &&
      c1.body.replayed === false &&
      versions(sid).length === 1 &&
      versions(sid)[0].lineage === "root" &&
      versions(sid)[0].parent === null,
    JSON.stringify(versions(sid)),
  );
  L.check(
    "I2 the same request id again creates nothing and returns the same ids",
    c2.status === 200 &&
      c2.body.replayed === true &&
      c2.body.version_id === v10 &&
      c2.body.strategy.id === sid &&
      L.sql(`select count(*) from strategies where user_id='${ID}' and name='Lineage I'`) === "1",
    JSON.stringify({ status: c2.status, replayed: c2.body?.replayed }),
  );

  // 2. Confirm v1.0 (the stored definition, as the review screen does) and run it.
  const def10 = JSON.parse(L.sql(`select definition from strategy_versions where id='${v10}'`));
  const conf = await rest(tab1.page, "POST", "rpc/confirm_strategy_version", token, {
    p_version_id: v10,
    p_reviewed_definition: def10,
    p_dispositions: [],
  });
  L.check("I3 v1.0 confirmed through the real RPC", conf.status === 200, String(conf.status));
  const bt10 = await runBacktest(tab1.page, sid);
  const btRow = () =>
    L.sql(
      `select strategy_version || '|' || strategy_version_id from backtests where id='${bt10}'`,
    );
  L.check(
    "I4 the v1.0 run is recorded against the v1.0 row",
    bt10 && btRow() === `1.0|${v10}`,
    String(bt10 && btRow()),
  );
  const md5Before = versions(sid)[0].md5;

  // 3. Two tabs open the same version; both start editing.
  const tab2 = await L.browser();
  await L.signIn(tab2.page, "trader-a@local.test");
  for (const t of [tab1.page, tab2.page]) {
    await t.goto(`${L.APP}/strategies/${sid}`, { waitUntil: "networkidle" });
    await t.getByRole("button", { name: "Edit rules" }).click();
  }
  // Tab 1 removes entry rule 2 and saves first.
  await tab1.page.getByRole("button", { name: "Delete rule 2" }).first().click();
  await tab1.page.locator("#change-summary").fill("tab 1: dropped the EMA filter");
  await tab1.page.getByRole("button", { name: "Save as a new version" }).click();
  await tab1.page.getByText("Saved as v1.1.").waitFor({ timeout: 15000 });
  // Tab 2, still on v1.0, removes entry rule 1 and saves.
  await tab2.page.getByRole("button", { name: "Delete rule 1" }).first().click();
  await tab2.page.locator("#change-summary").fill("tab 2: dropped the RSI rule");
  await tab2.page.getByRole("button", { name: "Save as a new version" }).click();
  const panel = tab2.page.getByTestId("version-conflict");
  const conflicted = await panel.waitFor({ timeout: 15000 }).then(
    () => true,
    () => false,
  );
  const afterConflict = versions(sid);
  L.check(
    "I5 the second tab's save is refused as a conflict, shown in place",
    conflicted && /changed while you were editing/.test(await panel.innerText()),
    conflicted ? (await panel.innerText()).slice(0, 200) : "no conflict panel",
  );
  L.check(
    "I6 nothing merged or overwritten: two versions, strategy holds tab 1's edit",
    afterConflict.length === 2 &&
      L.sql(
        `select jsonb_array_length(entry_conditions) || '|' || (entry_conditions->0->>'subject') from strategies where id='${sid}'`,
      ) === "1|RSI(14)",
  );
  await tab2.page.getByText(/It is now at v1\.1/).waitFor({ timeout: 10000 });
  await L.shot(tab2.page, "I-conflict");

  // The explicit re-base: the same edit, saved as a child of the CURRENT version (v1.1).
  await tab2.page.getByRole("button", { name: "Re-apply my edit to v1.1" }).click();
  await tab2.page.getByRole("button", { name: "Save as a new version" }).click();
  await tab2.page.getByText("Saved as v1.2.").waitFor({ timeout: 15000 });
  const vs = versions(sid);
  const v11 = vs.find((v) => v.v === "1.1");
  const v12 = vs.find((v) => v.v === "1.2");
  L.check(
    "I7 lineage is exact: v1.1 → v1.0, v1.2 → v1.1 (the version it was re-based on)",
    vs.length === 3 &&
      v11?.parent === v10 &&
      v11?.lineage === "child" &&
      v12?.parent === v11?.id &&
      v12?.lineage === "child",
    JSON.stringify(vs.map((v) => [v.v, v.lineage, v.parent && v.parent.slice(0, 8)])),
  );

  // 4. History shows it; the old run still names v1.0, whose snapshot is unchanged.
  await tab1.page.reload({ waitUntil: "networkidle" });
  await tab1.page.getByRole("tab", { name: "Versions" }).click();
  const lines = await tab1.page.getByTestId("version-lineage").allInnerTexts();
  L.check(
    "I8 history shows 'Edited from v1.1', 'Edited from v1.0', 'First version'",
    JSON.stringify(lines) ===
      JSON.stringify(["Edited from v1.1", "Edited from v1.0", "First version"]),
    JSON.stringify(lines),
  );
  await L.shot(tab1.page, "I-history-lineage");
  L.check(
    "I9 the old run still names v1.0 and v1.0's stored definition is byte-identical",
    btRow() === `1.0|${v10}` && versions(sid)[0].md5 === md5Before,
  );
  await tab1.page.goto(`${L.APP}/backtests/new?strategyId=${sid}`, { waitUntil: "networkidle" });
  const elig = await tab1.page.getByTestId("strategy-eligibility").innerText();
  L.check(
    "I10 the new v1.2 is not confirmed and the form says it cannot be backtested yet",
    /not (been )?confirmed|confirm it/i.test(elig) &&
      L.sql(
        `select count(*) from strategy_version_confirmations where strategy_version_id='${v12.id}'`,
      ) === "0",
    elig.slice(0, 160),
  );

  // 5. Replays and direct writes, with the trader's own JWT.
  // A request id names ONE request (0023 G10): reusing v1.2's id for a different save, or
  // for a create, is refused rather than "replayed" as if it had succeeded.
  const reuse = await rest(tab1.page, "POST", "rpc/save_strategy_version", token, {
    p_strategy_id: sid,
    p_patch: { name: "anything" },
    p_change_summary: "replayed",
    p_expected_version_id: v11.id,
    p_request_id: v12.rid,
    p_authoring: null,
  });
  const crossOp = await rest(tab1.page, "POST", "rpc/create_strategy", token, {
    p_strategy: { name: "Lineage I hijack", timeframe: "H1" },
    p_change_summary: "x",
    p_authoring: null,
    p_request_id: v12.rid,
  });
  L.check(
    "I11 v1.2's request id reused for a different save or for a create is refused (22023); nothing created",
    reuse.status === 400 &&
      reuse.body?.code === "22023" &&
      crossOp.status === 400 &&
      crossOp.body?.code === "22023" &&
      versions(sid).length === 3 &&
      L.sql(`select count(*) from strategies where name='Lineage I hijack'`) === "0",
    JSON.stringify([reuse.status, reuse.body?.code, crossOp.status, crossOp.body?.code]),
  );
  const stale = await rest(tab1.page, "POST", "rpc/save_strategy_version", token, {
    p_strategy_id: sid,
    p_patch: { name: "stale" },
    p_change_summary: "stale",
    p_expected_version_id: v10,
    p_request_id: "eeeeeeee-1111-4000-8000-000000000001",
    p_authoring: null,
  });
  L.check(
    "I12 a save from a stale version is refused as a conflict (PT409 → HTTP 409, answered at once), nothing written",
    stale.status === 409 && stale.body?.code === "PT409" && versions(sid).length === 3,
    JSON.stringify(stale.body),
  );
  const directVersion = await rest(tab1.page, "POST", "strategy_versions", token, {
    strategy_id: sid,
    user_id: ID,
    version: "9.9",
    change_summary: "forged",
    definition: def10,
    definition_source: "snapshot",
  });
  const directRules = await rest(tab1.page, "PATCH", `strategies?id=eq.${sid}`, token, {
    entry_conditions: [],
  });
  const directStatus = await rest(tab1.page, "PATCH", `strategies?id=eq.${sid}`, token, {
    status: "archived",
  });
  L.check(
    "I13 a direct version insert and a direct rule edit are refused; filing (status) still works",
    directVersion.status >= 400 &&
      directRules.status >= 400 &&
      directStatus.status === 200 &&
      versions(sid).length === 3 &&
      L.sql(`select jsonb_array_length(entry_conditions) from strategies where id='${sid}'`) ===
        "1",
    JSON.stringify([directVersion.status, directRules.status, directStatus.status]),
  );
  await rest(tab1.page, "PATCH", `strategies?id=eq.${sid}`, token, { status: "draft" });

  // 6 + 7. A strategy saved before 0023 (written as the database owner, which is what the
  // pre-0023 app could do): no lineage recorded, and a live row that drifted from its
  // confirmed snapshot (the strategies row was directly editable before the write guard).
  const legacy = L.sql(`
    with s as (
      insert into strategies (user_id, name, description, market, instruments, timeframe, sessions,
        tags, entry_conditions, exit_conditions, actions, risk, status, version)
      values ('${ID}', 'Lineage I legacy (live drift)', '', 'Forex', '{EUR/USD}', 'H1', '{}', '{}',
        '[]'::jsonb, '[]'::jsonb, '[]'::jsonb, '${JSON.stringify(RISK)}'::jsonb, 'draft', '1.0')
      returning id)
    insert into strategy_versions (strategy_id, user_id, version, change_summary, definition, definition_source)
    select s.id, '${ID}', '1.0', 'saved before lineage tracking',
      jsonb_build_object('name', 'Lineage I legacy (snapshot)', 'description', '', 'market', 'Forex',
        'instruments', '["EUR/USD"]'::jsonb, 'timeframe', 'H1', 'sessions', '[]'::jsonb,
        'entryConditions', '${JSON.stringify([cond("e1", "RSI(14)", "above", "50", "IF")])}'::jsonb,
        'exitConditions', '${JSON.stringify([cond("x1", "RSI(14)", "below", "50", "IF")])}'::jsonb,
        'actions', '[]'::jsonb, 'risk', '${JSON.stringify(RISK)}'::jsonb),
      'snapshot'
    from s returning strategy_id || '|' || id`);
  // psql prints the INSERT command tag after the RETURNING row; take the row.
  const [lsid, lv] = legacy.split("\n")[0].trim().split("|");
  const ldef = JSON.parse(L.sql(`select definition from strategy_versions where id='${lv}'`));
  await rest(tab1.page, "POST", "rpc/confirm_strategy_version", token, {
    p_version_id: lv,
    p_reviewed_definition: ldef,
    p_dispositions: [],
  });
  await tab1.page.goto(`${L.APP}/strategies/${lsid}`, { waitUntil: "networkidle" });
  await tab1.page.getByRole("tab", { name: "Versions" }).click();
  const legacyLine = await tab1.page.getByTestId("version-lineage").first().innerText();
  L.check(
    "I14 a pre-lineage version is labelled 'Ancestry not recorded', not given a parent",
    /Ancestry not recorded/.test(legacyLine) &&
      L.sql(`select coalesce(lineage, 'null') from strategy_versions where id='${lv}'`) === "null",
    legacyLine,
  );
  await L.shot(tab1.page, "I-legacy-label");
  const btl = await runBacktest(tab1.page, lsid);
  const ran = btl
    ? JSON.parse(
        L.sql(
          `select json_build_object('vid', strategy_version_id, 'summary', ai_summary::text, 'trades', (select count(*) from backtest_trades t where t.backtest_id=b.id)) from backtests b where id='${btl}'`,
        ),
      )
    : null;
  L.check(
    "I15 the run replays the confirmed snapshot, not the drifted live row",
    ran &&
      ran.vid === lv &&
      /Lineage I legacy \(snapshot\)/.test(ran.summary) &&
      !/live drift/.test(ran.summary) &&
      ran.trades > 0,
    ran
      ? `trades=${ran.trades} (live row has no entry rules, so any trade came from the snapshot)`
      : "no run",
  );

  // 8. The legacy PREFIX case (0023 G9), as a pre-0023 database holds it: the strategy took
  // the 0001 default 'v1.0', its version row is '1.0' with a RECONSTRUCTED definition, and
  // no ancestry was recorded. Written as the database owner, as the pre-0023 app could.
  const prefixed = L.sql(`
    with s as (
      insert into strategies (user_id, name, description, market, instruments, timeframe, sessions,
        tags, entry_conditions, exit_conditions, actions, risk, status, version)
      values ('${ID}', 'Lineage I prefixed', '', 'Forex', '{EUR/USD}', 'H1', '{}', '{}',
        '${JSON.stringify([cond("p1", "RSI(14)", "above", "50", "IF"), cond("p2", "EMA(20)", "above", "EMA(50)")])}'::jsonb,
        '${JSON.stringify([cond("px", "RSI(14)", "below", "50", "IF")])}'::jsonb, '[]'::jsonb,
        '${JSON.stringify(RISK)}'::jsonb, 'draft', 'v1.0')
      returning *)
    insert into strategy_versions (strategy_id, user_id, version, change_summary, definition, definition_source)
    select s.id, s.user_id, '1.0', 'version history began', strategy_definition_of(s), 'reconstructed'
    from s returning strategy_id || '|' || id`);
  const [psid, pv10] = prefixed.split("\n")[0].trim().split("|");
  L.check(
    "I16 fixture: strategy labelled v1.0, its only row 1.0, reconstructed, no lineage",
    L.sql(
      `select s.version || '|' || v.version || '|' || v.definition_source || '|' || coalesce(v.lineage,'null') from strategies s join strategy_versions v on v.strategy_id=s.id where s.id='${psid}'`,
    ) === "v1.0|1.0|reconstructed|null",
  );
  const pdef = JSON.parse(L.sql(`select definition from strategy_versions where id='${pv10}'`));
  const pmd5 = L.sql(`select definition_md5 from strategy_versions where id='${pv10}'`);
  await rest(tab1.page, "POST", "rpc/confirm_strategy_version", token, {
    p_version_id: pv10,
    p_reviewed_definition: pdef,
    p_dispositions: [],
  });
  const noDoubleV = async (label) => {
    const text = await tab1.page.locator("main").innerText();
    return { ok: !/vv\d/.test(text), sample: (text.match(/v+\d+\.\d+/g) ?? []).slice(0, 6) };
  };
  await tab1.page.goto(`${L.APP}/strategies/${psid}`, { waitUntil: "networkidle" });
  await tab1.page.getByTestId("version-status").waitFor({ timeout: 10000 });
  const statusText = await tab1.page.getByTestId("version-status").innerText();
  const page10 = await noDoubleV();
  L.check(
    "I17 the app resolves the legacy strategy's 1.0 row and respects its confirmation; shown as v1.0, never vv1.0",
    /Version 1\.0 confirmed/.test(statusText) && page10.ok && page10.sample.includes("v1.0"),
    `${statusText.slice(0, 60)} | ${JSON.stringify(page10.sample)}`,
  );
  const pbt10 = await runBacktest(tab1.page, psid);
  const prun = () =>
    L.sql(
      `select strategy_version || '|' || strategy_version_id from backtests where id='${pbt10}'`,
    );
  L.check(
    "I18 a run of the legacy strategy is attributed to the exact 1.0 row (label 1.0, not v1.0)",
    pbt10 && prun() === `1.0|${pv10}`,
    String(pbt10 && prun()),
  );
  await tab1.page.goto(`${L.APP}/strategies/${psid}`, { waitUntil: "networkidle" });
  await tab1.page.getByRole("button", { name: "Edit rules" }).click();
  await tab1.page.getByRole("button", { name: "Delete rule 2" }).first().click();
  await tab1.page.locator("#change-summary").fill("dropped the EMA filter");
  await tab1.page.getByRole("button", { name: "Save as a new version" }).click();
  const savedBanner = await tab1.page
    .getByText(/^Saved as v[\w.]+\.$/)
    .first()
    .innerText({ timeout: 15000 })
    .catch(() => "");
  const prow = JSON.parse(
    L.sql(
      `select json_build_object('s', s.version, 'v', v.version, 'parent', v.parent_version_id, 'lineage', v.lineage, 'src', v.definition_source) from strategies s join strategy_versions v on v.strategy_id = s.id and v.id <> '${pv10}' where s.id='${psid}'`,
    ),
  );
  L.check(
    "I19 saving an edit creates canonical 1.1 (not v1.1) on the strategy and the new row; banner says 'Saved as v1.1.'",
    savedBanner === "Saved as v1.1." && prow.s === "1.1" && prow.v === "1.1",
    `${savedBanner} | ${JSON.stringify(prow)}`,
  );
  L.check(
    "I20 the new 1.1 is a child of the legacy 1.0 row, a snapshot; the legacy row keeps lineage NULL",
    prow.parent === pv10 &&
      prow.lineage === "child" &&
      prow.src === "snapshot" &&
      L.sql(`select coalesce(lineage,'null') from strategy_versions where id='${pv10}'`) === "null",
  );
  L.check(
    "I21 the legacy 1.0 snapshot is byte-identical, still reconstructed; the old run still names it",
    L.sql(
      `select definition_md5 || '|' || definition_source from strategy_versions where id='${pv10}'`,
    ) === `${pmd5}|reconstructed` && prun() === `1.0|${pv10}`,
  );
  await tab1.page.reload({ waitUntil: "networkidle" });
  await tab1.page.getByRole("tab", { name: "Versions" }).click();
  const page11 = await noDoubleV();
  const plines = await tab1.page.getByTestId("version-lineage").allInnerTexts();
  L.check(
    "I22 history shows v1.1 'Edited from v1.0' and v1.0 'Ancestry not recorded'; no vv anywhere",
    page11.ok &&
      page11.sample.includes("v1.1") &&
      page11.sample.includes("v1.0") &&
      JSON.stringify(plines) ===
        JSON.stringify([
          "Edited from v1.0",
          "Ancestry not recorded (saved before lineage tracking)",
        ]),
    `${JSON.stringify(page11.sample)} | ${JSON.stringify(plines)}`,
  );
  const caveat = await tab1.page.getByText(/Rules reconstructed/).count();
  L.check(
    "I25 the reconstructed v1.0 is shown as reconstructed (not as an original snapshot); v1.1 is not",
    caveat === 1,
    `caveats=${caveat}`,
  );
  await L.shot(tab1.page, "I-prefixed-history");
  const pv11 = L.sql(
    `select id from strategy_versions where strategy_id='${psid}' and version='1.1'`,
  );
  await rest(tab1.page, "POST", "rpc/confirm_strategy_version", token, {
    p_version_id: pv11,
    p_reviewed_definition: JSON.parse(
      L.sql(`select definition from strategy_versions where id='${pv11}'`),
    ),
    p_dispositions: [],
  });
  const pbt11 = await runBacktest(tab1.page, psid);
  L.check(
    "I23 a new run resolves the newly saved 1.1 row; the old run keeps 1.0",
    pbt11 &&
      L.sql(
        `select strategy_version || '|' || strategy_version_id from backtests where id='${pbt11}'`,
      ) === `1.1|${pv11}` &&
      prun() === `1.0|${pv10}`,
  );
  await tab1.page.goto(`${L.APP}/backtests/${pbt10}`, { waitUntil: "networkidle" });
  const oldRunPage = await noDoubleV();
  L.check(
    "I24 the old run's page shows v1.0, never vv1.0",
    oldRunPage.ok && oldRunPage.sample.includes("v1.0"),
    JSON.stringify(oldRunPage.sample),
  );

  console.log(
    "console errors:",
    [...tab1.consoleErrors, ...tab2.consoleErrors]
      .filter((e) => !/404|409|400|403/.test(e))
      .slice(0, 8),
  );
  await tab2.b.close();
  await tab1.b.close();
  L.summary("journeyI");
})();
