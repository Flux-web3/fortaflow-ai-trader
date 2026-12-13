/**
 * The strategy confirmation lifecycle, as pure functions.
 *
 * STATES (the same names the database uses — migration 0022)
 *   unresolved draft    — on screen in the builder, not saved anywhere.
 *   saved, unconfirmed  — a stored version with no confirmation row. Readable, editable,
 *                         NOT backtest-eligible.
 *   confirmed version   — the trader reviewed this exact definition, gave every open item
 *                         an explicit disposition and confirmed it. Stored as an
 *                         append-only row bound to the version and its definition hash.
 *   backtest-eligible   — a confirmed version. The database refuses a run of any other.
 * Any material edit creates a new version, which starts unconfirmed: confirmation is never
 * inherited, and an old version keeps its own confirmation.
 *
 * DISPOSITIONS
 * Every open item on the review must be given one, by the trader, before confirming:
 *   accepted-assumption      — a value the draft filled in (an instrument or timeframe
 *                              nobody stated) is accepted as theirs.
 *   acknowledged-limitation  — the item stays part of the strategy, and the trader accepts
 *                              it is not tested (or that the engine supplies its own
 *                              stop or exit, which the run then reports).
 *   excluded-from-test       — the phrase is not part of the strategy being tested.
 * Blocking items have no disposition: they must be fixed by editing (a strategy with no
 * testable entry rule cannot be confirmed for backtesting).
 *
 * The dispositions are stored with the confirmation, so a run of the version carries
 * the limitations it was confirmed with and is never presented as testing more.
 */
import type { AmbiguityFinding, AmbiguityReport } from "./ambiguity";
import {
  instrumentSupport,
  instrumentsNamedIn,
  unsupportedInstrumentMentions,
} from "../markets/support";

export type DraftProvenance =
  "text-parser" | "text-model" | "structured-builder" | "chart-model" | "pine-import";

export interface DraftOrigin {
  provenance: DraftProvenance;
  /** The trader changed rules by hand after the draft was produced. */
  edited: boolean;
}

/** A value the draft contains that the trader did not state. */
export interface DraftAssumption {
  field: "instrument" | "timeframe";
  value: string;
  reason: string;
}

export type DispositionValue =
  "accepted-assumption" | "acknowledged-limitation" | "excluded-from-test";

export interface ReviewItem {
  key: string;
  kind: string;
  subject: string;
  detail: string;
  blocking: boolean;
  /** The dispositions the trader may choose. Empty for blocking items. */
  options: DispositionValue[];
}

export interface Disposition {
  kind: string;
  subject: string;
  disposition: DispositionValue;
}

export const DISPOSITION_LABELS: Record<DispositionValue, string> = {
  "accepted-assumption": "Use this value — it is what I trade",
  "acknowledged-limitation": "Keep it; I accept it is not tested",
  "excluded-from-test": "Not part of the strategy I'm testing",
};

/** One honest sentence on where the rules came from. Never claims AI for the parser. */
export function provenanceLabel(origin: DraftOrigin): string {
  const base =
    origin.provenance === "text-parser"
      ? "Parsed from your text by keyword matching — not AI"
      : origin.provenance === "text-model"
        ? "Interpreted from your text by a model — every rule checked by FortaFlow's validator"
        : origin.provenance === "chart-model"
          ? "Read from your chart image by a model — check every rule"
          : origin.provenance === "pine-import"
            ? "Imported from a Pine script by static analysis — the script was never run"
            : "Built by you with the rule builder";
  return origin.edited && origin.provenance !== "structured-builder"
    ? `${base}, then edited by you`
    : base;
}

/** What the first version's change summary records, so provenance is kept with it. */
export function provenanceChangeSummary(origin: DraftOrigin): string {
  const base =
    origin.provenance === "text-parser"
      ? "Created from your description (keyword parser)"
      : origin.provenance === "text-model"
        ? "Created from your description (model-assisted reading)"
        : origin.provenance === "chart-model"
          ? "Created from a chart image (model-assisted reading)"
          : origin.provenance === "pine-import"
            ? "Imported from a Pine script (static conversion)"
            : "Created with the rule builder";
  return origin.edited && origin.provenance !== "structured-builder"
    ? `${base}, edited by hand`
    : base;
}

const STATEMENT_KINDS = new Set([
  "untestable-rule",
  "unmeasurable-term",
  "vague-term",
  "missing-threshold",
  "dropped-phrase",
  "unsupported-time-rule",
]);

function optionsFor(finding: AmbiguityFinding): DispositionValue[] {
  if (finding.severity === "blocking") return [];
  if (finding.kind === "assumed-instrument" || finding.kind === "assumed-timeframe") {
    return ["accepted-assumption"];
  }
  if (STATEMENT_KINDS.has(finding.kind)) return ["acknowledged-limitation", "excluded-from-test"];
  return ["acknowledged-limitation"];
}

/**
 * Findings about the instrument itself, which the ambiguity report does not cover:
 * an instrument FortaFlow does not know, one outside the MVP boundary, an unsupported
 * market named in the description, and a description that names more than one instrument.
 */
export function instrumentReviewItems(description: string, instruments: string[]): ReviewItem[] {
  const items: ReviewItem[] = [];
  if (instruments.length === 0) {
    items.push({
      key: "no-instrument:",
      kind: "no-instrument",
      subject: "No instrument",
      detail: "A strategy needs an instrument before it can be confirmed for backtesting.",
      blocking: true,
      options: [],
    });
  }
  for (const instrument of instruments) {
    const support = instrumentSupport(instrument);
    if (!support) {
      items.push({
        key: `unknown-instrument:${instrument}`,
        kind: "unknown-instrument",
        subject: instrument,
        detail: `${instrument} is not an instrument FortaFlow can backtest. Choose a supported one.`,
        blocking: true,
        options: [],
      });
    } else if (!support.mvpBacktestable) {
      items.push({
        key: `outside-mvp:${instrument}`,
        kind: "outside-mvp-instrument",
        subject: instrument,
        detail:
          `${instrument} (${support.market}) has a data source but is outside the MVP's ` +
          `forex/crypto coverage, so a run of it is not part of MVP validation.`,
        blocking: false,
        options: ["acknowledged-limitation"],
      });
    }
  }
  for (const mention of unsupportedInstrumentMentions(description)) {
    items.push({
      key: `unsupported-mention:${mention.phrase.toLowerCase()}`,
      kind: "unsupported-instrument",
      subject: mention.phrase,
      detail:
        `Your description names "${mention.phrase}" (${mention.label}), which FortaFlow cannot ` +
        `backtest. The strategy is set to ${instruments.join(", ") || "no instrument"} instead.`,
      blocking: false,
      options: ["excluded-from-test"],
    });
  }
  const named = new Set(instrumentsNamedIn(description));
  if (named.size > 1) {
    items.push({
      key: "conflicting-instruments:",
      kind: "conflicting-instruments",
      subject: [...named].join(" / "),
      detail:
        `Your description names more than one instrument (${[...named].join(", ")}). ` +
        `The strategy is set to ${instruments.join(", ") || "none"}; the others are not tested.`,
      blocking: false,
      options: ["acknowledged-limitation"],
    });
  }
  return items;
}

/** Everything the trader must decide before confirming, in display order. */
export function buildReview(
  report: AmbiguityReport,
  context: { description: string; instruments: string[]; assumptions?: DraftAssumption[] },
): ReviewItem[] {
  const items: ReviewItem[] = [];
  const seen = new Set<string>();
  const add = (item: ReviewItem) => {
    if (seen.has(item.key)) return;
    seen.add(item.key);
    items.push(item);
  };

  for (const finding of report.findings) {
    add({
      key: `${finding.kind}:${finding.conditionId ?? finding.subject}`,
      kind: finding.kind,
      subject: finding.subject,
      detail: finding.detail,
      blocking: finding.severity === "blocking",
      options: optionsFor(finding),
    });
  }
  for (const assumption of context.assumptions ?? []) {
    const kind = assumption.field === "instrument" ? "assumed-instrument" : "assumed-timeframe";
    // The report raises the same assumption when the description is silent; one item.
    if (items.some((item) => item.kind === kind)) continue;
    add({
      key: `${kind}:${assumption.value}`,
      kind,
      subject: assumption.value,
      detail: assumption.reason,
      blocking: false,
      options: ["accepted-assumption"],
    });
  }
  for (const item of instrumentReviewItems(context.description, context.instruments)) add(item);

  // Blocking items first: they are what has to change before anything else matters.
  return [...items.filter((i) => i.blocking), ...items.filter((i) => !i.blocking)];
}

export interface Readiness {
  ready: boolean;
  /** Items that must be fixed by editing. */
  blocking: ReviewItem[];
  /** Items still waiting for a disposition. */
  undecided: ReviewItem[];
  attested: boolean;
}

export function readiness(
  items: ReviewItem[],
  chosen: Readonly<Record<string, DispositionValue | undefined>>,
  attested: boolean,
): Readiness {
  const blocking = items.filter((item) => item.blocking);
  const undecided = items.filter((item) => {
    if (item.blocking) return false;
    const choice = chosen[item.key];
    return choice === undefined || !item.options.includes(choice);
  });
  return {
    ready: blocking.length === 0 && undecided.length === 0 && attested,
    blocking,
    undecided,
    attested,
  };
}

/** The dispositions to store with the confirmation. Only decided, non-blocking items. */
export function dispositionsPayload(
  items: ReviewItem[],
  chosen: Readonly<Record<string, DispositionValue | undefined>>,
): Disposition[] {
  return items.flatMap((item) => {
    const choice = chosen[item.key];
    if (item.blocking || choice === undefined || !item.options.includes(choice)) return [];
    return [{ kind: item.kind, subject: item.subject.slice(0, 500), disposition: choice }];
  });
}

/** A one-line summary of what a confirmation accepted, for a run's report. */
export function limitationSummary(dispositions: readonly Disposition[]): string[] {
  return dispositions
    .filter((d) => d.disposition !== "accepted-assumption")
    .map((d) =>
      d.disposition === "excluded-from-test"
        ? `Excluded from this test by the trader: "${d.subject}".`
        : `Not tested (acknowledged at confirmation): "${d.subject}".`,
    );
}
