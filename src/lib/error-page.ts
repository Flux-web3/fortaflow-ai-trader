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
    <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover" />
    <style>
      /*
       * Hardcoded hex, because this page has to paint with no stylesheet available —
       * that is the whole reason it exists. Every colour below is a hand-resolved copy
       * of a FortaFlow Blue token from styles.css:
       *   #e5e8ed on #070a0f   --foreground on --background
       *   #b0b8c4 on #070a0f   --on-surface-variant
       *   #fcfdff on #2261dd   --on-primary-container on --primary-container (button)
       *   #e5e8ed on #13171e   --foreground on --surface-container
       *   #7a8493 on #070a0f   --outline — a button edge, a non-text boundary (SC 1.4.11)
       * The mark uses the two flat brand fills from FortaFlowLogo.tsx.
       * If the ramp moves again, re-run scripts/check-palette.mjs and update these.
       *
       * The padding is declared twice on purpose. The viewport-fit=cover above opts this
       * page into the whole screen, notch included, which makes respecting the insets
       * our job rather than the browser's — and in landscape on a notched phone the
       * left inset is wide enough to clip a centred card. A browser without env()
       * drops the second declaration as invalid and keeps the flat 1.5rem, which is why
       * the plain one stays.
       *
       * No backticks anywhere in this comment, and none anywhere else between the two
       * that delimit the returned string: this whole document lives inside a template
       * literal, so a stray backtick ends it mid-CSS and the file stops parsing as
       * TypeScript. Quote code with plain words here, not with markdown.
       */
      :root { color-scheme: dark; }
      body { font: 15px/1.5 system-ui, -apple-system, sans-serif; background: #070a0f; color: #e5e8ed; display: grid; place-items: center; min-height: 100vh; margin: 0; padding: 1.5rem; }
      body { padding: max(1.5rem, env(safe-area-inset-top)) max(1.5rem, env(safe-area-inset-right)) max(1.5rem, env(safe-area-inset-bottom)) max(1.5rem, env(safe-area-inset-left)); }
      .card { max-width: 28rem; width: 100%; text-align: center; padding: 2rem; }
      .mark { display: block; width: 2.75rem; height: 2.75rem; margin: 0 auto 1.25rem; }
      h1 { font-size: 1.25rem; margin: 0 0 0.5rem; }
      p { color: #b0b8c4; margin: 0 0 1.5rem; }
      .actions { display: flex; gap: 0.5rem; justify-content: center; flex-wrap: wrap; }
      a, button { padding: 0.5rem 1rem; border-radius: 0.375rem; font: inherit; cursor: pointer; text-decoration: none; border: 1px solid transparent; }
      .primary { background: #2261dd; color: #fcfdff; }
      .secondary { background: #13171e; color: #e5e8ed; border-color: #7a8493; }
    </style>
  </head>
  <body>
    <div class="card">
      <svg class="mark" viewBox="0 0 497 504" role="img" aria-label="FortaFlow">
        <path d="M55 0L494 3L496 14L472 18C364.2 38 260.5 74.5 183 163C110.1 245.3 86 347.9 73 455L52 503L1 59C2.3 29.7 25.5 2.9 55 0Z" fill="#2261DD" />
        <path d="M496 14L315 287L293 193L203 391L185 299L64 500L52 503L73 455L193 259L209 343L298 148L321 251L474 19Z" fill="#5BA8FC" />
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
