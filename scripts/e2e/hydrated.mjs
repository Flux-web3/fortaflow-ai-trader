/**
 * Wait until React has attached the form that contains `selector`.
 *
 * The server renders the sign-in form, so a browser can fill and click it before the app
 * has hydrated. The browser then submits it natively: the page reloads, the fields are
 * emptied and no sign-in request is ever made. "networkidle" does not rule that out. CI run
 * 51215304002 failed this way in WebKit. React puts a `__reactProps$…` key on each element
 * it hydrates, so the form's own key is the signal that its submit handler is in place.
 */
export async function formHydrated(page, selector, timeout = 30_000) {
  await page.waitForFunction(
    (sel) => {
      const form = document.querySelector(sel)?.form;
      return Boolean(form) && Object.keys(form).some((key) => key.startsWith("__reactProps$"));
    },
    selector,
    { timeout },
  );
}
