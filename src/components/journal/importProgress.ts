import {
  IMPORT_FIELDS,
  REQUIRED_IMPORT_FIELDS,
  TIME_IMPORT_FIELDS,
  type ColumnMapping,
} from "@/lib/import";

/**
 * Presentation helpers for the import page: which step the trader is on, and what the
 * column mapping still lacks, in words. Both read the same field lists `mappingIsComplete`
 * uses, so the page cannot ask for a column the importer does not need, or miss one it does.
 */

export type ImportStep = "upload" | "match" | "review";
export type StepStatus = "done" | "current" | "upcoming";

export function importStepStatus(
  step: ImportStep,
  state: { hasTable: boolean; mappingComplete: boolean },
): StepStatus {
  const current: ImportStep = !state.hasTable
    ? "upload"
    : !state.mappingComplete
      ? "match"
      : "review";
  const order: ImportStep[] = ["upload", "match", "review"];
  const at = order.indexOf(current);
  const index = order.indexOf(step);
  return index < at ? "done" : index === at ? "current" : "upcoming";
}

const labelOf = (field: string) =>
  IMPORT_FIELDS.find((spec) => spec.field === field)?.label.toLowerCase() ?? field;

/** The required columns not yet mapped, as phrases: ["profit", "a close or open time"]. */
export function missingImportFields(mapping: ColumnMapping): string[] {
  const missing: string[] = REQUIRED_IMPORT_FIELDS.filter(
    (field) => mapping[field] === undefined,
  ).map(labelOf);
  if (!TIME_IMPORT_FIELDS.some((field) => mapping[field] !== undefined)) {
    missing.push(`a ${TIME_IMPORT_FIELDS.map(labelOf).join(" or ")}`);
  }
  return missing;
}
