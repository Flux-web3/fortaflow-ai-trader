/**
 * FFB-106 — renders the qualification ledger as Markdown tables, so the documentation is
 * generated from the machine-checked data instead of drifting from it. Pure; no I/O.
 */
import { OPERATIONS } from "../vie/entitlements";
import {
  FEATURES,
  MVP_INSTRUMENTS,
  featureSupport,
  type QualificationLedger,
  type RightState,
} from "./qualification";

const SHORT: Record<RightState, string> = {
  approved: "✅ approved",
  denied: "⛔ denied",
  conditional: "◐ cond.",
  pending_review: "… pending",
  unknown: "? unknown",
  expired: "⌛ expired",
  revoked: "✖ revoked",
};

const cell = (s: string) => s.replace(/\|/g, "\\|").replace(/\n/g, " ");

export function renderCoverageMatrix(l: QualificationLedger): string {
  const rows = [
    "| Instrument | Record | Provider / product | Venue / scope | Symbol | Price / quantity semantics | Timing | History | Status |",
    "| --- | --- | --- | --- | --- | --- | --- | --- | --- |",
  ];
  for (const i of MVP_INSTRUMENTS) {
    for (const r of l.records.filter((x) => x.instrument === i)) {
      const d = r.dataset;
      const delay = d.publicationDelaySec.value;
      rows.push(
        `| ${i} | \`${r.id}\` | ${cell(`${r.provider} — ${r.product}`)} | ${cell(
          `${r.venue} (${r.coverageScope}${r.venueSet ? `: ${r.venueSet.join(", ")}` : ""})`,
        )} | ${cell(r.exactSymbol.value ?? "unknown")} | ${cell(
          `${d.priceConvention.value ?? "unknown"}; ${d.quantityUnit.value ?? "unknown"}`,
        )} | ${cell(`${d.temporalClass}${delay === null ? "" : `, delay ${delay}s`}`)} | ${cell(
          d.history.value ?? "unknown",
        )} | ${r.status} |`,
      );
    }
  }
  return rows.join("\n");
}

export function renderRightsMatrix(l: QualificationLedger): string {
  const rows = [
    `| Record | ${OPERATIONS.join(" | ")} | territory |`,
    `| --- | ${OPERATIONS.map(() => "---").join(" | ")} | --- |`,
  ];
  for (const r of l.records) {
    rows.push(
      `| \`${r.id}\` | ${OPERATIONS.map((op) => SHORT[r.rights[op].state]).join(" | ")} | ${cell(
        r.terms.territory.value ?? "unknown",
      )} |`,
    );
  }
  return rows.join("\n");
}

export function renderFeatureMatrix(l: QualificationLedger): string {
  const rows = [
    `| Record | ${FEATURES.join(" | ")} |`,
    `| --- | ${FEATURES.map(() => "---").join(" | ")} |`,
  ];
  for (const r of l.records) {
    rows.push(
      `| \`${r.id}\` | ${FEATURES.map((f) => {
        const s = featureSupport(r, f);
        return s.supported ? "yes" : s.potential ? "potential" : "—";
      }).join(" | ")} |`,
    );
  }
  return rows.join("\n");
}

export function renderCostTable(l: QualificationLedger): string {
  const rows = [
    "| Cost | Provider / product | Amount | Period | Basis | Quoted | Accepted | Scope |",
    "| --- | --- | --- | --- | --- | --- | --- | --- |",
  ];
  for (const c of l.costs) {
    rows.push(
      `| \`${c.id}\` | ${cell(`${c.provider} — ${c.product}`)} | ${
        c.amount === null ? "not stated" : `${c.currency} ${c.amount}`
      } | ${c.period} | ${c.basis} | ${c.quotedAt} | ${c.accepted ? "yes" : "no"} | ${cell(c.scope)} |`,
    );
  }
  return rows.join("\n");
}

export const GENERATED_BEGIN = "<!-- BEGIN GENERATED: qualification ledger -->";
export const GENERATED_END = "<!-- END GENERATED: qualification ledger -->";

export function renderLedgerSection(l: QualificationLedger): string {
  return [
    GENERATED_BEGIN,
    "",
    `_Generated from \`src/lib/mavi/qualificationLedger.ts\` (ledger as of ${l.asOf}). Do not edit by hand._`,
    "",
    "### Coverage by instrument",
    "",
    renderCoverageMatrix(l),
    "",
    "### Rights by operation",
    "",
    "Legend: ✅ approved · ◐ conditional · … pending review · ? unknown · ⛔ denied · ⌛ expired · ✖ revoked.",
    "",
    renderRightsMatrix(l),
    "",
    "### Technical feature support (rights are separate)",
    "",
    "`yes` = supported by documented capabilities; `potential` = plausible but not verified against the dataset's documentation; `—` = unavailable.",
    "",
    renderFeatureMatrix(l),
    "",
    "### Costs",
    "",
    renderCostTable(l),
    "",
    GENERATED_END,
  ].join("\n");
}
