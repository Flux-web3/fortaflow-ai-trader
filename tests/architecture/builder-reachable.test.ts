/**
 * The visual condition builder has a caller.
 *
 * WHY THIS TEST EXISTS — a real defect, not a hypothetical
 * `src/components/strategy/ConditionBuilder.tsx` arrived complete in `f40d260`: every
 * select fed from `builderVocabulary`, the catalog behind it proved compilable by
 * `tests/lib/strategy/builderVocabulary.test.ts`, `typecheck` clean, `eslint` clean. And
 * `git log -S "components/strategy/ConditionBuilder" -- src/routes/` returned nothing for
 * the entire history up to the commit that added this file. No route ever imported it. The
 * one thing the builder exists to do — change a rule without re-describing the whole
 * strategy — was unreachable, on a screen that showed the rules read-only beside a Save
 * button.
 *
 * Nothing in the toolchain could catch that. An unimported component is not a type error,
 * `vite build` drops it from the bundle without a word, and the component's own tests pass
 * because they test the component. The defect lives in the space between a component and
 * its caller — the same seam `wire-contract.test.ts` guards for the edge function, where
 * both halves compiled, both were tested, and nothing joined them.
 *
 * WHY IT READS SOURCE TEXT INSTEAD OF IMPORTING
 * Same reason as its neighbour, different obstacle: importing a route means importing
 * `createFileRoute`, React, every UI primitive it renders and the generated route tree,
 * none of which bun can evaluate without a DOM. The claim here is structural — who imports
 * whom — and structure is legible in the text.
 *
 * THE COST, STATED
 * This checks for a *direct* import from a file in `src/routes/`. A refactor that reaches
 * the builder through an intermediate component would fail this test while being perfectly
 * correct; the fix then is to widen it to follow one hop, not to delete it. It also cannot
 * tell rendered from merely imported — `typecheck` covers the props, and only a browser
 * covers the pixels.
 */

import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const ROUTES_DIR = fileURLToPath(new URL("../../src/routes", import.meta.url));

/** The route files, read once. TanStack's file routing is flat here — no subdirectories. */
const routeSources = readdirSync(ROUTES_DIR)
  .filter((name) => name.endsWith(".tsx"))
  .map((name) => ({ name, text: readFileSync(join(ROUTES_DIR, name), "utf8") }));

const importers = routeSources.filter((route) =>
  route.text.includes("components/strategy/ConditionBuilder"),
);

describe("the visual condition builder is wired to a route", () => {
  test("the route files were actually found", () => {
    // Guards the guard. A wrong `ROUTES_DIR` reads an empty directory, every `filter`
    // below returns nothing, and a test asserting "nothing is missing" over an empty list
    // passes while checking no code at all.
    expect(routeSources.length).toBeGreaterThan(20);
  });

  test("at least one route imports it", () => {
    expect(importers.map((route) => route.name)).not.toEqual([]);
  });

  test("a route that edits rules covers the exit rules too, not only the entry ones", () => {
    // A strategy is two lists, and the engine tests both: entry conditions decide when a
    // position opens, exit conditions when it closes. Wiring only the first is a silent
    // half-job — the screen looks editable, and the rules that close a trade are still
    // frozen in whatever wording the parser happened to produce. So some route has to
    // render the builder twice.
    const counts = importers.map((route) => ({
      name: route.name,
      rendered: route.text.split("<ConditionBuilder").length - 1,
    }));
    const bothLists = counts.filter((route) => route.rendered >= 2);
    expect(
      bothLists.length > 0 ? "" : `only rendered once per route: ${JSON.stringify(counts)}`,
    ).toBe("");
  });
});

/**
 * Editing an existing strategy is reachable, and it appends rather than overwrites.
 *
 * The tests above are satisfied by the *create* screen alone, which is where the builder
 * first got a caller. That leaves the case the product actually turns on: a strategy that
 * already exists, already has backtests, and needs one rule changed. Before the commit that
 * added this block, `git grep -l saveVersion HEAD -- src/routes/` returned nothing — the
 * versioning RPC had no caller anywhere in the UI, so "modify, re-run, compare" could not be
 * done at all, and the immutability guarantee it protects was untested by construction.
 *
 * The second assertion is the one that matters for correctness rather than reach. A strategy
 * may not be edited in place: a backtest is only interpretable next to the rules it ran on,
 * so changing those rules under a stored result silently falsifies it. `saveVersion` is the
 * only write that appends a version instead of replacing the definition, and this asserts
 * the edit screen goes through it. Note the service exposes no in-place `update` today, so
 * this guards a future regression rather than a present one — which is the point, since the
 * absence of a dangerous method is not something the type system will keep true for you.
 */
describe("the strategy detail route can edit rules without overwriting history", () => {
  const detail = routeSources.find((route) => route.name === "strategies.$strategyId.tsx");

  test("the detail route file was found", () => {
    // Guards the guard again: TanStack's `$param` filenames are the ones most likely to be
    // renamed by a routing change, and a `find` that misses returns undefined rather than
    // failing, which would make both tests below vacuous.
    expect(detail?.name).toBe("strategies.$strategyId.tsx");
  });

  test("it wires the visual builder for both rule lists", () => {
    const rendered = (detail?.text ?? "").split("<ConditionBuilder").length - 1;
    expect(rendered).toBeGreaterThanOrEqual(2);
  });

  test("it saves through saveVersion, so an existing backtest keeps the rules it ran on", () => {
    expect(detail?.text).toContain("saveVersion");
  });
});
