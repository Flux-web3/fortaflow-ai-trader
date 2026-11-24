// Journey F — no backtest bypass. An unconfirmed version is refused by the UI (direct
// route), by PostgREST (forged insert with the trader's real JWT — the 0022 trigger), and
// across tenants (RPC and insert). A stale review cannot confirm. Then confirming from the
// strategy page makes the same version runnable. Real database and real PostgREST.
const L = require("./lib.cjs");

async function pick(page, label, option) {
  await page.getByLabel(label, { exact: true }).click();
  await page.getByRole("option", { name: option }).click();
}
async function rest(page, path, body, token) {
  return page.evaluate(
    async ({ path, body, token, anon }) => {
      const r = await fetch(`http://127.0.0.1:54390/rest/v1/${path}`, {
        method: "POST",
        headers: {
          apikey: anon,
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
          Prefer: "return=representation",
        },
        body: JSON.stringify(body),
      });
      return { status: r.status, body: await r.json().catch(() => null) };
    },
    { path, body, token, anon: require_anon },
  );
}
const require_anon = require("node:fs")
  .readFileSync(require("node:path").join(__dirname, "anon.key"), "utf8")
  .trim();
const tokenOf = (page) =>
  page.evaluate(() => {
    const k = Object.keys(localStorage).find((x) => /^sb-.*-auth-token$/.test(x));
    return JSON.parse(localStorage.getItem(k)).access_token;
  });

(async () => {
  const { b, page, consoleErrors } = await L.browser();
  await L.signIn(page, "trader-a@local.test");
  // Save an UNCONFIRMED version through the real builder.
  await page.goto(`${L.APP}/strategies/new`, { waitUntil: "networkidle" });
  if (await page.getByRole("button", { name: "Discard it" }).count())
    await page.getByRole("button", { name: "Discard it" }).click();
  await page.getByRole("button", { name: "Build with blocks" }).click();
  await page.getByLabel("Strategy name").fill("F — saved unconfirmed");
  await pick(page, "Instrument", /^GBP\/USD · Forex$/);
  await pick(page, "Timeframe", /^4 hours$/);
  await page
    .locator('nav[aria-label="Strategy builder steps"]')
    .getByRole("button", { name: /Entry/ })
    .click();
  await page.getByRole("button", { name: "Add indicator rule" }).click();
  await page
    .locator('nav[aria-label="Strategy builder steps"]')
    .getByRole("button", { name: /Review/ })
    .click();
  await page.getByRole("button", { name: "Save as unconfirmed draft" }).click();
  await page.waitForURL(/\/strategies\/[0-9a-f-]{36}$/, { timeout: 20000 });
  const strategyId = page.url().split("/").pop();
  const status = await page.getByTestId("version-status").innerText();
  L.check(
    "F1 strategy page: saved but not confirmed, cannot be backtested",
    /not confirmed/.test(status) && /cannot be backtested/.test(status),
  );
  const ver = JSON.parse(
    L.sql(
      `select json_build_object('id', id, 'def', definition) from strategy_versions where strategy_id='${strategyId}'`,
    ),
  );

  // Direct route.
  await page.goto(`${L.APP}/backtests/new?strategyId=${strategyId}`, { waitUntil: "networkidle" });
  await page.getByTestId("strategy-eligibility").waitFor();
  L.check(
    "F2 direct route: the form says it is not confirmed and links to confirm",
    /not confirmed/.test(await page.getByTestId("strategy-eligibility").innerText()) &&
      (await page.getByRole("link", { name: "Review and confirm it" }).count()) === 1,
  );
  L.check(
    "F3 direct route: Run is disabled",
    await page.getByRole("button", { name: "Run backtest" }).isDisabled(),
  );
  await L.shot(page, "F-direct-route-blocked");

  // Forged insert with the trader's own token.
  const token = await tokenOf(page);
  const forged = await rest(
    page,
    "backtests",
    {
      user_id: "11111111-1111-4111-8111-111111111111",
      strategy_id: strategyId,
      strategy_version_id: ver.id,
      instrument: "GBP/USD",
      timeframe: "H4",
      period_start: "2024-01-01",
      period_end: "2024-06-01",
      status: "running",
    },
    token,
  );
  L.check(
    "F4 forged insert of an unconfirmed version is refused by the 0022 gate",
    forged.status >= 400 &&
      forged.body?.code === "55000" &&
      /is not confirmed/.test(forged.body?.message ?? ""),
    `${forged.status} ${forged.body?.code} ${forged.body?.message}`,
  );

  // Stale review cannot confirm.
  const stale = await rest(
    page,
    "rpc/confirm_strategy_version",
    {
      p_version_id: ver.id,
      p_reviewed_definition: { ...ver.def, name: "something else" },
      p_dispositions: [],
    },
    token,
  );
  L.check(
    "F5 confirming a definition other than the stored one is refused (stale)",
    stale.status >= 400 && stale.body?.code === "55000",
    `${stale.status} ${stale.body?.code}`,
  );
  // Bad disposition shape.
  const bad = await rest(
    page,
    "rpc/confirm_strategy_version",
    {
      p_version_id: ver.id,
      p_reviewed_definition: ver.def,
      p_dispositions: [{ kind: "x", subject: "y", disposition: "ignore-it" }],
    },
    token,
  );
  L.check(
    "F6 an unknown disposition value is refused (22023)",
    bad.status >= 400 && bad.body?.code === "22023",
    `${bad.status} ${bad.body?.code}`,
  );
  // Confirmation rows are not writable directly.
  const direct = await rest(
    page,
    "strategy_version_confirmations",
    {
      strategy_version_id: ver.id,
      user_id: "11111111-1111-4111-8111-111111111111",
      definition_md5: "0".repeat(32),
    },
    token,
  );
  L.check(
    "F7 the confirmation table cannot be written directly",
    direct.status >= 400,
    `${direct.status} ${direct.body?.code}`,
  );

  // Cross-tenant, with another real user's token.
  const other = await L.browser();
  await L.signIn(other.page, "other-tenant@local.test");
  const otherToken = await tokenOf(other.page);
  const xConfirm = await rest(
    other.page,
    "rpc/confirm_strategy_version",
    { p_version_id: ver.id, p_reviewed_definition: ver.def, p_dispositions: [] },
    otherToken,
  );
  L.check(
    "F8 another tenant cannot confirm it (P0002, existence not revealed)",
    xConfirm.status >= 400 && xConfirm.body?.code === "P0002",
    `${xConfirm.status} ${xConfirm.body?.code}`,
  );
  const xInsert = await rest(
    other.page,
    "backtests",
    {
      user_id: "33333333-3333-4333-8333-333333333333",
      strategy_id: strategyId,
      strategy_version_id: ver.id,
      instrument: "GBP/USD",
      timeframe: "H4",
      period_start: "2024-01-01",
      period_end: "2024-06-01",
      status: "running",
    },
    otherToken,
  );
  L.check(
    "F9 another tenant cannot run it (refused without revealing it: FK/RLS, not the gate)",
    xInsert.status >= 400 && ["23503", "42501"].includes(xInsert.body?.code),
    `${xInsert.status} ${xInsert.body?.code}`,
  );
  await other.b.close();
  L.check(
    "F10 still no confirmation and no backtest in the database",
    L.sql(
      `select (select count(*) from strategy_version_confirmations where strategy_version_id='${ver.id}') || '/' || (select count(*) from backtests where strategy_id='${strategyId}')`,
    ) === "0/0",
  );

  // Confirm from the strategy page, then the same version runs.
  await page.goto(`${L.APP}/strategies/${strategyId}`, { waitUntil: "networkidle" });
  await page.getByRole("button", { name: /Review and confirm version/ }).click();
  const groups = page.locator("fieldset:has(legend.sr-only)");
  for (let i = 0; i < (await groups.count()); i++) {
    const g = groups.nth(i);
    if (!(await g.locator("input:checked").count()))
      await g.locator('input[type="radio"]').first().check();
  }
  await page.getByLabel("This is my strategy, exactly as shown above.").click();
  await page.getByRole("button", { name: /^Confirm version/ }).click();
  await page.getByText(/confirmed on .* can be backtested/).waitFor({ timeout: 10000 });
  L.check("F11 confirmed from the strategy page", true);
  await page.goto(`${L.APP}/backtests/new?strategyId=${strategyId}`, { waitUntil: "networkidle" });
  await page.getByTestId("strategy-eligibility").waitFor();
  L.check(
    "F12 the same version is now eligible",
    /confirmed and can be backtested/.test(
      await page.getByTestId("strategy-eligibility").innerText(),
    ) && (await page.getByRole("button", { name: "Run backtest" }).isEnabled()),
  );
  // Control: the same forged request, now that the version is confirmed, is accepted —
  // so F4's refusal was the confirmation gate and nothing else.
  const okInsert = await rest(
    page,
    "backtests",
    {
      user_id: "11111111-1111-4111-8111-111111111111",
      strategy_id: strategyId,
      strategy_version_id: ver.id,
      instrument: "GBP/USD",
      timeframe: "H4",
      period_start: "2024-01-01",
      period_end: "2024-06-01",
      status: "running",
    },
    await tokenOf(page),
  );
  L.check(
    "F13 control: the identical request succeeds once confirmed (F4 was the gate)",
    okInsert.status === 201,
    `${okInsert.status} ${okInsert.body?.code ?? ""} ${okInsert.body?.message ?? ""}`,
  );
  console.log(
    "console errors:",
    consoleErrors.filter((e) => !/404|40\d|55000/.test(e)).slice(0, 8),
  );
  await b.close();
  L.summary("journeyF");
})();
