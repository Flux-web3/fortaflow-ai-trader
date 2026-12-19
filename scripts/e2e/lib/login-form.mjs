/**
 * Submit the app's own login form, only once React owns it.
 *
 * `waitUntil: "networkidle"` is not a hydration signal. Under `vite dev` (what CI
 * serves) the page streams hundreds of modules in waves, and the dependency
 * optimiser can reload the page while it warms up. Filling the server-rendered
 * inputs before hydration lets React re-render them empty, and the click then
 * submits nothing: the run stalls on /login until waitForURL times out. CI saw
 * exactly that in Firefox (an empty form in the failure screenshot).
 *
 * So: wait until React has attached itself to the form, fill it, check the values
 * are still there, then click. If the values are wiped anyway, fail at once with a
 * message that says so, rather than as a 30-second timeout somewhere later.
 *
 * The navigation that follows a successful sign-in is left to the caller, whose
 * expectations differ (dashboard, or merely "not /login").
 */
export async function submitLoginForm(page, app, email, password) {
  await page.goto(`${app}/login`, { waitUntil: "networkidle" });
  // React 19 tags each DOM node it has hydrated with a "__reactFiber$<id>" key.
  const hydrated = () =>
    ["#email", "#password"].every((sel) => {
      const el = document.querySelector(sel);
      return !!el && Object.keys(el).some((k) => k.startsWith("__reactFiber"));
    });
  await page.waitForFunction(hydrated, null, { timeout: 30_000 });

  await page.locator("#email").fill(email);
  await page.locator("#password").fill(password);
  const [e, p] = await Promise.all([
    page.locator("#email").inputValue(),
    page.locator("#password").inputValue(),
  ]);
  if (e !== email || p !== password) {
    throw new Error("the login form was reset after it was filled (page re-rendered or reloaded)");
  }
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
}
