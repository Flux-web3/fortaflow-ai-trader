# FortaFlow brand

FortaFlow moved from violet to blue in December 2026. The mark kept its shape, a sail and a
bolt, so it is still recognisable. The colour system was rebuilt from the tokens up rather than
by swapping hex codes. See `docs/design-system.md` for the tokens.

## Identity in one paragraph

FortaFlow is research software for traders who want evidence before conviction. The visual
language is that of a calm instrument, not a trading floor. It uses deep blue-tinted neutrals,
one azure accent for meaning, hairline rules instead of stacked cards, and tabular numerals
for anything that is measured. Colour signals state (gain, loss, focus, selection) and is
never used as decoration.

## The mark

The geometry is defined once, in `src/components/brand/FortaFlowLogo.tsx`.

| Part | Colour | Hex       | Role                                   |
| ---- | ------ | --------- | -------------------------------------- |
| Sail | Blue   | `#2261DD` | The body of the mark                   |
| Bolt | Azure  | `#5BA8FC` | The strike; reads on dark and on light |

The mark is flat two-tone. The earlier version used gradient fills, which went muddy at 16px
and printed badly. Pass `tone="mono"` to get `currentColor` for single-colour contexts.

`FortaFlowBadge` is the app-icon tile: a navy-to-blue gradient (`#0e2f86` → `#2a6cf0`, read from
`--brand-gradient-from` and `--brand-gradient-to`) with the mark knocked out in white.

### Clear space and minimum size

- Clear space is at least the bolt's width on every side.
- The mark should be no smaller than 16px. The lockup (mark plus wordmark) should be no
  smaller than 24px tall.
- Don't recolour the sail and bolt independently. Don't add strokes, shadows or gradients to
  the mark. Don't put the colour mark on a mid-blue ground; use the badge or `tone="mono"`.

## Asset inventory

Every raster below is generated. Edit the SVG or the component, then run
`node scripts/brand/render-assets.mjs` (it uses Playwright's Chromium) to re-render them.

| File                           | Size             | Use                                                |
| ------------------------------ | ---------------- | -------------------------------------------------- |
| `public/logo.svg`              | vector           | Flat two-tone mark                                 |
| `public/icon.svg`              | vector           | Badge tile (navy → blue, white mark); SVG favicon  |
| `public/favicon.ico`           | 16, 32, 48       | Legacy favicon (PNG-in-ICO)                        |
| `public/icon-192.png`          | 192              | PWA icon                                           |
| `public/icon-512.png`          | 512              | PWA icon                                           |
| `public/icon-maskable-512.png` | 512              | Android maskable; glyph inside the 80% safe zone   |
| `public/apple-touch-icon.png`  | 180              | iOS home screen (full bleed; iOS rounds it)        |
| `public/og-image.png`          | 1200×630         | Social card: lockup, headline, "not a broker" line |
| `public/site.webmanifest`      | —                | Name, description, `#070a0f` theme/background      |
| `src/lib/error-page.ts`        | inline SVG + CSS | Static 500 page (no app CSS available there)       |

`brand/source/` holds the original violet exploration files and the brand guidelines PDF.
They are historical references and are not shipped. The PDF still describes the violet
palette, so this document supersedes it for colour.

## Voice

- Say what the software does, in the trader's terms. Don't describe the company's ambitions.
- Name limits plainly: "Saved only — live monitoring is in development."
- No invented numbers, customers, partnerships or regulatory claims. Example data on the
  landing page always carries the "Illustrative data" chip.
- FortaFlow is research software. It is not a broker and gives no financial advice. Every
  public surface that discusses results should say so.
