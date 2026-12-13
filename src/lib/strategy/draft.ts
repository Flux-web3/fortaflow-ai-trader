/**
 * The one canonical strategy draft both builder modes produce (AC-SB-08, AC-SB-19).
 *
 * "Build with blocks" fills it step by step; "Describe your strategy" fills it from the
 * trader's text, attachments and answers. Everything downstream — review, dispositions,
 * confirmation, versioning, backtest eligibility — reads only this shape, so the two modes
 * cannot drift into two strategy products.
 *
 * Two rules this module exists to keep:
 *   1. No value the trader did not give is presented as theirs. A missing timeframe is
 *      `null`, not "H1"; a missing stop is "", which the engine reports as its own
 *      default in the run's notes. A placeholder the parser had to use is listed in
 *      `assumptions` and must be accepted or changed at review.
 *   2. Stop and target live where the engine reads them. The engine takes the stop and
 *      target only from `risk.stopLoss` / `risk.takeProfit` (src/lib/backtest/exits.ts);
 *      an exit *condition* is a signal exit. A parsed "3R fixed target" therefore belongs
 *      in `risk.takeProfit`, not in the exit conditions where the engine would replace it
 *      with its 2R default.
 */
import { DAY_END_TEXT, TIME_STOP_TEXT } from "../backtest/exits";
import type {
  RiskRules,
  Session,
  StrategyCondition,
  StrategyDefinition,
  Timeframe,
} from "../types";
import type { ParsedStrategyDraft } from "./parsedDraft";
import { detectAmbiguity, type AmbiguityReport } from "./ambiguity";
import {
  buildReview,
  type DraftAssumption,
  type DraftProvenance,
  type ReviewItem,
} from "./confirmation";
import { instrumentSupport } from "../markets/support";

export type AuthoringMode = "guided" | "text";

export interface ConversationEntry {
  role: "trader" | "fortaflow";
  kind: "description" | "question" | "answer" | "note" | "attachment";
  text: string;
  /** For a question or its answer: which question. */
  questionKey?: string;
  /** Who produced a question: the deterministic validator or the model. */
  source?: "validator" | "model";
  at: string;
}

export interface AttachmentRecord {
  name: string;
  type: string;
  bytes: number;
  /**
   * What actually happened to it. Only `interpreted` means its content informed the draft;
   * every other state is shown to the trader as not interpreted.
   */
  status: "interpreted" | "unconfigured" | "error" | "rejected";
  detail: string;
  observations: string[];
  undetermined: string[];
}

export interface AuthoringRecord {
  /** The mode the trader started in, and every mode they used. */
  mode: AuthoringMode;
  modesUsed: AuthoringMode[];
  /** What read the text, if anything: nothing, the keyword parser, or a model. */
  interpreter: "none" | "keyword-parser" | "model";
  modelName?: string;
  provenance: DraftProvenance;
  edited: boolean;
  /** The trader's own first description, verbatim. Never rewritten. */
  originalText: string;
  conversation: ConversationEntry[];
  attachments: AttachmentRecord[];
}

export interface DraftRisk {
  /** Null when not declared: the backtest form then uses the run's own risk. */
  riskPerTradePct: number | null;
  /** Free text the engine's exit parser reads. "" = not stated (engine default, noted). */
  stopLoss: string;
  takeProfit: string;
  /** Null when not declared: no daily loss limit is applied. */
  maxDailyLossPct: number | null;
  maxConcurrentPositions: number;
  /** Time stop: close after this many bars. Null = none. (AC-SB-03) */
  maxBarsInTrade: number | null;
  /** Close any open trade at the end of the UTC day. */
  flatAtUtcDayEnd: boolean;
}

export interface StrategyDraft {
  name: string;
  description: string;
  market: string;
  instruments: string[];
  /** Null until chosen or stated. Never silently defaulted. */
  timeframe: Timeframe | null;
  /** Session filter the engine applies. [] = every session. */
  sessions: Session[];
  entryConditions: StrategyCondition[];
  exitConditions: StrategyCondition[];
  risk: DraftRisk;
  /** Risk clauses as the trader wrote them, kept even when they also became fields. */
  riskNotes: string[];
  assumptions: DraftAssumption[];
  /**
   * Fields the trader set explicitly (a choice in a step, an answer to a question). The
   * validator flags an instrument or timeframe their text never named; once they chose it
   * themselves that flag no longer describes anything, and is not raised again.
   */
  explicitFields: ("instrument" | "timeframe")[];
  /** Things an interpreter saw but could only partly capture. */
  notes: { kind: string; subject: string; detail: string }[];
  authoring: AuthoringRecord;
}

const now = () => new Date().toISOString();

export function emptyDraft(mode: AuthoringMode): StrategyDraft {
  return {
    name: "",
    description: "",
    market: "",
    instruments: [],
    timeframe: null,
    sessions: [],
    entryConditions: [],
    exitConditions: [],
    risk: {
      riskPerTradePct: null,
      stopLoss: "",
      takeProfit: "",
      maxDailyLossPct: null,
      maxConcurrentPositions: 1,
      maxBarsInTrade: null,
      flatAtUtcDayEnd: false,
    },
    riskNotes: [],
    assumptions: [],
    explicitFields: [],
    notes: [],
    authoring: {
      mode,
      modesUsed: [mode],
      interpreter: "none",
      provenance: mode === "guided" ? "structured-builder" : "text-parser",
      edited: false,
      originalText: "",
      conversation: [],
      attachments: [],
    },
  };
}

const TARGET_VALUE = /^(\d+(?:\.\d+)?)R fixed target$/;

/**
 * An interpreter's output, as a canonical draft. Keeps the trader's text as the original
 * description, moves a parsed fixed-R target and stop into the risk fields the engine
 * reads, and records how the text was read.
 */
export function fromParsed(
  parsed: ParsedStrategyDraft,
  base: StrategyDraft,
  interpreter: AuthoringRecord["interpreter"],
  modelName?: string,
): StrategyDraft {
  let takeProfit = base.risk.takeProfit;
  const exitConditions = parsed.exitConditions.filter((condition) => {
    const match =
      condition.category === "risk" && condition.subject === "Target"
        ? TARGET_VALUE.exec(condition.value)
        : null;
    if (match) {
      takeProfit = `${match[1]}R`;
      return false;
    }
    return true;
  });
  const stopNote = parsed.riskNotes.find((note) => note.startsWith("Stop "));
  const riskNote = parsed.riskNotes
    .map((note) => /^Risk (\d+(?:\.\d+)?)% of equity/.exec(note))
    .find(Boolean);

  // Reading text into a draft that already has rules (the trader built blocks first) adds
  // to it; it never silently replaces what they built. Explicit choices stay; where the
  // text disagrees, the disagreement is recorded for the trader to settle.
  const keepInstrument = base.explicitFields.includes("instrument") && base.instruments.length > 0;
  const keepTimeframe = base.explicitFields.includes("timeframe") && base.timeframe !== null;
  const conflicts: StrategyDraft["notes"] = [];
  if (
    keepInstrument &&
    parsed.instruments[0] &&
    parsed.instruments[0] !== base.instruments[0] &&
    !parsed.assumptions?.some((a) => a.field === "instrument")
  ) {
    conflicts.push({
      kind: "source-conflict-instrument",
      subject: `${base.instruments[0]} vs ${parsed.instruments[0]}`,
      detail: `Your blocks say ${base.instruments[0]}; your text says ${parsed.instruments[0]}.`,
    });
  }
  if (
    keepTimeframe &&
    parsed.timeframe !== base.timeframe &&
    !parsed.assumptions?.some((a) => a.field === "timeframe")
  ) {
    conflicts.push({
      kind: "source-conflict-timeframe",
      subject: `${base.timeframe} vs ${parsed.timeframe}`,
      detail: `Your blocks say ${base.timeframe}; your text says ${parsed.timeframe}.`,
    });
  }
  const sameRule = (a: StrategyCondition, b: StrategyCondition) =>
    a.subject === b.subject &&
    a.operator === b.operator &&
    a.value === b.value &&
    a.text === b.text;
  const append = (existing: StrategyCondition[], incoming: StrategyCondition[]) => [
    ...existing,
    ...incoming
      // The instrument is a field of the strategy, not a rule: a parser's "Instrument equals
      // X" condition only duplicates it, and once the trader picks another instrument it
      // would contradict it (and be reported as an untestable rule). It is never kept.
      .filter((c) => c.category !== "instrument")
      .filter((c) => !existing.some((e) => sameRule(e, c)))
      .map((c, i) => ({ ...c, id: existing.length ? `${c.id}-t${i}` : c.id })),
  ];

  return {
    ...base,
    name: base.name || parsed.name,
    description: parsed.description,
    market: keepInstrument ? base.market : parsed.market,
    instruments: keepInstrument ? base.instruments : parsed.instruments,
    // A placeholder timeframe stays visible as an assumption until accepted or changed.
    timeframe: keepTimeframe ? base.timeframe : parsed.timeframe,
    entryConditions: append(base.entryConditions, parsed.entryConditions),
    exitConditions: append(base.exitConditions, exitConditions),
    risk: {
      ...base.risk,
      stopLoss: stopNote ? stopNote.replace(/^Stop\s+/, "") : base.risk.stopLoss,
      takeProfit,
      riskPerTradePct: riskNote ? Number(riskNote[1]) : base.risk.riskPerTradePct,
      maxConcurrentPositions: parsed.riskNotes.some((n) => /maximum one open position/i.test(n))
        ? 1
        : base.risk.maxConcurrentPositions,
      // Read with the engine's own text rules, so the typed value is what the words meant.
      maxBarsInTrade:
        base.risk.maxBarsInTrade ??
        (TIME_STOP_TEXT.exec(parsed.description)
          ? Number(TIME_STOP_TEXT.exec(parsed.description)![1])
          : null),
      flatAtUtcDayEnd: base.risk.flatAtUtcDayEnd || DAY_END_TEXT.test(parsed.description),
    },
    riskNotes: parsed.riskNotes,
    assumptions: (parsed.assumptions ?? []).filter(
      (a) =>
        !(a.field === "instrument" && keepInstrument) &&
        !(a.field === "timeframe" && keepTimeframe),
    ),
    notes: [...base.notes, ...(parsed.parserNotes ?? []), ...conflicts],
    authoring: {
      ...base.authoring,
      interpreter,
      ...(modelName ? { modelName } : {}),
      provenance: parsed.origin?.provenance ?? "text-parser",
      originalText: base.authoring.originalText || parsed.description,
    },
  };
}

/** Change the instrument explicitly: clears the instrument assumption. */
export function setInstrument(draft: StrategyDraft, instrument: string): StrategyDraft {
  return {
    ...draft,
    instruments: [instrument],
    market: instrumentSupport(instrument)?.market ?? draft.market,
    assumptions: draft.assumptions.filter((a) => a.field !== "instrument"),
    explicitFields: [...new Set([...draft.explicitFields, "instrument" as const])],
  };
}

/** Change the timeframe explicitly: clears the timeframe assumption. */
export function setTimeframe(draft: StrategyDraft, timeframe: Timeframe): StrategyDraft {
  return {
    ...draft,
    timeframe,
    assumptions: draft.assumptions.filter((a) => a.field !== "timeframe"),
    explicitFields: [...new Set([...draft.explicitFields, "timeframe" as const])],
  };
}

/** The ambiguity report for the draft as it stands. */
export function reportFor(draft: StrategyDraft): AmbiguityReport {
  return detectAmbiguity({
    description: draft.description,
    instruments: draft.instruments,
    // detectAmbiguity needs a value; an unset timeframe is reported separately as blocking.
    timeframe: draft.timeframe ?? "H1",
    entryConditions: draft.entryConditions,
    exitConditions: draft.exitConditions,
  });
}

const NUMBER = /\d+(?:\.\d+)?/g;
const numbersIn = (text: string) => new Set((text.match(NUMBER) ?? []).map(Number));

/**
 * The model is never the source of a number (AC-SB, "the model never supplies numbers").
 * The prompt forbids it, and this is the check that does not rely on the prompt: for a
 * model-read draft, every number in a rule, stop, target or risk field that the trader did
 * not write — in their description, an answer, or a chart observation they attached — is
 * an item they must accept as theirs or change. Computed from the draft, so it cannot go
 * stale; a number the trader then types into the description stops being flagged.
 */
export function modelNumberItems(draft: StrategyDraft): ReviewItem[] {
  if (draft.authoring.interpreter !== "model") return [];
  const source = numbersIn(
    [
      draft.authoring.originalText,
      ...draft.authoring.conversation.filter((e) => e.role === "trader").map((e) => e.text),
      ...draft.authoring.attachments.flatMap((a) => a.observations),
    ].join("\n"),
  );
  const items: ReviewItem[] = [];
  const check = (where: string, text: string) => {
    for (const n of numbersIn(text)) {
      if (source.has(n)) continue;
      items.push({
        key: `model-number:${where}:${n}`,
        kind: "model-number",
        subject: `${where}: ${n}`,
        detail:
          `The model put ${n} in "${where}", but that number is not in anything you wrote. ` +
          `Use it only if it is yours; otherwise edit the rule.`,
        blocking: false,
        options: ["accepted-assumption"],
      });
    }
  };
  for (const c of [...draft.entryConditions, ...draft.exitConditions]) {
    check(`${c.subject} ${c.operator} ${c.value}`.trim(), `${c.subject} ${c.value}`);
  }
  check("Stop-loss", draft.risk.stopLoss);
  check("Take-profit", draft.risk.takeProfit);
  if (draft.risk.riskPerTradePct !== null)
    check("Risk per trade", String(draft.risk.riskPerTradePct));
  if (draft.risk.maxDailyLossPct !== null)
    check("Daily loss limit", String(draft.risk.maxDailyLossPct));
  return items;
}

/**
 * Everything the trader must decide before confirming, for this draft: the ambiguity
 * findings, the assumptions, instrument checks, interpreter notes, and the gaps the
 * engine would fill with its own defaults.
 */
export function reviewFor(draft: StrategyDraft): ReviewItem[] {
  const report = reportFor(draft);
  // Stop and target set as fields count: the finding is about the trade, not the box.
  const filtered = {
    ...report,
    findings: report.findings.filter(
      (f) =>
        !(f.kind === "no-stop" && draft.risk.stopLoss.trim()) &&
        !(f.kind === "no-exit" && draft.risk.takeProfit.trim()) &&
        !(draft.timeframe === null && f.kind === "assumed-timeframe") &&
        !(f.kind === "assumed-instrument" && draft.explicitFields.includes("instrument")) &&
        !(f.kind === "assumed-timeframe" && draft.explicitFields.includes("timeframe")),
    ),
  };
  const items = buildReview(filtered, {
    description: draft.description,
    instruments: draft.instruments,
    assumptions: draft.assumptions,
  });
  const extra: ReviewItem[] = [];
  if (draft.timeframe === null) {
    extra.push({
      key: "no-timeframe:",
      kind: "no-timeframe",
      subject: "No timeframe",
      detail:
        "Choose the chart timeframe. The same rules on another timeframe are a different strategy.",
      blocking: true,
      options: [],
    });
  }
  // The instrument and session conditions are filters: they say where a trade may happen,
  // not when to take it. A strategy whose only entry "rules" are filters would enter on
  // every bar, so it is not backtestable until it has a real entry signal.
  const signals = draft.entryConditions.filter(
    (c) => c.category !== "instrument" && c.category !== "session",
  );
  if (signals.length === 0 && !items.some((i) => i.kind === "no-entry")) {
    extra.push({
      key: "no-entry-signal:",
      kind: "no-entry",
      subject: "No entry signal",
      detail:
        "Only filters (instrument, session) are set. Add the condition that tells the strategy when to enter.",
      blocking: true,
      options: [],
    });
  }
  if (!draft.name.trim()) {
    extra.push({
      key: "no-name:",
      kind: "no-name",
      subject: "No name",
      detail: "Give the strategy a name so you can find this version again.",
      blocking: true,
      options: [],
    });
  }
  const statesStopAsRule = [...draft.entryConditions, ...draft.exitConditions].some(
    (c) => c.category === "risk",
  );
  if (
    !draft.risk.stopLoss.trim() &&
    !statesStopAsRule &&
    !items.some((i) => i.kind === "no-stop")
  ) {
    extra.push({
      key: "engine-default-stop:",
      kind: "engine-default-stop",
      subject: "No stop-loss rule",
      detail:
        "No stop is set, so a backtest uses the engine's 1.5x ATR(14) stop and says so in its notes.",
      blocking: false,
      options: ["acknowledged-limitation"],
    });
  }
  if (
    !draft.risk.takeProfit.trim() &&
    draft.exitConditions.length > 0 &&
    !items.some((i) => i.kind === "no-exit")
  ) {
    extra.push({
      key: "engine-default-target:",
      kind: "engine-default-target",
      subject: "No take-profit rule",
      detail:
        "Exit signals are set but no target, so a backtest uses the engine's 2R target and says so in its notes.",
      blocking: false,
      options: ["acknowledged-limitation"],
    });
  }
  for (const [field, text] of [
    ["Stop-loss", draft.risk.stopLoss],
    ["Take-profit", draft.risk.takeProfit],
  ] as const) {
    const amount = /^(\d+(?:\.\d+)?)/.exec(text.trim());
    if (amount && !(Number(amount[1]) > 0)) {
      extra.push({
        key: `invalid-distance:${field}`,
        kind: "invalid-distance",
        subject: `${field}: ${text}`,
        detail: `${field} distance must be greater than zero.`,
        blocking: true,
        options: [],
      });
    }
  }
  for (const item of modelNumberItems(draft)) extra.push(item);
  const bars = draft.risk.maxBarsInTrade;
  if (bars !== null && !(Number.isInteger(bars) && bars > 0)) {
    extra.push({
      key: "invalid-time-stop:",
      kind: "invalid-time-stop",
      subject: `Time stop: ${String(bars)} bars`,
      detail: "A time stop must be a whole number of bars greater than zero.",
      blocking: true,
      options: [],
    });
  }
  for (const note of draft.notes) {
    extra.push({
      key: `${note.kind}:${note.subject}`,
      kind: note.kind,
      subject: note.subject,
      detail: note.detail,
      blocking: false,
      options: ["acknowledged-limitation", "excluded-from-test"],
    });
  }
  const all = [...items, ...extra.filter((e) => !items.some((i) => i.key === e.key))];
  return [...all.filter((i) => i.blocking), ...all.filter((i) => !i.blocking)];
}

/** The fields strategyService.create needs, with nothing invented. Timeframe must be set. */
export function toStrategyInput(draft: StrategyDraft): {
  name: string;
  description: string;
  market: string;
  instruments: string[];
  timeframe: Timeframe;
  sessions: Session[];
  entryConditions: StrategyCondition[];
  exitConditions: StrategyCondition[];
  risk: RiskRules;
  actions: [];
} {
  if (draft.timeframe === null) throw new Error("Choose a timeframe before saving this strategy.");
  return {
    name: draft.name.trim(),
    description: draft.description,
    market: draft.market,
    instruments: draft.instruments,
    timeframe: draft.timeframe,
    sessions: draft.sessions,
    entryConditions: draft.entryConditions,
    exitConditions: draft.exitConditions,
    risk: {
      riskPerTradePct: draft.risk.riskPerTradePct ?? 0,
      stopLoss: draft.risk.stopLoss,
      takeProfit: draft.risk.takeProfit,
      maxDailyLossPct: draft.risk.maxDailyLossPct ?? 0,
      maxConcurrentPositions: draft.risk.maxConcurrentPositions,
      positionSizing: "",
      // Only written when set, so a definition without time exits is byte-identical to one
      // saved before the fields existed.
      ...(draft.risk.maxBarsInTrade !== null ? { maxBarsInTrade: draft.risk.maxBarsInTrade } : {}),
      ...(draft.risk.flatAtUtcDayEnd ? { flatAtUtcDayEnd: true } : {}),
    },
    actions: [],
  };
}

/** The authoring record as stored with the version: trimmed to the 64 KB column bound. */
export function authoringForStorage(
  draft: StrategyDraft,
): AuthoringRecord & { assumptions: DraftAssumption[] } {
  const record = {
    ...draft.authoring,
    originalText: draft.authoring.originalText.slice(0, 20_000),
    conversation: draft.authoring.conversation
      .slice(-150)
      .map((entry) => ({ ...entry, text: entry.text.slice(0, 2_000) })),
    attachments: draft.authoring.attachments.slice(0, 10),
    assumptions: draft.assumptions,
  };
  return record;
}

export function noteConversation(
  draft: StrategyDraft,
  entry: Omit<ConversationEntry, "at">,
): StrategyDraft {
  return {
    ...draft,
    authoring: {
      ...draft.authoring,
      conversation: [...draft.authoring.conversation, { ...entry, at: now() }],
    },
  };
}

export function markMode(draft: StrategyDraft, mode: AuthoringMode): StrategyDraft {
  if (draft.authoring.modesUsed.includes(mode)) return draft;
  return {
    ...draft,
    authoring: { ...draft.authoring, modesUsed: [...draft.authoring.modesUsed, mode] },
  };
}

/** Splits a rule list into the AND-groups the compiler builds (a new group at each OR). */
export function andGroups(conditions: StrategyCondition[]): StrategyCondition[][] {
  const groups: StrategyCondition[][] = [];
  for (const condition of conditions) {
    if (groups.length === 0 || condition.join === "OR") groups.push([]);
    groups[groups.length - 1]!.push(condition);
  }
  return groups;
}

/**
 * A stored version, back in the canonical draft shape, so an unconfirmed saved version is
 * reviewed by exactly the same rules as a new draft. Instrument and timeframe were saved,
 * so they count as chosen — except where the version's authoring record still lists them
 * as unaccepted assumptions, which are presented again.
 */
export function draftFromDefinition(
  definition: StrategyDefinition,
  authoring?: Record<string, unknown>,
): StrategyDraft {
  const record = authoring as
    (Partial<AuthoringRecord> & { assumptions?: DraftAssumption[] }) | undefined;
  const assumptions = Array.isArray(record?.assumptions) ? record.assumptions : [];
  const base = emptyDraft(record?.mode === "guided" ? "guided" : "text");
  return {
    ...base,
    name: definition.name,
    description: definition.description,
    market: definition.market,
    instruments: definition.instruments,
    timeframe: definition.timeframe,
    sessions: definition.sessions,
    entryConditions: definition.entryConditions,
    exitConditions: definition.exitConditions,
    risk: {
      riskPerTradePct: definition.risk.riskPerTradePct > 0 ? definition.risk.riskPerTradePct : null,
      stopLoss: definition.risk.stopLoss ?? "",
      takeProfit: definition.risk.takeProfit ?? "",
      maxDailyLossPct: definition.risk.maxDailyLossPct > 0 ? definition.risk.maxDailyLossPct : null,
      maxConcurrentPositions: definition.risk.maxConcurrentPositions,
      maxBarsInTrade: definition.risk.maxBarsInTrade ?? null,
      flatAtUtcDayEnd: definition.risk.flatAtUtcDayEnd === true,
    },
    assumptions,
    explicitFields: (["instrument", "timeframe"] as const).filter(
      (f) => !assumptions.some((a) => a.field === f),
    ),
    authoring: { ...base.authoring, ...(record ?? {}) } as AuthoringRecord,
  };
}
