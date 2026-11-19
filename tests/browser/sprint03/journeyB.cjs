// Journey B — "Build with blocks" (guided, six steps) on the local stack: AND/OR grouping,
// a mode switch that loses nothing, review + confirmation, then the backtest form's risk
// precedence (strategy → override kept across strategy switch → reset).
const L = require("./lib.cjs");

async function pick(page, triggerLabel, optionName) {
  await page.getByLabel(triggerLabel, { exact: true }).click();
  await page.getByRole("option", { name: optionName }).click();
}

(async () => {
  const { b, page, consoleErrors } = await L.browser();
  await L.signIn(page, "trader-a@local.test");
  await page.goto(`${L.APP}/strategies/new`, { waitUntil: "networkidle" });
  // A previous unsaved draft may be offered; this journey starts clean.
  if (await page.getByRole("button", { name: "Discard it" }).count()) {
    await page.getByRole("button", { name: "Discard it" }).click();
  }
  await page.getByRole("button", { name: "Build with blocks" }).click();
  const current = page.locator('nav[aria-label="Strategy builder steps"] [aria-current="step"]');
  L.check(
    "B1 six steps, step 1 current",
    (await page.locator('nav[aria-label="Strategy builder steps"] li').count()) === 6 &&
      /step 1/i.test(await current.innerText()),
  );

  // 1 basics
  await page.getByLabel("Strategy name").fill("B — EMA trend (blocks)");
  await pick(page, "Instrument", /^EUR\/USD · Forex$/);
  await pick(page, "Timeframe", /^1 hour$/);
  await page.getByRole("button", { name: /^Next/ }).click();
  // 2 context
  await page.getByRole("checkbox", { name: "London" }).click();
  L.check(
    "B2 no day-of-week filter offered, and it says why",
    /Day-of-week filters are not offered/.test(await page.locator("main").innerText()),
  );
  await page.getByRole("button", { name: /^Next/ }).click();
  // 3 entry: two indicator rules, the second joined with OR
  await page.getByRole("button", { name: "Add indicator rule" }).click();
  await page.getByRole("button", { name: "Add indicator rule" }).click();
  await page
    .getByRole("radiogroup", { name: "How rule 2 joins the one above" })
    .getByRole("radio", { name: "Or" })
    .click();
  const reads = await page.locator("text=How this reads").locator("..").innerText();
  L.check(
    "B3 'How this reads' shows two alternative groups (IF … / OR …)",
    /IF /.test(reads) && /\nOR /.test(reads),
    reads.replace(/\n/g, " | "),
  );
  await L.shot(page, "B-entry");

  // Mode switch: describe instead, then come back — nothing lost.
  await page.getByRole("button", { name: "Continue by describing it instead" }).click();
  await page.getByRole("button", { name: "Build with blocks instead" }).click();
  await page
    .locator('nav[aria-label="Strategy builder steps"]')
    .getByRole("button", { name: /Entry/ })
    .click();
  const after = await page
    .locator("text=How this reads")
    .locator("..")
    .innerText()
    .catch(() => "");
  L.check(
    "B4 switching modes and back keeps both rules and the OR",
    after === reads,
    after.replace(/\n/g, " | "),
  );
  await page.getByRole("button", { name: /^Next/ }).click();

  // 4 exit
  await pick(page, "Stop-loss type", "ATR multiple");
  await page.getByLabel("Stop-loss value").fill("1.5");
  await pick(page, "Take-profit type", "Multiple of risk (R)");
  await page.getByLabel("Take-profit value").fill("2");
  // AC-SB-03 in the browser: the two time exits the engine supports.
  await page.getByLabel("Close the trade after this many bars").fill("12");
  await page.getByRole("checkbox", { name: /Close any open trade at the end of the day/ }).click();
  await page.getByRole("button", { name: /^Next/ }).click();
  // 5 risk
  await page.getByLabel("Risk per trade (%) — optional").fill("0.75");
  await page.getByRole("button", { name: /^Next/ }).click();
  // 6 review
  await page.getByText("This is my strategy, exactly as shown above.").waitFor();
  const review = await page.locator("main").innerText();
  L.check(
    "B5 review shows the OR group and the exits",
    /OR/.test(review) &&
      /1\.5x ATR\(14\)/.test(review) &&
      /2R/.test(review) &&
      /close after 12 bars; close at the end of the UTC day/.test(review),
  );
  await L.shot(page, "B-review");
  const groups = page.locator("fieldset:has(legend.sr-only)");
  for (let i = 0; i < (await groups.count()); i++) {
    const g = groups.nth(i);
    if (!(await g.locator("input:checked").count()))
      await g.locator('input[type="radio"]').first().check();
  }
  await page.getByLabel("This is my strategy, exactly as shown above.").click();
  await page.getByRole("button", { name: "Save and confirm this version" }).click();
  await page.waitForURL(/\/strategies\/[0-9a-f-]{36}$/, { timeout: 20000 });
  const strategyId = page.url().split("/").pop();
  await page.getByTestId("version-status").waitFor();
  L.check(
    "B6 confirmed on the strategy page",
    /can be backtested/.test(await page.getByTestId("version-status").innerText()),
  );

  const v = JSON.parse(
    L.sql(
      `select json_build_object('def', definition, 'auth', authoring, 'conf', (select count(*) from strategy_version_confirmations c where c.strategy_version_id = v.id)) from strategy_versions v where strategy_id='${strategyId}'`,
    ),
  );
  const ec = v.def.entryConditions;
  L.check(
    "B7 stored: provenance structured-builder, guided mode, modes used recorded",
    v.auth.provenance === "structured-builder" &&
      v.auth.mode === "guided" &&
      Array.isArray(v.auth.modesUsed),
    JSON.stringify({ p: v.auth.provenance, m: v.auth.mode, used: v.auth.modesUsed }),
  );
  L.check(
    "B8 stored: two rules, second joined OR",
    ec.length === 2 && ec[1].join === "OR",
    ec.map((c) => c.join).join(","),
  );
  L.check(
    "B9 stored: London, 1.5x ATR stop, 2R target, 0.75% risk",
    JSON.stringify(v.def.sessions) === '["London"]' &&
      v.def.risk.stopLoss === "1.5x ATR(14)" &&
      v.def.risk.takeProfit === "2R" &&
      v.def.risk.riskPerTradePct === 0.75,
    JSON.stringify(v.def.risk),
  );
  L.check(
    "B9b stored: time stop after 12 bars and flat at the UTC day end, as typed fields",
    v.def.risk.maxBarsInTrade === 12 && v.def.risk.flatAtUtcDayEnd === true,
    JSON.stringify(v.def.risk),
  );
  L.check("B10 exactly one confirmation", v.conf === 1);

  // Backtest form: risk precedence.
  await page.goto(`${L.APP}/backtests/new?strategyId=${strategyId}`, { waitUntil: "networkidle" });
  const src = page.getByTestId("risk-source");
  await src.waitFor();
  const risk = page.locator("#riskPerTradePct");
  L.check(
    "B11 strategy's declared risk wins over profile",
    (await src.getAttribute("data-source")) === "strategy" && (await risk.inputValue()) === "0.75",
    await src.innerText(),
  );
  await risk.fill("2");
  L.check(
    "B12 a typed value is an override, labelled",
    (await src.getAttribute("data-source")) === "override",
  );
  // Switch strategy: the override stays.
  await page.locator("#strategyId").click();
  await page
    .getByRole("option", { name: /A — RSI rebound/ })
    .first()
    .click();
  await page.waitForTimeout(800);
  L.check(
    "B13 switching strategy does not replace the override",
    (await risk.inputValue()) === "2" && (await src.getAttribute("data-source")) === "override",
  );
  await page.getByRole("button", { name: "Use the default" }).click();
  L.check(
    "B14 reset returns to the precedence (A declares none → profile 0.5)",
    (await risk.inputValue()) === "0.5" && (await src.getAttribute("data-source")) === "profile",
    await src.innerText(),
  );
  await L.shot(page, "B-backtest-risk");

  console.log("console errors:", consoleErrors.filter((e) => !/404/.test(e)).slice(0, 8));
  await b.close();
  L.summary("journeyB");
})();
