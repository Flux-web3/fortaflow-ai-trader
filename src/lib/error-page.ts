/**
 * The last-resort error page: a whole document as a string, served when the app
 * itself could not be handed to the browser.
 *
 * Two things follow from having no stylesheet and no React here. First, colour is
 * written as literals — this is the one file in the codebase exempt from the
 * token rule, because there is nothing to read a token from. The values below are
 * the *dark* scheme's own tokens converted to hex, so this page is the same colour
 * as the app it failed to load rather than the white flash it used to be. Second,
 * the mark is an inline copy of the geometry in `components/brand/FortaFlowLogo`
 * instead of an import; the two must be kept in step by hand. No wordmark beside
 * it, because `font-display` is not loaded on this page and setting the name in
 * system-ui would look like a different brand.
 *
 * `color-scheme: dark` is declared unconditionally and there is deliberately no
 * `prefers-color-scheme` block: the app is dark on `:root` with light as an
 * explicit `.light` opt-in, so a light-OS user who has never opted in gets a dark
 * app. Following the OS here would make this page disagree with the very app it is
 * standing in for.
 */
export function renderErrorPage(): string {
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <title>This page didn't load</title>
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <style>
      :root { color-scheme: dark; }
      body { font: 15px/1.5 system-ui, -apple-system, sans-serif; background: #151218; color: #e5e3e8; display: grid; place-items: center; min-height: 100vh; margin: 0; padding: 1.5rem; }
      .card { max-width: 28rem; width: 100%; text-align: center; padding: 2rem; }
      .mark { display: block; width: 2.75rem; height: 2.75rem; margin: 0 auto 1.25rem; }
      h1 { font-size: 1.25rem; margin: 0 0 0.5rem; }
      p { color: #c3beca; margin: 0 0 1.5rem; }
      .actions { display: flex; gap: 0.5rem; justify-content: center; flex-wrap: wrap; }
      a, button { padding: 0.5rem 1rem; border-radius: 0.375rem; font: inherit; cursor: pointer; text-decoration: none; border: 1px solid transparent; }
      .primary { background: #dbb1f3; color: #39154b; }
      .secondary { background: #221f25; color: #e5e3e8; border-color: #45404c; }
    </style>
  </head>
  <body>
    <div class="card">
      <svg class="mark" viewBox="0 0 497 504" role="img" aria-label="FortaFlow">
        <defs>
          <linearGradient id="ffep-sail" gradientUnits="userSpaceOnUse" x1="28" y1="28" x2="269.5" y2="269.5">
            <stop offset="0" stop-color="#5D0090" />
            <stop offset="1" stop-color="#A400CB" />
          </linearGradient>
          <linearGradient id="ffep-bolt" gradientUnits="userSpaceOnUse" x1="186.5" y1="186.5" x2="295" y2="295">
            <stop offset="0" stop-color="#8100AE" />
            <stop offset="1" stop-color="#CB00EA" />
          </linearGradient>
        </defs>
        <path d="M55 0L494 3L496 14L472 18C364.2 38 260.5 74.5 183 163C110.1 245.3 86 347.9 73 455L52 503L1 59C2.3 29.7 25.5 2.9 55 0Z" fill="url(#ffep-sail)" />
        <path d="M496 14L315 287L293 193L203 391L185 299L64 500L52 503L73 455L193 259L209 343L298 148L321 251L474 19Z" fill="url(#ffep-bolt)" />
      </svg>
      <h1>This page didn't load</h1>
      <p>Something went wrong on our end. You can try refreshing or head back home.</p>
      <div class="actions">
        <button class="primary" onclick="location.reload()">Try again</button>
        <a class="secondary" href="/">Go home</a>
      </div>
    </div>
  </body>
</html>`;
}
