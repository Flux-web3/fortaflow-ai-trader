// Journey G — responsive (390px phone) and keyboard-only operation of the new surfaces.
const L = require("./lib.cjs");
const overflow = (page) =>
  page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);

(async () => {
  const { b, page, consoleErrors } = await L.browser({ width: 390, height: 844 });
  await L.signIn(page, "trader-a@local.test");
  await page.goto(`${L.APP}/strategies/new`, { waitUntil: "networkidle" });
  if (await page.getByRole("button", { name: "Discard it" }).count())
    await page.getByRole("button", { name: "Discard it" }).click();
  L.check(
    "G1 phone: mode chooser has no horizontal overflow",
    (await overflow(page)) <= 0,
    `${await overflow(page)}px`,
  );
  await L.shot(page, "G-phone-chooser");

  // Keyboard: reach "Build with blocks" by Tab and activate with Enter.
  let reached = false;
  for (let i = 0; i < 40 && !reached; i++) {
    await page.keyboard.press("Tab");
    reached = await page.evaluate(
      () => document.activeElement?.textContent?.trim() === "Build with blocks",
    );
  }
  L.check("G2 keyboard: 'Build with blocks' is reachable by Tab", reached);
  await page.keyboard.press("Enter");
  await page.locator('nav[aria-label="Strategy builder steps"]').waitFor();
  L.check(
    "G3 keyboard: Enter starts the guided builder; current step is announced (aria-current)",
    (await page.locator('[aria-current="step"]').count()) === 1,
  );
  L.check(
    "G4 phone: guided builder has no horizontal overflow",
    (await overflow(page)) <= 0,
    `${await overflow(page)}px`,
  );
  await page.getByLabel("Strategy name").focus();
  await page.keyboard.type("G keyboard");
  L.check(
    "G5 keyboard: typing into the focused name field works",
    (await page.getByLabel("Strategy name").inputValue()) === "G keyboard",
  );
  await L.shot(page, "G-phone-guided");

  await page
    .locator('nav[aria-label="Strategy builder steps"]')
    .getByRole("button", { name: /Review/ })
    .click();
  L.check(
    "G6 phone: review has no horizontal overflow",
    (await overflow(page)) <= 0,
    `${await overflow(page)}px`,
  );
  const blocking = await page.locator("main").innerText();
  L.check(
    "G7 an incomplete strategy cannot be confirmed: blocking items are listed",
    /must be fixed/i.test(blocking) &&
      (await page.getByRole("button", { name: "Save and confirm this version" }).isDisabled()),
  );
  await L.shot(page, "G-phone-review-blocked");

  for (const route of ["/settings", "/backtests/new"]) {
    await page.goto(`${L.APP}${route}`, { waitUntil: "networkidle" });
    L.check(
      `G8 phone: ${route} has no horizontal overflow`,
      (await overflow(page)) <= 0,
      `${await overflow(page)}px`,
    );
  }
  await L.shot(page, "G-phone-backtest");
  console.log("console errors:", consoleErrors.filter((e) => !/404/.test(e)).slice(0, 8));
  await b.close();
  L.summary("journeyG");
})();
