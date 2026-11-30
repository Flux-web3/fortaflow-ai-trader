// Journey E — Settings preferences editor (strict read, retry, dirty state, save failure,
// market interest ≠ support, unset balance) and the backtest form under a DELAYED profile
// read: what the trader types is never overwritten. Failures/delays are injected by the
// local stack (labelled); the data is the real database.
const L = require("./lib.cjs");
const ID = "22222222-2222-4222-8222-222222222222";
const risk = () => L.sql(`select risk_pct::float from profiles where id='${ID}'`);

(async () => {
  L.sql(
    `update profiles set onboarded=true, markets='{Forex,Equities}', styles='{Swing}', risk_pct=0.5, starting_equity=null where id='${ID}'`,
  );
  const { b, page, consoleErrors } = await L.browser();
  await L.signIn(page, "new-trader@local.test");

  // Strict read: a failed read is an error with retry, not defaults.
  await L.setMode({ failPrefsGet: 99 });
  await page.goto(`${L.APP}/settings`, { waitUntil: "networkidle" });
  const panel = page
    .locator("section,div")
    .filter({ has: page.getByText("Trading preferences", { exact: true }) })
    .last();
  await page.getByText("injected read failure").waitFor({ timeout: 10000 });
  L.check(
    "E1 failed read shows the error, not defaults",
    (await page.getByTestId("preferences-form").count()) === 0,
  );
  await L.shot(page, "E-settings-read-failure");
  await L.setMode({ failPrefsGet: 0 });
  await page.getByRole("button", { name: "Try again" }).first().click();
  await page.getByTestId("preferences-form").waitFor({ timeout: 10000 });
  L.check(
    "E2 retry loads the stored preferences",
    (await page.locator("#preferences-risk").inputValue()) === "0.5",
  );

  const coverage = await page.getByTestId("market-coverage").innerText();
  L.check(
    "E3 interest ≠ support: forex lists MVP instruments",
    /Forex:.*EUR\/USD, GBP\/USD, USD\/JPY/.test(coverage),
  );
  L.check(
    "E4 interest ≠ support: equities enables nothing",
    /Equities:.*does not enable any instrument/.test(coverage),
    coverage.replace(/\n/g, " | "),
  );
  L.check(
    "E5 starting balance shown as unset, field empty",
    (await page.getByTestId("starting-equity-unset").count()) === 1 &&
      (await page.locator("#starting-equity").inputValue()) === "",
  );

  // Dirty + save failure + retry.
  await page.locator("#preferences-risk").fill("1.5");
  await page.getByRole("button", { name: "Crypto", exact: true }).click();
  L.check(
    "E6 unsaved changes are flagged",
    await page.getByTestId("preferences-dirty").isVisible(),
  );
  await L.setMode({ failProfilePatch: 1 });
  await page.getByRole("button", { name: "Save preferences" }).click();
  await page.getByTestId("preferences-save-failure").waitFor({ timeout: 10000 });
  L.check(
    "E7 failed save says so; edits kept; DB unchanged",
    (await page.locator("#preferences-risk").inputValue()) === "1.5" && risk() === "0.5",
  );
  await L.shot(page, "E-settings-save-failure");
  await page
    .getByTestId("preferences-save-failure")
    .getByRole("button", { name: "Try again" })
    .click();
  await page.waitForFunction(
    () => !document.querySelector('[data-testid="preferences-dirty"]'),
    null,
    { timeout: 10000 },
  );
  L.check(
    "E8 retry saves; DB holds 1.5 and Crypto",
    risk() === "1.5" && /Crypto/.test(L.sql(`select markets::text from profiles where id='${ID}'`)),
  );

  // Delayed profile on the backtest form: typing first, profile later.
  await L.setMode({ delayPrefsGetMs: 4000 });
  await page.goto(`${L.APP}/backtests/new`, { waitUntil: "domcontentloaded" });
  const field = page.locator("#riskPerTradePct");
  await field.waitFor();
  const src = page.getByTestId("risk-source");
  L.check(
    "E9 before the profile arrives: labelled placeholder",
    (await src.getAttribute("data-source")) === "fallback",
    await src.innerText(),
  );
  await field.fill("3");
  await page.waitForTimeout(5500); // the delayed profile read resolves meanwhile
  L.check(
    "E10 a late profile never overwrites what was typed",
    (await field.inputValue()) === "3" && (await src.getAttribute("data-source")) === "override",
  );
  await page.getByRole("button", { name: "Use the default" }).click();
  L.check(
    "E11 reset shows the (now loaded) profile risk",
    (await field.inputValue()) === "1.5" && (await src.getAttribute("data-source")) === "profile",
    await src.innerText(),
  );
  await L.setMode({ delayPrefsGetMs: 0 });

  // Unconfirmed strategy: direct route is blocked in the UI.
  L.sql(`insert into strategies (id, user_id, name, description, market, instruments, timeframe, sessions, status, entry_conditions, exit_conditions, actions, risk, version)
         select gen_random_uuid(), '${ID}', 'E — unconfirmed', '', 'Forex', '{EUR/USD}', 'H1', '{}', 'draft', '[]', '[]', '[]', '{}', '1.0' where not exists (select 1 from strategies where name='E — unconfirmed')`);
  console.log("console errors:", consoleErrors.filter((e) => !/404|503/.test(e)).slice(0, 8));
  await b.close();
  L.summary("journeyE");
})();
