// Journey A — "Describe your strategy" (text-first), local stack, interpreter UNCONFIGURED
// (so the keyword parser is used and must say so). Through clarification, review,
// dispositions, explicit confirmation, then a backtest of the confirmed version.
const L = require("./lib.cjs");

const TEXT =
  "I go long when RSI(14) crosses above 30 on strong momentum. My stop is 20 pips. I only trade when it feels right.";

async function answerAll(page, log) {
  for (let i = 0; i < 14; i++) {
    const q = page.locator('p:text-matches("^Why:")').first();
    if (!(await q.count())) return;
    const block = q.locator("..");
    const prompt = (await block.locator("p").first().innerText()).trim();
    let action;
    if (/timeframe/i.test(prompt) && (await block.getByTestId("free-text-answer").count())) {
      // AC-SB-13 in the browser: a contradictory answer is refused in place, then the
      // trader's own words are accepted.
      const words = block.getByTestId("free-text-answer");
      await words.getByRole("textbox").fill("H1 or maybe the 4h");
      await words.getByRole("button", { name: "Send" }).click();
      const refusal = await words
        .getByRole("alert")
        .innerText()
        .catch(() => "");
      log.push({ prompt, action: `refused: ${refusal}` });
      await words.getByRole("textbox").fill("the one hour chart");
      await words.getByRole("button", { name: "Send" }).click();
      action = "answered in words: the one hour chart";
    } else if (await block.getByRole("radiogroup").count()) {
      const radios = block.getByRole("radio");
      const names = await radios.allInnerTexts();
      const pick =
        names.find((n) => n === "BTC/USD") ?? names.find((n) => n === "1 hour") ?? names[0];
      await block.getByRole("radio", { name: pick, exact: true }).click();
      await block.getByRole("button", { name: "Answer" }).click();
      action = `chose ${pick}`;
    } else if (await block.getByLabel("Distance").count()) {
      if (/stop/i.test(prompt)) {
        await block.getByLabel("Distance").fill("1.5");
        await block.getByLabel("Unit").selectOption("atr");
        await block.getByRole("button", { name: "Answer" }).click();
        action = "answered 1.5 × ATR(14)";
      } else {
        await block.getByRole("button", { name: /I don.t know/ }).click();
        action = "I don't know";
      }
    } else if (await block.getByRole("button", { name: "Keep it, untested" }).count()) {
      const exclude = /feels right/i.test(prompt);
      await block
        .getByRole("button", { name: exclude ? "Not part of what I test" : "Keep it, untested" })
        .click();
      action = exclude ? "excluded" : "kept, untested";
    } else if (await block.getByRole("checkbox").count()) {
      await block.getByRole("checkbox").first().click();
      await block.getByRole("button", { name: "Answer" }).click();
      action = "chose first session";
    } else {
      await block.getByRole("button", { name: /I don.t know/ }).click();
      action = "I don't know";
    }
    log.push({ prompt, action });
    await page.waitForTimeout(250);
  }
}

(async () => {
  const { b, page, consoleErrors } = await L.browser();
  await L.signIn(page, "trader-a@local.test");
  await page.goto(`${L.APP}/strategies/new`, { waitUntil: "networkidle" });
  await page.getByRole("button", { name: "Describe your strategy" }).click();
  await page.getByRole("textbox", { name: "Your strategy" }).fill(TEXT);
  await page.getByRole("button", { name: "Read my strategy" }).click();
  await page.getByText("Clarifying your strategy").waitFor({ timeout: 15000 });

  const main = () => page.locator("main").innerText();
  let body = await main();
  L.check("A1 provenance says keyword matching, not AI", /keyword matching — not AI/.test(body));
  L.check(
    "A2 unconfigured interpreter is disclosed (no fake model)",
    /no model|not connected|without a model|keyword/i.test(body),
  );
  L.check(
    "A3 targeted questions have a reason",
    (await page.locator('p:text-matches("^Why:")').count()) > 0,
  );
  await L.shot(page, "A-questions");

  const answered = [];
  await answerAll(page, answered);
  console.log(JSON.stringify(answered, null, 1));
  body = await main();
  L.check(
    "A4 every question answered; review offered without auto-confirming",
    /Nothing more to ask/.test(body),
  );
  L.check(
    "A5 'I don't know' states its consequence",
    answered.some((a) => a.action === "I don't know") && /default|not tested|engine/i.test(body),
  );
  L.check(
    "A6 answers recorded in the conversation",
    /\bYOU\b/i.test(body) && /BTC\/USD/.test(body),
  );
  L.check(
    "A6b a contradictory free-text answer was refused with the reason, then words accepted",
    answered.some((a) => /refused: .*H1 and H4/.test(a.action)) &&
      /the one hour chart — read as: 1 hour/.test(body),
  );

  await page.getByLabel("Strategy name").fill("A — RSI rebound (text)");
  await page.getByRole("button", { name: "Review the full strategy" }).click();
  await page.getByText("This is my strategy, exactly as shown above.").waitFor();
  await L.shot(page, "A-review");
  const confirmBtn = page.getByRole("button", { name: "Save and confirm this version" });
  L.check("A7 confirm disabled before dispositions + attestation", await confirmBtn.isDisabled());
  // Dispositions: pick the first option of each open item.
  const groups = page.locator("fieldset:has(legend.sr-only)");
  for (let i = 0; i < (await groups.count()); i++) {
    const g = groups.nth(i);
    if (!(await g.locator("input:checked").count()))
      await g.locator('input[type="radio"]').first().check();
  }
  L.check("A8 still disabled without attestation", await confirmBtn.isDisabled());
  await page.getByLabel("This is my strategy, exactly as shown above.").click();
  L.check("A9 enabled after dispositions + attestation", await confirmBtn.isEnabled());
  await confirmBtn.click();
  await page.waitForURL(/\/strategies\/[0-9a-f-]{36}$/, { timeout: 20000 });
  const strategyId = page.url().split("/").pop();
  await page.getByTestId("version-status").waitFor();
  const status = await page.getByTestId("version-status").innerText();
  L.check(
    "A10 strategy page says confirmed and backtestable",
    /confirmed on .* can be backtested/i.test(status),
    status,
  );
  await L.shot(page, "A-strategy-confirmed");

  const row = JSON.parse(
    L.sql(`select json_build_object(
      'confirmations', (select count(*) from strategy_version_confirmations c join strategy_versions v on v.id=c.strategy_version_id where v.strategy_id='${strategyId}'),
      'dispositions', (select c.dispositions from strategy_version_confirmations c join strategy_versions v on v.id=c.strategy_version_id where v.strategy_id='${strategyId}'),
      'md5ok', (select bool_and(c.definition_md5 = md5(v.definition::text)) from strategy_version_confirmations c join strategy_versions v on v.id=c.strategy_version_id where v.strategy_id='${strategyId}'),
      'provenance', (select v.authoring->>'provenance' from strategy_versions v where v.strategy_id='${strategyId}'),
      'interpreter', (select v.authoring->>'interpreter' from strategy_versions v where v.strategy_id='${strategyId}'),
      'original', (select v.authoring->>'originalText' from strategy_versions v where v.strategy_id='${strategyId}'),
      'instrument', (select definition->'instruments'->>0 from strategy_versions v where v.strategy_id='${strategyId}'),
      'stop', (select definition->'risk'->>'stopLoss' from strategy_versions v where v.strategy_id='${strategyId}'),
      'target', (select definition->'risk'->>'takeProfit' from strategy_versions v where v.strategy_id='${strategyId}'),
      'sessions', (select definition->'sessions' from strategy_versions v where v.strategy_id='${strategyId}'))`),
  );
  console.log(JSON.stringify(row, null, 1));
  L.check(
    "A11 one durable confirmation row, hash of the stored definition",
    row.confirmations === 1 && row.md5ok === true,
  );
  L.check(
    "A12 dispositions stored with the confirmation",
    Array.isArray(row.dispositions) && row.dispositions.length > 0,
  );
  L.check("A13 original text preserved verbatim", row.original === TEXT);
  L.check(
    "A14 provenance is the keyword parser, stored",
    row.provenance === "text-parser" && row.interpreter === "keyword-parser",
  );
  L.check(
    "A15 answered instrument and the stated stop landed in the definition",
    row.instrument === "BTC/USD" && row.stop === "20 pips",
    `${row.instrument} / ${row.stop}`,
  );
  const conds = JSON.parse(
    L.sql(
      `select definition->'entryConditions' from strategy_versions where strategy_id='${strategyId}'`,
    ),
  );
  L.check(
    "A15b no placeholder instrument rule; RSI stored as a cross",
    !conds.some((c) => c.category === "instrument") &&
      conds.some((c) => c.operator === "crosses_above"),
    JSON.stringify(conds.map((c) => c.subject + " " + c.operator + " " + c.value)),
  );
  L.check("A16 unknown target left empty, not invented", (row.target ?? "") === "");

  // Backtest of the confirmed version.
  await page.goto(`${L.APP}/backtests/new?strategyId=${strategyId}`, { waitUntil: "networkidle" });
  await page.getByTestId("strategy-eligibility").waitFor();
  L.check(
    "A17 backtest form says the version is confirmed",
    /confirmed and can be backtested/.test(
      await page.getByTestId("strategy-eligibility").innerText(),
    ),
  );
  const src = page.getByTestId("risk-source");
  L.check(
    "A18 risk falls to profile (strategy declared none)",
    (await src.getAttribute("data-source")) === "profile",
    await src.innerText(),
  );
  await page.getByRole("button", { name: "Run backtest" }).click();
  await page.waitForURL(/\/backtests\/[0-9a-f-]{36}$/, { timeout: 60000 }).catch(() => {});
  const ran = /\/backtests\/[0-9a-f-]{36}$/.test(page.url());
  L.check("A19 confirmed version runs; result stored", ran, page.url());
  if (ran) {
    const n = L.sql(`select count(*) from backtests where strategy_id='${strategyId}'`);
    L.check("A20 backtest row in the database", n === "1", n);
    const notes = L.sql(
      `select diagnostics::text from backtests where strategy_id='${strategyId}'`,
    );
    L.check(
      "A21 run carries the confirmed limitations",
      /acknowledged at confirmation|Excluded from this test/.test(notes),
    );
    await L.shot(page, "A-backtest-result");
  } else {
    await L.shot(page, "A-backtest-failed");
    console.log((await main()).slice(0, 1500));
  }
  console.log("console errors:", consoleErrors.filter((e) => !/404/.test(e)).slice(0, 8));
  await b.close();
  L.summary("journeyA");
})();
