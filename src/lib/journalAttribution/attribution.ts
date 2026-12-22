/**
 * SPR-08 (FFB-016): which strategy versions a trade may be attributed to.
 *
 * The rule is enforced by the database (journal_attribution_problem, migration 0027 §2) on
 * every write. This copy lets the version picker show, before saving, which versions are
 * eligible and why the others are not. If the two ever disagree the database refuses the
 * write and its reason is shown; the database is never bypassed.
 *
 * No "@/" imports: type-checked and unit-tested directly.
 */
import type { TimeProblem } from "./localTime";
import { TIME_PROBLEM_TEXT } from "./localTime";

export type AttributionProblem =
  | "version-not-found"
  | "version-other-user"
  | "no-strategy"
  | "version-other-strategy"
  | "no-entry-time"
  | "version-not-confirmed"
  | "confirmation-definition-mismatch"
  | "confirmed-after-entry";

export const ATTRIBUTION_PROBLEM_TEXT: Record<AttributionProblem, string> = {
  "version-not-found": "That strategy version was not found.",
  "version-other-user": "That strategy version is not yours.",
  "no-strategy": "Choose the strategy first: a version is attributed together with its strategy.",
  "version-other-strategy": "That version belongs to a different strategy.",
  "no-entry-time": "The trade needs an entry time before it can be attributed to a version.",
  "version-not-confirmed":
    "That version has not been confirmed. Only a version you confirmed can be attributed.",
  "confirmation-definition-mismatch":
    "That version's confirmation does not match its stored rules, so it cannot be attributed.",
  "confirmed-after-entry":
    "That version was confirmed after this trade was entered, so the trade cannot have been taken under it.",
};

/** The version fields the rule reads (as strategyService.get returns them). */
export interface VersionForAttribution {
  id?: string;
  version: string;
  definitionMd5?: string;
  confirmation?: { confirmedAt: string; definitionMd5: string };
}

/** NULL-equivalent `undefined` when eligible; otherwise the database's reason code. */
export function attributionProblem(
  version: VersionForAttribution,
  enteredAt: string | null,
): AttributionProblem | undefined {
  if (!version.id) return "version-not-found";
  if (!enteredAt) return "no-entry-time";
  if (!version.confirmation) return "version-not-confirmed";
  if (
    version.definitionMd5 !== undefined &&
    version.confirmation.definitionMd5 !== version.definitionMd5
  ) {
    return "confirmation-definition-mismatch";
  }
  if (Date.parse(version.confirmation.confirmedAt) > Date.parse(enteredAt))
    return "confirmed-after-entry";
  return undefined;
}

const ATTRIBUTION_CODES = new Set<string>(Object.keys(ATTRIBUTION_PROBLEM_TEXT));
const TIME_CODES = new Set<string>(Object.keys(TIME_PROBLEM_TEXT));

/**
 * A trader-facing sentence for a database refusal. The 0027 triggers put a stable code in
 * the error's hint; anything else is shown as the database worded it.
 */
export function explainWriteError(error: {
  message?: string;
  hint?: string | null;
  code?: string;
}): string {
  const hint = error.hint ?? "";
  if (ATTRIBUTION_CODES.has(hint)) return ATTRIBUTION_PROBLEM_TEXT[hint as AttributionProblem];
  if (TIME_CODES.has(hint)) {
    const which = (error.message ?? "").startsWith("exit") ? "The exit time" : "The entry time";
    return `${which} ${TIME_PROBLEM_TEXT[hint as TimeProblem]}`;
  }
  if (error.code === "23514" && /stop_side/.test(error.message ?? "")) {
    return "The initial stop must be on the loss side of the entry price.";
  }
  if (error.code === "23514" && /exit_after_entry/.test(error.message ?? "")) {
    return "The exit time is before the entry time.";
  }
  return error.message ?? "The database refused this change.";
}

/** Labels for the disposition of one CSV row, as import_journal_batch reports it. */
export const DISPOSITION_TEXT: Record<string, string> = {
  imported: "New",
  "override-imported": "Imported as a new trade (your decision)",
  "possible-duplicate-imported": "Imported (your decision)",
  "already-imported": "Already imported",
  "possible-duplicate": "Possible duplicate: decide",
  "possible-duplicate-skipped": "Skipped (your decision)",
  rejected: "Not imported",
  "not-a-trade": "Not a trade",
};

/** Plain text for the row-level reason codes import_journal_batch returns. */
export function explainRowReason(reason: string | null | undefined): string {
  if (!reason) return "";
  if (reason === "duplicate-ticket-in-file") return "The same ticket appears earlier in this file.";
  if (reason === "mixed-offsets")
    return "One time in this row carries a UTC offset and the other does not.";
  if (reason === "no-time") return "No open or close time.";
  if (reason === "exit-before-entry") return "The close time is before the open time.";
  if (reason === "import-as-new") return "";
  const match = /^(entry|exit)-(.+)$/.exec(reason);
  if (match && TIME_CODES.has(match[2]!)) {
    return `The ${match[1] === "entry" ? "open" : "close"} time ${TIME_PROBLEM_TEXT[match[2] as TimeProblem]}`;
  }
  if (ATTRIBUTION_CODES.has(reason)) return ATTRIBUTION_PROBLEM_TEXT[reason as AttributionProblem];
  return reason;
}
