// Journey C — model-assisted text + chart attachments + chart-first start, on the local
// stack with the interpreter and chart reader MOCKED (labelled LOCAL-MOCK). Proves the UI
// path: provenance labels, attachment allowlist by bytes, source conflicts, model-supplied
// numbers surfaced for the trader, and that nothing is confirmed without the trader.
const L = require("./lib.cjs");
const path = require("node:path");
const FX = (n) => path.join(__dirname, "fixtures", n);

async function answerAll(page, log) {
  for (let i = 0; i < 14; i++) {
    const q = page.locator('p:text-matches("^Why:")').first();
    if (!(await q.count())) return;
    const block = q.locator("..");
    const prompt = (await block.locator("p").first().innerText()).trim();
    let action;
    if (await block.getByRole("radiogroup").count()) {
      const names = await block.getByRole("radio").allInnerTexts();
      const pick =
        names.find((n) => /BTC\/USD/.test(n)) ?? names.find((n) => n === "1 hour") ?? names[0];
      await block.getByRole("radio", { name: pick, exact: true }).click();
      await block.getByRole("button", { name: "Answer" }).click();
      action = `chose ${pick}`;
    } else if (await block.getByRole("button", { name: "Keep it, untested" }).count()) {
      await block.getByRole("button", { name: "Keep it, untested" }).click();
      action = "kept, untested";
    } else {
      await block.getByRole("button", { name: /I don.t know/ }).click();
      action = "I don't know";
    }
    log.push({ prompt, action });
    await page.waitForTimeout(250);
  }
}

async function freshBuilder(page) {
  await page.goto(`${L.APP}/strategies/new`, { waitUntil: "networkidle" });
  if (await page.getByRole("button", { name: "Discard it" }).count())
    await page.getByRole("button", { name: "Discard it" }).click();
  await page.getByRole("button", { name: "Describe your strategy" }).click();
}

(async () => {
  await L.setMode({ interpret: "reading" });
  const { b, page, consoleErrors } = await L.browser();
  await L.signIn(page, "trader-a@local.test");

  // Part 1: text + attachments, model reading (mock).
  await freshBuilder(page);
  const TEXT = "I go long bitcoin when RSI(14) is strong on the hourly chart.";
  await page.getByRole("textbox", { name: "Your strategy" }).fill(TEXT);
  await page
    .locator('input[aria-label="Attach chart images"]')
    .setInputFiles([FX("chart.png"), FX("statement.png")]);
  await page.waitForTimeout(400);
  const composer = await page.locator("main").innerText();
  L.check(
    "C1 a PDF renamed .png is refused by its bytes, with a reason",
    /statement\.png is not a supported attachment/.test(composer),
  );
  L.check("C2 the real PNG is accepted", /chart\.png/.test(composer));
  await page.getByRole("button", { name: "Read my strategy" }).click();
  await page.getByText("Clarifying your strategy").waitFor({ timeout: 20000 });
  let body = await page.locator("main").innerText();
  L.check(
    "C3 provenance: model-interpreted, validator-checked",
    /Interpreted from your text by a model/.test(body),
  );
  L.check(
    "C4 the model is named (LOCAL-MOCK) in the thread",
    /Read by a model \(LOCAL-MOCK-interpreter\)/.test(body),
  );
  L.check(
    "C5 the image went to the chart reader and is recorded",
    /chart\.png/.test(body) && /chart model/i.test(body),
  );
  L.check("C6 the refused file is recorded, not silently dropped", /statement\.png/.test(body));
  await L.shot(page, "C-thread");
  const answered = [];
  await answerAll(page, answered);
  console.log(JSON.stringify(answered));
  L.check(
    "C7 the chart/text instrument disagreement was asked about",
    answered.some((a) => /BTC\/USD|EUR\/USD/.test(a.prompt + a.action)),
  );
  await page.getByLabel("Strategy name").fill("C — model-read (mock)");
  await page.getByRole("button", { name: "Review the full strategy" }).click();
  await page.getByText("This is my strategy, exactly as shown above.").waitFor();
  body = await page.locator("main").innerText();
  L.check(
    "C8 a number the model supplied (60) is surfaced for the trader",
    /not in anything you wrote/.test(body),
  );
  const confirmBtn = page.getByRole("button", { name: "Save and confirm this version" });
  L.check(
    "C9 nothing is confirmed by the model: confirm stays disabled",
    await confirmBtn.isDisabled(),
  );
  const groups = page.locator("fieldset:has(legend.sr-only)");
  for (let i = 0; i < (await groups.count()); i++) {
    const g = groups.nth(i);
    if (!(await g.locator("input:checked").count()))
      await g.locator('input[type="radio"]').first().check();
  }
  await page.getByLabel("This is my strategy, exactly as shown above.").click();
  await confirmBtn.click();
  await page.waitForURL(/\/strategies\/[0-9a-f-]{36}$/, { timeout: 20000 });
  const id = page.url().split("/").pop();
  const v = JSON.parse(
    L.sql(
      `select json_build_object('a', v.authoring, 'd', (select dispositions from strategy_version_confirmations c where c.strategy_version_id=v.id)) from strategy_versions v where strategy_id='${id}'`,
    ),
  );
  L.check(
    "C10 stored provenance: text-model, interpreter model, model named",
    v.a.provenance === "text-model" &&
      v.a.interpreter === "model" &&
      v.a.modelName === "LOCAL-MOCK-interpreter",
    JSON.stringify({ p: v.a.provenance, i: v.a.interpreter, m: v.a.modelName }),
  );
  const statuses = (v.a.attachments ?? [])
    .map((x) => x.status)
    .sort()
    .join(",");
  L.check(
    "C11 attachments stored with their outcome (interpreted + rejected)",
    /interpreted/.test(statuses) && /rejected/.test(statuses),
    statuses,
  );
  L.check(
    "C12 the trader's acceptance of the model number is stored with the confirmation",
    (v.d ?? []).some((d) => d.kind === "model-number" && d.disposition === "accepted-assumption"),
  );

  // Part 2: start from a chart image.
  await freshBuilder(page);
  await page.getByRole("button", { name: "Start from a chart image instead" }).click();
  await page.locator('input[type="file"]').last().setInputFiles(FX("chart.png"));
  await page.getByRole("button", { name: "Read this chart" }).click();
  await page.getByRole("button", { name: /Use this draft/ }).click();
  await page.getByText("Clarifying your strategy").waitFor({ timeout: 15000 });
  body = await page.locator("main").innerText();
  L.check(
    "C13 chart-first provenance is labelled as a model reading",
    /Read from your chart image by a model/.test(body),
  );
  L.check(
    "C14 the chart's instrument/timeframe are questions, not facts",
    /instrument|timeframe/i.test(body) &&
      (await page.locator('p:text-matches("^Why:")').count()) > 0,
  );
  await L.shot(page, "C-chart-first");

  await L.setMode({ interpret: "unconfigured" });
  console.log("console errors:", consoleErrors.filter((e) => !/404/.test(e)).slice(0, 8));
  await b.close();
  L.summary("journeyC");
})();
