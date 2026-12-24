/**
 * Regenerates the ledger tables in docs/mavi/ffb-106-provider-qualification.md from
 * src/lib/mavi/qualificationLedger.ts. Run: bun scripts/mavi/render-qualification-doc.ts
 * (then prettier). tests/mavi/qualificationDoc.test.ts fails if the doc drifts.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { MAVI_QUALIFICATION_LEDGER } from "../../src/lib/mavi/qualificationLedger";
import {
  GENERATED_BEGIN,
  GENERATED_END,
  renderLedgerSection,
} from "../../src/lib/mavi/qualificationReport";

const doc = join(import.meta.dir, "../../docs/mavi/ffb-106-provider-qualification.md");
const text = readFileSync(doc, "utf8");
const a = text.indexOf(GENERATED_BEGIN);
const b = text.indexOf(GENERATED_END);
if (a < 0 || b < a) throw new Error("generated markers not found");
writeFileSync(
  doc,
  text.slice(0, a) +
    renderLedgerSection(MAVI_QUALIFICATION_LEDGER) +
    text.slice(b + GENERATED_END.length),
);
console.log(`updated ${doc}`);
