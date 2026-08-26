/**
 * Recharts primitives are literal elements inside their chart, never wrapped.
 *
 * WHY THIS TEST EXISTS — a real defect, not a hypothetical
 * `c303efd` replaced twelve copies of `<CartesianGrid stroke={...} strokeOpacity={0.4} />`
 * with a single `<ChartGrid />` component that returned exactly that element. It was a
 * clean refactor by every signal available: `tsc --noEmit` clean, eslint clean, `vite
 * build` clean, 1012 tests passing, the palette guard silent. It also removed every
 * gridline from all eleven charts in the application, and did so without a single
 * warning anywhere.
 *
 * The reason is that recharts 2.x does not render the children you give a chart — it
 * *inspects* them. `generateCategoricalChart` walks the child list and matches each entry
 * against a fixed set of known components by `type.displayName` (`CartesianGrid.displayName
 * === 'CartesianGrid'`), then draws the grid itself from the axis scales it has already
 * computed. A child whose type it does not recognise is not an error, and there is no
 * fallback path that renders it anyway: it is silently dropped. `<ChartGrid />` has the
 * displayName `ChartGrid`, so the charts rendered their axes, their series and their
 * tooltips, and nothing behind them.
 *
 * Nothing in the toolchain can catch this. The element is valid JSX with valid props, the
 * component is imported and rendered, the bundle contains it. The failure exists only in
 * recharts' runtime interpretation of the element tree, which is why it took a Chrome
 * DevTools Protocol probe against the deployed page — `document.querySelectorAll('.recharts-
 * cartesian-grid line').length === 0` across eleven sized, populated charts — to find it.
 * This is the same seam `builder-reachable.test.ts` guards from the other side: there, both
 * halves compiled and nothing joined them; here, they were joined by something that
 * compiles and does not connect.
 *
 * WHY IT READS SOURCE TEXT INSTEAD OF RENDERING
 * The honest test would mount a chart and assert the grid is in the DOM. It cannot: recharts
 * sizes itself from `ResponsiveContainer`, which measures 0×0 under bun's DOM shim, and a
 * zero-sized chart legitimately renders no gridlines — so the test would pass on a broken
 * build and fail on a correct one. The claim that *can* be checked without a real layout
 * engine is structural: the primitive appears as a literal element where recharts will look
 * for it. Browser verification stays the job of `_verify/cdp.mjs`.
 *
 * THE COST, STATED
 * This is a text scan, so it reasons about shapes and not semantics. It cannot prove a
 * literal `<CartesianGrid>` is a *direct* child of its chart rather than nested one level
 * inside a `<g>` or a conditional, and it cannot see a wrapper built by `React.createElement`
 * or assigned through a variable. It catches the mistake that was actually made, and the
 * generalisation of it — a component returning a discovered primitive as its root — which is
 * the only shape that looks like a reasonable refactor.
 */

import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const SRC_DIR = fileURLToPath(new URL("../../src", import.meta.url));

/** Every source file under `src/`, read once. */
function collect(dir: string, out: { path: string; text: string }[] = []) {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) collect(full, out);
    else if (/\.tsx?$/.test(entry)) {
      out.push({
        path: full.slice(SRC_DIR.length + 1).replaceAll("\\", "/"),
        text: readFileSync(full, "utf8"),
      });
    }
  }
  return out;
}

const sources = collect(SRC_DIR);
const rechartsConsumers = sources.filter((file) => /from "recharts"/.test(file.text));

/**
 * The components recharts locates by `displayName` rather than rendering. Wrapping any one
 * of these makes it vanish. Taken from the `CartesianGrid`/axis/series families it matches
 * inside `generateCategoricalChart`; `ResponsiveContainer` is absent on purpose, since it
 * renders its own children and is safe to wrap.
 */
const DISCOVERED_BY_TYPE = [
  "CartesianGrid",
  "XAxis",
  "YAxis",
  "ZAxis",
  "Tooltip",
  "Legend",
  "Brush",
  "ReferenceLine",
  "ReferenceArea",
  "ReferenceDot",
  "Area",
  "Bar",
  "Line",
  "Scatter",
  "Pie",
  "Radar",
  "ErrorBar",
  "LabelList",
] as const;

describe("recharts element tree", () => {
  test("the shared chart chrome holds props, not elements", () => {
    const chrome = sources.find((file) => file.path === "components/charts/chrome.ts");
    expect(chrome, "components/charts/chrome.ts should exist").toBeDefined();
    // An import from recharts here is the first move towards re-wrapping a primitive: the
    // module is shared by files that cannot see each other, so the temptation to put the
    // element next to its props is exactly where the regression came from.
    expect(chrome!.text).not.toMatch(/from "recharts"/);
    expect(chrome!.text).toMatch(/export const gridProps/);
  });

  test("no component returns a recharts-discovered primitive as its root", () => {
    const offenders: string[] = [];
    for (const file of rechartsConsumers) {
      for (const primitive of DISCOVERED_BY_TYPE) {
        // `return <Primitive` or `return (\n  <Primitive` — a component whose whole body is
        // one primitive is a wrapper, and a wrapper is invisible to the parent chart.
        const wrapper = new RegExp(`return\\s*\\(?\\s*<${primitive}[\\s/>]`);
        if (wrapper.test(file.text)) offenders.push(`${file.path} wraps <${primitive}>`);
      }
    }
    expect(offenders).toEqual([]);
  });

  test("every gridline spreads the shared props and none re-dims the stroke", () => {
    const sites = rechartsConsumers.flatMap((file) =>
      [...file.text.matchAll(/<CartesianGrid\b[^>]*\/?>/g)].map((match) => ({
        path: file.path,
        tag: match[0],
      })),
    );

    // A floor, not an exact count: charts get added, but twelve disappearing at once is the
    // failure this file was written for.
    expect(sites.length).toBeGreaterThanOrEqual(12);

    expect(sites.filter((site) => !site.tag.includes("{...gridProps}")).map((s) => s.path)).toEqual(
      [],
    );
    // The original defect: 0.4 over `--outline-variant` composites to ~1.11:1 in dark, below
    // the threshold at which a gridline is worth any DOM at all.
    expect(sites.filter((site) => /strokeOpacity/.test(site.tag)).map((s) => s.path)).toEqual([]);
  });
});
