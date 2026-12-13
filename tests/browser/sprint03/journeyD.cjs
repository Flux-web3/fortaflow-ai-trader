// Journey D — onboarding: a failed preferences save is a real failure with a retry, never
// a completed onboarding. The failure is injected by the local stack (labelled) on the
// first PATCH of public.profiles; everything else is the real database.
const L = require("./lib.cjs");
const ID = "22222222-2222-4222-8222-222222222222";
const prof = () =>
  JSON.parse(
    L.sql(
      `select row_to_json(p) from (select onboarded, markets, styles, risk_pct::float, starting_equity from profiles where id='${ID}') p`,
    ),
  );

(async () => {
  L.sql(
    `update profiles set onboarded=false, markets='{}', styles='{}', risk_pct=1, starting_equity=null where id='${ID}'`,
  );
  const { b, page, consoleErrors } = await L.browser({ width: 390, height: 844 }); // phone width
  await L.signIn(page, "new-trader@local.test");
  await page.waitForURL(/\/onboarding/, { timeout: 15000 });
  L.check("D1 a new account is sent to onboarding", /\/onboarding/.test(page.url()));
  await page.getByRole("button", { name: "Forex", exact: true }).click();
  await page.getByRole("button", { name: "Equities", exact: true }).click();
  await page.getByRole("button", { name: "Continue" }).click();
  await page.getByRole("button", { name: "Swing", exact: true }).click();
  await page.getByRole("button", { name: "Continue" }).click();
  await page.getByRole("button", { name: "0.5%", exact: true }).click();
  await page.getByRole("button", { name: "Continue" }).click();

  await L.setMode({ failProfilePatch: 1 });
  await page.getByRole("button", { name: "Skip for now" }).click();
  const alert = page.getByTestId("onboarding-save-failure");
  await alert.waitFor({ timeout: 10000 });
  const text = await alert.innerText();
  L.check(
    "D2 failure shown in place with the reason",
    /Setup is not finished/.test(text) && /injected failure/.test(text),
    text.replace(/\n/g, " "),
  );
  L.check("D3 answers kept; nothing marked complete", /answers are still here/i.test(text));
  L.check("D4 still on onboarding", /\/onboarding/.test(page.url()));
  let p = prof();
  L.check(
    "D5 database: not onboarded, preferences untouched",
    p.onboarded === false && p.markets.length === 0,
    JSON.stringify(p),
  );
  await L.shot(page, "D-failure-phone");

  await alert.getByRole("button", { name: "Try again" }).click();
  await page.waitForURL(/\/dashboard/, { timeout: 15000 });
  p = prof();
  L.check("D6 retry completes: dashboard", /\/dashboard/.test(page.url()));
  L.check(
    "D7 database: onboarded with exactly the answers given",
    p.onboarded === true &&
      JSON.stringify(p.markets) === '["Forex","Equities"]' &&
      JSON.stringify(p.styles) === '["Swing"]' &&
      p.risk_pct === 0.5,
    JSON.stringify(p),
  );
  L.check("D8 starting balance still unset (never supplied)", p.starting_equity === null);

  // Manual workflow without a broker: the journal and builder are reachable.
  await page.goto(`${L.APP}/strategies/new`, { waitUntil: "networkidle" });
  L.check(
    "D9 no broker needed: the builder opens",
    await page.getByRole("button", { name: "Build with blocks" }).isVisible(),
  );
  console.log("console errors:", consoleErrors.filter((e) => !/404|503/.test(e)).slice(0, 8));
  await b.close();
  L.summary("journeyD");
})();
