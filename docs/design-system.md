# FortaFlow design system

Every colour, surface, type role and motion in the product comes from tokens in
`src/styles.css`. Components use the token utilities (`bg-surface-container`, `text-primary`,
`type-metric`, …), never raw hex values or Tailwind palette colours. The two exceptions are
the trade chart, which needs hex fallbacks for canvas drawing (`TradeChart.tsx` reads the
tokens first), and the static error page, which can't load the app's CSS.

Brand and assets are covered in `docs/brand.md`.

## Principles

1. **Colour means something.** Azure marks focus, selection, links and the primary series.
   Green means gain and red means loss. Nothing else is coloured.
2. **Rules before cards.** Hairline rules and spacing group content. A bordered panel is for
   a self-contained object, such as a chart, a table or a form, not for every paragraph.
3. **Numbers are instruments.** Every measured value uses tabular numerals (`type-metric`,
   `type-value`, `data-mono`) so columns line up and values don't jitter as they update.
4. **State is never colour alone.** Selected chips use weight and surface as well as
   `aria-pressed`. Active nav uses a rule, weight and `aria-current`.
5. **Motion explains, then gets out of the way.** It's used only for entrances, state
   changes and press feedback, and `prefers-reduced-motion` collapses all of it to its end
   state.

## Colour: the two-blue model

A single blue can't be both readable as text on a dark canvas and a solid button fill
behind white text. So the system has two:

| Token                    | Dark                        | Light                | Use                                     |
| ------------------------ | --------------------------- | -------------------- | --------------------------------------- |
| `--primary`              | `oklch(.72 .145 252)` azure | `oklch(.49 .19 261)` | Text, icons, links, focus ring, chart-1 |
| `--on-primary`           | `oklch(.2 .06 260)`         | white-ish            | Content on a `primary` fill             |
| `--primary-container`    | `oklch(.53 .2 262)`         | `oklch(.49 .19 261)` | Solid buttons, default badge, AI avatar |
| `--on-primary-container` | `oklch(.99 .004 258)`       | white-ish            | Text on a `primary-container` fill      |

Neutrals sit at hue 258 (a cool blue tint) and climb in lightness through `background` →
`surface-container-lowest` → `surface-container` → `-high` → `-highest` → `surface-raised`.
The sidebar (`--sidebar`) is the darkest surface, so the canvas stays the brightest thing on
screen.

Semantic colours (`--success`, `--destructive`, `--warning`) and the five chart series
(`--chart-1`…`--chart-5`) are defined for both schemes. `--chart-5` moved to violet so the
old brand hue lives on only as a data series, where it is distinguishable from azure.

### Verified contrast

`node scripts/check-palette.mjs` parses both scheme blocks out of `styles.css` and fails if:

- any colour is out of the sRGB gamut,
- adjacent surfaces are closer than the minimum lightness step,
- text tokens (including `primary` used as text) fall below 4.5:1 on their surfaces,
- fill pairs (`on-primary`, `on-primary-container`, `destructive-foreground`) fall below 4.5:1,
- boundaries (`input`, `ring`, `chart-1`) fall below 3:1 (WCAG 1.4.11).

It passes for both schemes.

## Typography

| Utility              | Family                  | Use                             |
| -------------------- | ----------------------- | ------------------------------- |
| `type-page-title`    | Hanken Grotesk          | One per page                    |
| `type-section-title` | Hanken Grotesk          | Section and panel headings      |
| `type-metric(-hero)` | Hanken Grotesk, tabular | KPI values                      |
| `type-value`         | Inter, tabular          | Table cells and inline figures  |
| `type-meta`          | Inter                   | Secondary text, captions        |
| `label-caps`         | Inter, tracked          | Column headers and field labels |
| `data-mono`          | JetBrains Mono          | IDs, versions, hashes, code     |

## Shape, depth and focus

- Radius: `--radius` 0.5rem, with `sm`…`3xl` derived from it. Panels use `lg`, controls `md`,
  and chips are full-round.
- Depth: `--shadow-elevation-1..3`. Only floating layers (dialogs, popovers, tooltips, chart
  tooltips) use elevation. Panels in the flow use a border, not a shadow.
- Focus: every interactive element shows `focus-visible:ring-2 ring-ring`, offset from the
  background on solid buttons. It is never removed without a replacement.

## Components

| Primitive                                                       | Notes                                                                                                                                                                                   |
| --------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Button` (`ui/button.tsx`, variants in `ui/button-variants.ts`) | `default` is `primary-container` with a 1px inner highlight and a 1px press (`active:translate-y-px`). `outline`, `secondary`, `ghost`, `link` and `destructive` are unchanged in role. |
| `Badge`                                                         | `default` matches the button. Status badges use the semantic tokens.                                                                                                                    |
| `Tooltip`, chart tooltip (`charts/chrome.ts`)                   | A neutral dialog surface with an outline and elevation-2. It is not a brand-coloured bubble.                                                                                            |
| `Toggle`, `ToggleGroup` (variants in `ui/toggle-variants.ts`)   | Roving tab index via Radix.                                                                                                                                                             |
| `Sonner` toasts                                                 | The action button uses `primary-container`.                                                                                                                                             |
| `AppShell`                                                      | A translucent header (`bg-surface/85` plus backdrop blur, solid where blur isn't supported). Below `sm` the theme toggle hides (it's still available in Settings).                      |
| `AppSidebar` / `MobileTabBar`                                   | One nav table (`layout/nav.ts`). The phone bar holds five; Alerts is reached from the header bell.                                                                                      |

The variants live in their own modules so the component files export only components. That
keeps React Fast Refresh working and keeps the lint gate at zero warnings.

### Report layout (`ui/report.tsx`)

Analytical screens are built from a small vocabulary rather than a grid of same-weight
cards. A border is used where the edge means something, around a chart or table. It isn't
wrapped around every group.

| Primitive                                               | Use                                                                                                                                                  |
| ------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| `PageHeader`                                            | Back link, eyebrow (object type and version, status pill), title, a dot-separated `MetaItem` row, actions. Children go below it (description, tags). |
| `SubNav`                                                | Route-level tabs for sibling views of one object (a run's Result / Monte Carlo / Stress test). These are links with `aria-current="page"`.           |
| `LineTabsList` / `LineTabsTrigger` (`ui/line-tabs.tsx`) | The same underline treatment for in-page Radix tabs (strategy detail, analytics).                                                                    |
| `StatStrip`                                             | The headline figures: one ruled `dl` with tone (`positive`, `negative`, `warning`) and a hint line. An odd last cell spans the row on phones.        |
| `ReportSection`                                         | A titled region separated by a hairline and whitespace, with an optional action.                                                                     |
| `SplitSection`                                          | Settings-style groups: the title and why on the left, the controls on the right. It stacks below `lg`.                                               |
| `Frame`                                                 | A bordered plot or table on the lowest surface, with a label-caps caption, meta and an action.                                                       |
| `FactList`                                              | Label and value pairs (assumptions, provenance, risk rules).                                                                                         |
| `Callout`                                               | A notice that changes how to read the page. It has a severity rule and icon (`info`, `warning`, `danger`) and an optional action.                    |
| `EmptyState`                                            | A dashed, centred empty or not-found state with an icon, one sentence and an action.                                                                 |

### Forms and flows (`ui/form-section.tsx`, `ui/segmented.tsx`)

| Primitive      | Use                                                                                                                                                       |
| -------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `FormSection`  | One numbered group of a long form: an optional `01` step number, an h2 that labels the region, a description, an aside (count, action) and a card body.   |
| `Field`        | Label, control and hint, tied together by `htmlFor` (or `labelId` for radio groups and custom selects).                                                   |
| `StepProgress` | A multi-step flow's progress (journal import, connect an account): a bar per step, `aria-current="step"` on the current one, and its state said in words. |
| `Segmented`    | A small exclusive choice (direction, session, timeframe, Live/Demo) as a `radiogroup`: one tab stop, arrow keys move and select.                          |

Long forms put a sticky summary or preview in a right rail at `xl` (trade summary,
conditions preview, connection facts, privacy and storage) and drop it below the form on
narrow screens.

`Panel` uses the same lowest surface as `Frame`, so form panels and chart frames read as one
family. A computed narrative (a run summary, "What the sample shows", "What your record
shows") is a `figure` with a primary left rule. It isn't a tinted card, and it is never
labelled as AI unless a model wrote it.

None of these fetch or compute. They take values that are already formatted, so a redesign
never moves a calculation.

### States

- **Loading**: `Skeleton` is a `surface-container-highest` block with a pulse, which the
  reduced-motion rule stops.
- **Empty**: one sentence saying what will appear here and one primary action. There's no
  illustration.
- **Error**: the message, what to try, and a retry or a way back. The root not-found and
  error routes use the same pattern.

## Motion

| Name           | Where                      | Spec                                                |
| -------------- | -------------------------- | --------------------------------------------------- |
| Press          | Buttons                    | 150ms colour, shadow and 1px translate              |
| `animate-rise` | Landing section reveals    | `ff-rise`, 8px rise plus fade, 600ms ease-out, once |
| Tab change     | Landing workflow, app tabs | Content swap only, no slide                         |

`prefers-reduced-motion: reduce` sets every animation and transition to 0.01ms globally
(`styles.css`), so final states still apply.

## Landing page

Components live in `src/components/landing/`; shared layout pieces are in `_shared.tsx`
(`Container`, `Section`, `Eyebrow`, `SectionHeading`, `ProductFrame`, `IllustrativeChip`).
Utilities used only on the landing page: `bg-hairline-grid` (a 48px grid with a radial mask)
and `bg-hero-glow`.

The sections, in order: Hero (with a recreated backtest result screen), Problem, Workflow
(five tabs: Define, Test, Stress, Compare, Review), Capabilities, Methodology, Roadmap, the
final call to action, and the footer (with the full risk statement).

All example numbers come from one fictional run in `demo-data.ts`, and its figures are
internally consistent: 96 trades, a 48.9% win rate and 0.21R expectancy match the R
distribution. Every frame that shows them carries the "Illustrative data" chip.

### Landing content audit

**Removed** (unverifiable or wrong):

- The "Building toward" / "Where FortaFlow is going" section listed AI Strategy Builder and
  Stress Testing as future work. Both ship today: Strategy Builder V1 and the stress
  scenarios page. It also promised "Continuous Learning", which nothing in the code supports.
- Generic benefit copy with no product behaviour behind it, and repeated icon-card grids that
  told the same story three times (CoreLoop, Showcase, WhyFortaFlow).

**Consolidated:**

- CoreLoop, Showcase and WhyFortaFlow became **Workflow**.
- Features and Markets became **Capabilities**. This also adds shipped capabilities the old
  page omitted: Pine import, chart-image drafts, Compare runs, Strategy DNA, journal CSV
  import, adherence analytics and personal data files.
- Trust ("Honesty about backtests") became **Methodology**: three engine principles plus
  "What a backtest can't tell you".
- FutureVision became **Roadmap**, which lists only things that don't exist yet: Market
  Intelligence (in development), live alert monitoring (in development) and paper mode
  (planned). It gives no dates.

**Rewritten to match the code:**

- Stress scenarios use their real names: Spread shock ×2, Slippage shock ×2, Entries one bar
  late, Every 10th signal missed, and First or Second half of the data only. They produce no
  score.
- Monte Carlo is described as 10,000 resampled paths, which is the engine's value.
- Account connections are read-only: "Never places, modifies or closes orders." Availability
  depends on the deployment.
- Alerts: "Saved only — live monitoring is in development." There is no evaluator.
- Markets: the built-in history covers BTC/USD, ETH/USD, EUR/USD, GBP/USD and USD/JPY, plus
  your own OHLCV files, which stay in your browser.
- The not-a-broker and no-advice statement appears in the hero microline, the methodology
  section and the footer.

### SEO

The root route sets the title, description, `og:image` (`/og-image.png`) and alt text. The
canonical link and `og:url` are emitted only when `VITE_SITE_URL` is set (see
`.env.example`), because a wrong canonical is worse than none.

## Checks

| Command                                           | What it guards                                                                                                                                                                                        |
| ------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `node scripts/check-palette.mjs`                  | Gamut, surface separation and WCAG contrast for both schemes                                                                                                                                          |
| `node scripts/e2e/layout-regression.mjs <outDir>` | No horizontal overflow and no uncaught errors on 5 public and 9 app routes at 375, 768 and 1440px in dark and light. Writes screenshots for review. Needs the stub dev server; see the script header. |
| `node scripts/brand/render-assets.mjs`            | Re-renders every raster brand asset from the SVG mark                                                                                                                                                 |
