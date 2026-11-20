// Journey H — FFB-053 remaining verification on the local stack (real PostgREST + Postgres;
// Auth is the labelled local mock):
//   1. explicit page reload: saved markets, styles and default risk come back from the DB;
//   2. preferences are user-scoped: another tenant can neither read nor change them;
//   3. market interest does not enable instruments: the backtest instrument list is the fixed
//      supported list whatever the trader is interested in;
//   4. CSV import regression: a broker CSV imports exactly its rows, for this user only, with
//      the values in the file, and a duplicate re-import is detected.
const fs = require("node:fs");
const path = require("node:path");
const L = require("./lib.cjs");
const ID = "22222222-2222-4222-8222-222222222222";
const OTHER = "33333333-3333-4333-8333-333333333333";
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

(async () => {
  L.sql(
    `update profiles set onboarded=true, markets='{Forex,Equities}', styles='{Swing}', risk_pct=0.5 where id='${ID}'`,
  );
  L.sql(`delete from journal_entries where user_id in ('${ID}','${OTHER}')`);
  const { b, page, consoleErrors } = await L.browser();
  await L.signIn(page, "new-trader@local.test");

  // 1. Save, then an explicit reload.
  await page.goto(`${L.APP}/settings`, { waitUntil: "networkidle" });
  await page.getByTestId("preferences-form").waitFor();
  await page.getByRole("button", { name: "Metals", exact: true }).click();
  await page.getByRole("button", { name: "Intraday", exact: true }).click();
  await page.locator("#preferences-risk").fill("0.75");
  await page.getByRole("button", { name: "Save preferences" }).click();
  await page.waitForFunction(
    () => !document.querySelector('[data-testid="preferences-dirty"]'),
    null,
    {
      timeout: 10000,
    },
  );
  await page.reload({ waitUntil: "networkidle" });
  await page.getByTestId("preferences-form").waitFor();
  const pressed = async (name) =>
    (await page.getByRole("button", { name, exact: true }).getAttribute("aria-pressed")) === "true";
  L.check(
    "H1 after a full page reload: risk, markets and styles are what was saved",
    (await page.locator("#preferences-risk").inputValue()) === "0.75" &&
      (await pressed("Metals")) &&
      (await pressed("Equities")) &&
      (await pressed("Intraday")) &&
      (await pressed("Swing")),
  );
  const row = L.sql(
    `select risk_pct::float || '|' || markets::text || '|' || styles::text from profiles where id='${ID}'`,
  );
  L.check(
    "H2 database holds the same values",
    row === "0.75|{Forex,Equities,Metals}|{Swing,Intraday}",
    row,
  );
  await L.shot(page, "H-settings-after-reload");

  // 2. User scope, with another real user's token.
  const other = await L.browser();
  await L.signIn(other.page, "other-tenant@local.test");
  const otherToken = await tokenOf(other.page);
  const read = await rest(
    other.page,
    "GET",
    `profiles?select=markets,risk_pct&id=eq.${ID}`,
    otherToken,
  );
  L.check(
    "H3 another tenant cannot read these preferences",
    read.status === 200 && Array.isArray(read.body) && read.body.length === 0,
    JSON.stringify(read),
  );
  const write = await rest(other.page, "PATCH", `profiles?id=eq.${ID}`, otherToken, {
    risk_pct: 9,
    markets: ["Futures"],
  });
  L.check(
    "H4 another tenant cannot change them (no row matched)",
    write.status === 200 && write.body.length === 0,
    JSON.stringify(write),
  );
  L.check(
    "H5 database unchanged after the attempt",
    L.sql(`select risk_pct::float from profiles where id='${ID}'`) === "0.75",
  );
  await other.b.close();

  // 3. Interest in Equities/Metals enables no instrument.
  await page.goto(`${L.APP}/backtests/new`, { waitUntil: "networkidle" });
  await page.locator("#instrument").click();
  const options = (await page.getByRole("option").allInnerTexts()).map((s) => s.trim());
  await page.keyboard.press("Escape");
  L.check(
    "H6 backtest instruments are the fixed supported list, not the trader's interests",
    options.length > 0 && !options.some((o) => /AAPL|TSLA|SPX|ES1|NQ1|stock|equit|future/i.test(o)),
    options.join(", "),
  );

  // 4. CSV import regression.
  const csv = path.join(require("node:os").tmpdir(), `ff-import-${Date.now()}.csv`);
  fs.writeFileSync(
    csv,
    [
      "Symbol,Direction,Entry price,Exit price,Profit,Close time",
      "EURUSD,buy,1.0820,1.0865,45.00,2026-03-14 10:00",
      "GBPUSD,sell,1.2750,1.2700,50.00,2026-03-15 11:00",
    ].join("\n"),
  );
  const importOnce = async () => {
    await page.goto(`${L.APP}/journal/import`, { waitUntil: "networkidle" });
    await page.locator('input[type="file"]').setInputFiles(csv);
    return page.getByRole("button", { name: /^Import \d+ trades?$/ });
  };
  let btn = await importOnce();
  await btn.waitFor({ timeout: 10000 });
  L.check(
    "H7 the preview finds exactly the two rows",
    /Import 2 trades/.test(await btn.innerText()),
  );
  await btn.click();
  await page.waitForURL(/\/journal$/, { timeout: 15000 });
  const rows = JSON.parse(
    L.sql(
      `select coalesce(json_agg(json_build_object('u', user_id, 'i', instrument, 'd', direction, 'e', entry_price::float, 'x', exit_price::float, 'p', pnl::float) order by traded_at), '[]') from journal_entries where user_id in ('${ID}','${OTHER}')`,
    ),
  );
  L.check(
    "H8 exactly the file's two trades, for this user only, with the file's values",
    rows.length === 2 &&
      rows.every((r) => r.u === ID) &&
      rows[0].i.replace("/", "") === "EURUSD" &&
      rows[0].e === 1.082 &&
      rows[0].x === 1.0865 &&
      rows[0].p === 45 &&
      rows[1].i.replace("/", "") === "GBPUSD" &&
      rows[1].p === 50,
    JSON.stringify(rows),
  );
  btn = await importOnce();
  const dup = page.getByText(/2 of these trades already look to be in your journal/);
  const seen = await dup.waitFor({ timeout: 10000 }).then(
    () => true,
    () => false,
  );
  L.check(
    "H9 re-importing the same file is detected as duplicates and left out by default",
    seen && /Import 0 trades/.test(await btn.innerText()) && (await btn.isDisabled()),
  );
  L.check(
    "H10 nothing was written by just previewing the re-import",
    L.sql(`select count(*) from journal_entries where user_id='${ID}'`) === "2",
  );
  await L.shot(page, "H-import-duplicates");

  console.log("console errors:", consoleErrors.filter((e) => !/404/.test(e)).slice(0, 8));
  await b.close();
  L.summary("journeyH");
})();
