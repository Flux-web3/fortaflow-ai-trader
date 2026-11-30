/**
 * FFB-106 — the qualification document's tables are generated from the ledger; this fails if
 * they drift (regenerate with `bun scripts/mavi/render-qualification-doc.ts` + prettier).
 * Comparison ignores Prettier's table padding only.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { MAVI_QUALIFICATION_LEDGER } from "../../src/lib/mavi/qualificationLedger";
import {
  GENERATED_BEGIN,
  GENERATED_END,
  renderLedgerSection,
} from "../../src/lib/mavi/qualificationReport";

const normalise = (s: string) =>
  s
    .split("\n")
    .map((l) => l.trim().replace(/\s+/g, " ").replace(/-{3,}/g, "---"))
    .filter((l) => l.length > 0)
    .join("\n");

describe("FFB-106 documentation is generated from the ledger", () => {
  test("the generated section matches the ledger", () => {
    const doc = readFileSync(
      join(import.meta.dir, "../../docs/mavi/ffb-106-provider-qualification.md"),
      "utf8",
    );
    const a = doc.indexOf(GENERATED_BEGIN);
    const b = doc.indexOf(GENERATED_END) + GENERATED_END.length;
    expect(a).toBeGreaterThan(0);
    expect(normalise(doc.slice(a, b))).toBe(
      normalise(renderLedgerSection(MAVI_QUALIFICATION_LEDGER)),
    );
  });
});
