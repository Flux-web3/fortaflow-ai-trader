/**
 * The clarification interview behind "Describe your strategy" (AC-SB-12, AC-SB-13).
 *
 * Questions are derived from what is actually unresolved in THIS draft — the deterministic
 * validator's findings (src/lib/strategy/ambiguity.ts, which reads the same compiler the
 * backtest uses), the assumptions an interpreter had to make, conflicts between sources,
 * and the gaps the engine would otherwise fill on its own. Nothing here is a fixed script:
 * a description that states everything gets no questions; an answered question is not
 * asked again; "I don't know" is accepted and its consequence is stated.
 *
 * Each answer edits the same draft. Structured answers (an instrument, a timeframe, a
 * threshold, a stop or target distance) become fields the engine reads. An answer that is
 * free text — to a question about a subjective term — is preserved in the conversation,
 * not converted into a rule by guesswork; the trader can build it as a block, exclude it,
 * or keep it as an acknowledged untested statement.
 *
 * This module never invents a number. Every value it writes came from an answer.
 */
import type { Session, Timeframe } from "../types";
import {
  INSTRUMENT_SUPPORT,
  instrumentsNamedIn,
  unsupportedInstrumentMentions,
} from "../markets/support";
import type { DispositionValue } from "./confirmation";
import {
  noteConversation,
  reportFor,
  reviewFor,
  setInstrument,
  setTimeframe,
  type StrategyDraft,
} from "./draft";

export type QuestionKind =
  | "instrument"
  | "timeframe"
  | "stop"
  | "target"
  | "threshold"
  | "define-term"
  | "sessions"
  | "conflict"
  /** A model-proposed question: answered in the trader's own words, recorded, not applied. */
  | "open"
  /** Text and an attachment disagree on a field; the trader decides, FortaFlow never picks. */
  | "source-conflict";

export interface Choice {
  value: string;
  label: string;
}

export interface Question {
  key: string;
  kind: QuestionKind;
  topic: "Market" | "Entry" | "Exit" | "Risk";
  prompt: string;
  /** Why the answer matters, in one sentence. */
  why: string;
  /** What happens if the trader does not know. */
  ifUnknown: string;
  choices?: Choice[];
  /** For define-term: the conventional readings to offer. */
  readings?: string[];
  /** Validator-derived, or proposed by the model interpreter. */
  source: "validator" | "model";
  /** The review item this question resolves, so its disposition can be pre-recorded. */
  reviewKey?: string;
  conditionId?: string;
  subject?: string;
  /** False when no block can express it (day-of-week, clock time): no "build it" offer. */
  buildable?: boolean;
}

export type Answer =
  | { type: "choice"; value: string }
  | { type: "choices"; values: string[] }
  | { type: "number"; value: number; unit: "atr" | "pips" | "percent" | "r" | "value" }
  | { type: "swing" }
  | { type: "text"; value: string }
  | { type: "unknown" }
  | { type: "exclude" }
  | { type: "keep-untested" };

export interface InterviewState {
  draft: StrategyDraft;
  /** Question key → the answer given. A key here is never asked again. */
  answered: Record<string, Answer>;
  /** Review dispositions implied by answers ("exclude", "keep untested", "unknown"). */
  presetDispositions: Record<string, DispositionValue>;
  /** Questions the model proposed for this draft, if a model read it. */
  modelQuestions: Question[];
}

export const TIMEFRAME_CHOICES: Choice[] = [
  { value: "M1", label: "1 minute" },
  { value: "M5", label: "5 minutes" },
  { value: "M15", label: "15 minutes" },
  { value: "M30", label: "30 minutes" },
  { value: "H1", label: "1 hour" },
  { value: "H4", label: "4 hours" },
  { value: "D1", label: "1 day" },
  { value: "W1", label: "1 week" },
];

export const SESSION_CHOICES: Choice[] = [
  { value: "Asia", label: "Asia" },
  { value: "London", label: "London" },
  { value: "New York", label: "New York" },
  { value: "Sydney", label: "Sydney" },
];

const INSTRUMENT_CHOICES: Choice[] = INSTRUMENT_SUPPORT.map((entry) => ({
  value: entry.instrument,
  label: entry.mvpBacktestable ? entry.instrument : `${entry.instrument} — outside MVP coverage`,
}));

export function startInterview(
  draft: StrategyDraft,
  modelQuestions: Question[] = [],
): InterviewState {
  return { draft, answered: {}, presetDispositions: {}, modelQuestions };
}

/** The questions still open for the draft as it stands now, grouped by topic order. */
export function openQuestions(state: InterviewState): Question[] {
  const { draft, answered } = state;
  const questions: Question[] = [];
  const ask = (question: Question) => {
    if (answered[question.key] !== undefined) return;
    if (questions.some((q) => q.key === question.key)) return;
    questions.push(question);
  };

  for (const item of reviewFor(draft)) {
    switch (item.kind) {
      case "assumed-instrument":
      case "no-instrument":
      case "unknown-instrument":
        ask({
          key: `instrument:${item.subject}`,
          kind: "instrument",
          topic: "Market",
          prompt:
            item.kind === "assumed-instrument"
              ? `Which instrument is this for? Nothing in your description named one, so ${item.subject} is only a placeholder.`
              : "Which instrument is this for?",
          why: "Every figure a backtest reports comes from one market's prices.",
          ifUnknown:
            "The strategy cannot be confirmed for backtesting until an instrument is chosen.",
          choices: INSTRUMENT_CHOICES,
          source: "validator",
          reviewKey: item.key,
        });
        break;
      case "assumed-timeframe":
      case "no-timeframe":
        ask({
          key: `timeframe:${item.subject}`,
          kind: "timeframe",
          topic: "Market",
          prompt: "Which chart timeframe do you trade this on?",
          why: "The same rules on a different timeframe are a different strategy.",
          ifUnknown:
            "The strategy cannot be confirmed for backtesting until a timeframe is chosen.",
          choices: TIMEFRAME_CHOICES,
          source: "validator",
          reviewKey: item.key,
        });
        break;
      case "conflicting-instruments":
        ask({
          key: `conflict:${item.subject}`,
          kind: "conflict",
          topic: "Market",
          prompt: `Your description names ${item.subject}. Which one is this strategy for?`,
          why: "A backtest replays one instrument; the others would silently not be tested.",
          ifUnknown: `It stays set to ${draft.instruments.join(", ") || "none"}, and the others are recorded as not tested.`,
          choices: INSTRUMENT_CHOICES.filter((c) => item.subject.includes(c.value.split("/")[0]!)),
          source: "validator",
          reviewKey: item.key,
        });
        break;
      case "no-stop":
      case "engine-default-stop":
        ask({
          key: "stop",
          kind: "stop",
          topic: "Risk",
          prompt: "Where is the trade wrong — what is your stop-loss rule?",
          why: "Position size is risk divided by stop distance, so the stop moves every result.",
          ifUnknown: "A backtest will use the engine's 1.5x ATR(14) stop and say so in its notes.",
          source: "validator",
          reviewKey: item.key,
        });
        break;
      case "no-exit":
      case "engine-default-target":
        ask({
          key: "target",
          kind: "target",
          topic: "Exit",
          prompt: "How do you take profit?",
          why: "The exit decides most of a backtest's result.",
          ifUnknown: "A backtest will use the engine's 2R target and say so in its notes.",
          source: "validator",
          reviewKey: item.key,
        });
        break;
      case "missing-threshold":
        ask({
          key: `threshold:${item.subject}`,
          kind: "threshold",
          topic: "Entry",
          prompt: `"${item.subject}" — compared with what value? Build it as a rule with the exact number, or tell FortaFlow how to treat it.`,
          why: "A comparison with no number cannot be tested; it would be reported as not applied.",
          ifUnknown: "The phrase stays in your strategy as an untested statement.",
          source: "validator",
          reviewKey: item.key,
          subject: item.subject,
        });
        break;
      case "vague-term":
      case "unmeasurable-term":
      case "dropped-phrase":
      case "untestable-rule":
      case "unsupported-time-rule":
      case "unsupported-instrument": {
        const finding = reportReadings(draft, item.subject);
        ask({
          key: `term:${item.kind}:${item.subject}`,
          kind: "define-term",
          topic: "Entry",
          prompt:
            item.kind === "unsupported-instrument"
              ? `"${item.subject}" is not something FortaFlow can backtest. Is it part of this strategy?`
              : item.kind === "unsupported-time-rule"
                ? `"${item.subject}" is a day or clock-time rule, which the engine cannot test. Leave it out of the test, or keep it as an untested part of your strategy?`
                : `What exactly do you mean by "${item.subject}"?`,
          why: item.detail,
          ifUnknown: "It stays in your strategy as a statement that is not tested.",
          ...(finding.length ? { readings: finding } : {}),
          ...(item.kind === "unsupported-time-rule" || item.kind === "unsupported-instrument"
            ? { buildable: false }
            : {}),
          source: "validator",
          reviewKey: item.key,
          subject: item.subject,
        });
        break;
      }
      case "partial-session":
        ask({
          key: `sessions:${item.subject}`,
          kind: "sessions",
          topic: "Market",
          prompt: `You mention ${item.subject}. Which sessions should trades be allowed in?`,
          why: "The engine only opens trades in the sessions the strategy allows.",
          ifUnknown: "Only the session rule already in your entry conditions is applied.",
          choices: SESSION_CHOICES,
          source: "validator",
          reviewKey: item.key,
        });
        break;
      case "source-conflict-instrument":
      case "source-conflict-timeframe": {
        const field = item.kind === "source-conflict-instrument" ? "instrument" : "timeframe";
        const values = item.subject.split(" vs ").map((v) => v.trim());
        ask({
          key: `source-conflict:${field}`,
          kind: "source-conflict",
          topic: "Market",
          prompt: `Your text and your chart disagree on the ${field}: ${values.join(" or ")}. Which is right?`,
          why: "FortaFlow does not choose between your sources for you.",
          ifUnknown: `The ${field} stays as your text states it, and the disagreement is recorded.`,
          choices: values.map((v) => ({ value: v, label: v })),
          source: "validator",
          reviewKey: item.key,
          subject: field,
        });
        break;
      }
      default:
        break;
    }
  }
  for (const question of state.modelQuestions) ask(question);
  const order = ["Market", "Entry", "Exit", "Risk"];
  return questions.sort((a, b) => order.indexOf(a.topic) - order.indexOf(b.topic));
}

/** The conventional readings the validator offers for a term, if it has any. */
function reportReadings(draft: StrategyDraft, subject: string): string[] {
  return (
    reportFor(draft).findings.find((f) => f.subject === subject && f.options?.length)?.options ?? []
  );
}

export function stopText(answer: Answer): string | null {
  if (answer.type === "swing") return "Beyond the 10-bar swing point";
  if (answer.type !== "number" || !(answer.value > 0)) return null;
  if (answer.unit === "atr") return `${answer.value}x ATR(14)`;
  if (answer.unit === "pips") return `${answer.value} pips`;
  if (answer.unit === "percent") return `${answer.value}%`;
  return null;
}

export function targetText(answer: Answer): string | null {
  if (answer.type !== "number" || !(answer.value > 0)) return null;
  if (answer.unit === "r") return `${answer.value}R`;
  if (answer.unit === "pips") return `${answer.value} pips`;
  if (answer.unit === "percent") return `${answer.value}%`;
  return null;
}

function describeAnswer(question: Question, answer: Answer): string {
  switch (answer.type) {
    case "choice":
      return question.choices?.find((c) => c.value === answer.value)?.label ?? answer.value;
    case "choices":
      return answer.values.join(", ");
    case "number":
      return question.kind === "stop"
        ? (stopText(answer) ?? String(answer.value))
        : question.kind === "target"
          ? (targetText(answer) ?? String(answer.value))
          : String(answer.value);
    case "swing":
      return "Beyond the swing point";
    case "text":
      return answer.value;
    case "unknown":
      return `I don't know — ${question.ifUnknown}`;
    case "exclude":
      return "Not part of the strategy I'm testing";
    case "keep-untested":
      return "Keep it; I accept it is not tested";
  }
}

/**
 * Apply one answer to the draft and record the exchange. Returns a new state; the input
 * is not mutated. An answer that cannot be applied (a non-positive number, a choice that is
 * not offered) is rejected with an error rather than stored.
 */
export function applyAnswer(
  state: InterviewState,
  question: Question,
  answer: Answer,
): InterviewState {
  let draft = state.draft;
  const presets = { ...state.presetDispositions };

  if (
    answer.type === "choice" &&
    question.choices &&
    !question.choices.some((c) => c.value === answer.value)
  ) {
    throw new Error("That choice is not one of the options offered.");
  }
  if (answer.type === "number" && !(Number.isFinite(answer.value) && answer.value > 0)) {
    throw new Error("Enter a number greater than zero.");
  }

  switch (question.kind) {
    case "instrument":
    case "conflict":
      if (answer.type === "choice") draft = setInstrument(draft, answer.value);
      else if (answer.type === "unknown" && question.reviewKey && question.kind === "conflict") {
        presets[question.reviewKey] = "acknowledged-limitation";
      }
      break;
    case "timeframe":
      if (answer.type === "choice") draft = setTimeframe(draft, answer.value as Timeframe);
      break;
    case "stop": {
      const text = stopText(answer);
      if (text) draft = { ...draft, risk: { ...draft.risk, stopLoss: text } };
      else if (answer.type === "unknown" && question.reviewKey)
        presets[question.reviewKey] = "acknowledged-limitation";
      break;
    }
    case "target": {
      const text = targetText(answer);
      if (text) draft = { ...draft, risk: { ...draft.risk, takeProfit: text } };
      else if (answer.type === "unknown" && question.reviewKey)
        presets[question.reviewKey] = "acknowledged-limitation";
      break;
    }
    // A threshold or a term is never turned into a rule by guesswork. The trader builds it
    // as a block (a structured edit the review re-validates), or says how to treat it.
    case "threshold":
    case "define-term":
      if (answer.type === "exclude" && question.reviewKey)
        presets[question.reviewKey] = "excluded-from-test";
      if (
        (answer.type === "keep-untested" || answer.type === "unknown" || answer.type === "text") &&
        question.reviewKey
      ) {
        presets[question.reviewKey] = "acknowledged-limitation";
      }
      break;
    case "source-conflict":
      if (answer.type === "choice") {
        draft =
          question.subject === "instrument"
            ? setInstrument(draft, answer.value)
            : setTimeframe(draft, answer.value as Timeframe);
        draft = {
          ...draft,
          notes: draft.notes.filter((n) => !n.kind.startsWith("source-conflict")),
        };
      } else if (question.reviewKey) {
        presets[question.reviewKey] = "acknowledged-limitation";
      }
      break;
    case "open":
      // Recorded below as the trader's words. Not converted into a rule.
      break;
    case "sessions":
      if (answer.type === "choices" && answer.values.length > 0) {
        draft = {
          ...draft,
          sessions: answer.values as Session[],
          notes: draft.notes.filter((n) => n.kind !== "partial-session"),
        };
      } else if (question.reviewKey) {
        presets[question.reviewKey] = "acknowledged-limitation";
      }
      break;
  }

  draft = noteConversation(draft, {
    role: "fortaflow",
    kind: "question",
    text: question.prompt,
    questionKey: question.key,
    source: question.source,
  });
  draft = noteConversation(draft, {
    role: "trader",
    kind: "answer",
    text: describeAnswer(question, answer),
    questionKey: question.key,
  });
  draft = { ...draft, authoring: { ...draft.authoring, edited: true } };

  return {
    ...state,
    draft,
    answered: { ...state.answered, [question.key]: answer },
    presetDispositions: presets,
  };
}

/* ------------------------------------------------------------------ free-text answers
 * AC-SB-13. Any validator question can be answered in the trader's own words. The words are
 * read deterministically into the same structured Answer the controls produce — no model,
 * no guessing. An answer that names two different values, or none, is refused with the
 * reason and the question stays open; the attempt is kept in the conversation either way.
 */

const UNKNOWN_WORDS =
  /\b(?:i\s*(?:do\s*not|don'?t|dont)\s*know|not\s+sure|no\s+idea|unsure|i'?m\s+not\s+sure|dunno)\b/i;
const EXCLUDE_WORDS = /\b(?:leave (?:it )?out|exclude|not part|ignore it|drop it|don'?t test)\b/i;
const KEEP_WORDS = /\b(?:keep (?:it)?|untested|leave it in)\b/i;

const TIMEFRAME_WORDS: [Timeframe, RegExp][] = [
  ["M1", /\b(?:m1|1\s*m|1\s*-?\s*min(?:ute)?s?)\b/i],
  ["M5", /\b(?:m5|5\s*m|5\s*-?\s*min(?:ute)?s?)\b/i],
  ["M15", /\b(?:m15|15\s*m|15\s*-?\s*min(?:ute)?s?)\b/i],
  ["M30", /\b(?:m30|30\s*m|30\s*-?\s*min(?:ute)?s?)\b/i],
  ["H1", /\b(?:h1|1\s*h|1\s*-?\s*h(?:ou)?r|one\s+hour|hourly|60\s*-?\s*min(?:ute)?s?)\b/i],
  ["H4", /\b(?:h4|4\s*h|4\s*-?\s*h(?:ou)?rs?|four\s+hours?)\b/i],
  ["D1", /\b(?:d1|1\s*d|daily|1\s*-?\s*day|day\s+chart)\b/i],
  ["W1", /\b(?:w1|1\s*w|weekly|1\s*-?\s*week)\b/i],
];

function distinct<T>(xs: T[]): T[] {
  return [...new Set(xs)];
}

function readDistance(
  text: string,
  kind: "stop" | "target",
): { answer: Answer } | { refused: string } | null {
  const found: Answer[] = [];
  const atr = /(\d+(?:\.\d+)?)\s*(?:x|×|times)?\s*atr/i.exec(text);
  const pips = /(\d+(?:\.\d+)?)\s*pips?\b/i.exec(text);
  const pct = /(\d+(?:\.\d+)?)\s*%/.exec(text);
  const r =
    /(\d+(?:\.\d+)?)\s*(?:r\b|rr\b|x\s*risk|times\s+(?:my\s+)?risk)|1\s*:\s*(\d+(?:\.\d+)?)/i.exec(
      text,
    );
  if (kind === "stop" && atr) found.push({ type: "number", value: Number(atr[1]), unit: "atr" });
  if (pips) found.push({ type: "number", value: Number(pips[1]), unit: "pips" });
  if (pct) found.push({ type: "number", value: Number(pct[1]), unit: "percent" });
  if (kind === "target" && r)
    found.push({ type: "number", value: Number(r[1] ?? r[2]), unit: "r" });
  if (kind === "stop" && /\bswing\b/i.test(text)) found.push({ type: "swing" });
  if (found.length > 1) {
    return {
      refused: `Your answer gives more than one ${kind === "stop" ? "stop" : "target"} (${found
        .map((a) => (kind === "stop" ? stopText(a) : targetText(a)))
        .join(" and ")}). Which one is it?`,
    };
  }
  const only = found[0];
  if (!only) return null;
  if (only.type === "number" && !(only.value > 0))
    return { refused: "The distance must be greater than zero." };
  return { answer: only };
}

/** Reads the trader's own words for a question into a structured answer, or refuses. */
export function readFreeText(
  question: Question,
  raw: string,
): { answer: Answer } | { refused: string } {
  const text = raw.trim();
  if (!text) return { refused: "Write an answer first." };
  if (UNKNOWN_WORDS.test(text)) return { answer: { type: "unknown" } };

  const pickFrom = (values: string[], what: string): { answer: Answer } | { refused: string } => {
    const offered = new Set((question.choices ?? []).map((c) => c.value));
    const usable = offered.size ? values.filter((v) => offered.has(v)) : values;
    if (usable.length === 1) return { answer: { type: "choice", value: usable[0]! } };
    if (usable.length > 1)
      return { refused: `Your answer names ${usable.join(" and ")}. Which ${what} is it?` };
    const unsupported = unsupportedInstrumentMentions(text)[0];
    if (what === "instrument" && unsupported) {
      return {
        refused: `${unsupported.phrase} (${unsupported.label}) is not something FortaFlow can backtest. Choose a supported instrument.`,
      };
    }
    return {
      refused: `No ${what} FortaFlow supports was found in your answer. Name it, or choose one above.`,
    };
  };
  const timeframes = () =>
    distinct(TIMEFRAME_WORDS.filter(([, re]) => re.test(text)).map(([tf]) => tf));

  switch (question.kind) {
    case "instrument":
    case "conflict":
      return pickFrom(distinct(instrumentsNamedIn(text)), "instrument");
    case "timeframe":
      return pickFrom(timeframes(), "timeframe");
    case "source-conflict":
      return question.subject === "instrument"
        ? pickFrom(distinct(instrumentsNamedIn(text)), "instrument")
        : pickFrom(timeframes(), "timeframe");
    case "stop":
    case "target": {
      const read = readDistance(text, question.kind);
      return (
        read ?? {
          refused:
            question.kind === "stop"
              ? "No stop distance was found. Say it as, for example, '1.5x ATR', '20 pips', '1%' or 'beyond the swing'."
              : "No target was found. Say it as, for example, '2R', '1:3', '30 pips' or '1%'.",
        }
      );
    }
    case "sessions": {
      const named = SESSION_CHOICES.filter(
        (c) =>
          new RegExp(`\\b${c.label.replace(/\s+/g, "\\s+")}\\b`, "i").test(text) ||
          (c.value === "New York" && /\bny\b/i.test(text)) ||
          (c.value === "Asia" && /\basian\b/i.test(text)),
      ).map((c) => c.value);
      return named.length
        ? { answer: { type: "choices", values: named } }
        : { refused: "No session was found. Name Asia, London, New York or Sydney." };
    }
    case "threshold":
    case "define-term":
      // Never turned into a rule: an explicit exclusion, an explicit keep, or the trader's
      // definition recorded as their words (kept, untested).
      if (EXCLUDE_WORDS.test(text)) return { answer: { type: "exclude" } };
      if (KEEP_WORDS.test(text) && text.split(/\s+/).length <= 6)
        return { answer: { type: "keep-untested" } };
      return { answer: { type: "text", value: text } };
    case "open":
      return { answer: { type: "text", value: text } };
  }
}

/**
 * Answers a question in the trader's own words. On a refusal the question stays open and the
 * attempt (their words and the reason) is kept in the conversation; on success the answer is
 * applied exactly as the structured control would apply it, with their words kept beside
 * how they were read.
 */
export function answerInWords(
  state: InterviewState,
  question: Question,
  raw: string,
): { state: InterviewState; refused: string | null } {
  const text = raw.trim().slice(0, 1000);
  const read = readFreeText(question, text);
  if ("refused" in read) {
    let draft = state.draft;
    if (
      !draft.authoring.conversation.some(
        (e) => e.questionKey === question.key && e.kind === "question",
      )
    ) {
      draft = noteConversation(draft, {
        role: "fortaflow",
        kind: "question",
        text: question.prompt,
        questionKey: question.key,
        source: question.source,
      });
    }
    if (text)
      draft = noteConversation(draft, {
        role: "trader",
        kind: "answer",
        text,
        questionKey: question.key,
      });
    draft = noteConversation(draft, {
      role: "fortaflow",
      kind: "note",
      text: read.refused,
      questionKey: question.key,
    });
    return { state: { ...state, draft }, refused: read.refused };
  }
  const next = applyAnswer(state, question, read.answer);
  const conversation = [...next.draft.authoring.conversation];
  const last = conversation[conversation.length - 1];
  if (last && last.role === "trader") {
    conversation[conversation.length - 1] = {
      ...last,
      text: read.answer.type === "text" ? text : `${text} — read as: ${last.text}`,
    };
  }
  return {
    state: {
      ...next,
      draft: { ...next.draft, authoring: { ...next.draft.authoring, conversation } },
    },
    refused: null,
  };
}

/** No open questions: the draft can go to the shared review. Never a confirmation. */
export function readyForReview(state: InterviewState): boolean {
  return openQuestions(state).length === 0;
}

/** Model-proposed questions, labelled as the model's and answered in the trader's words. */
export function modelQuestionsFrom(
  questions: readonly { topic: Question["topic"]; prompt: string; why: string }[],
): Question[] {
  return questions.map((q, index) => ({
    key: `model:${index}:${q.prompt.slice(0, 60)}`,
    kind: "open" as const,
    topic: q.topic,
    prompt: q.prompt,
    why: q.why || "The interpreter could not settle this from your description.",
    ifUnknown: "It stays unstated. Nothing is filled in for you.",
    source: "model" as const,
  }));
}

/**
 * Where an interpreted chart disagrees with the text on the instrument or timeframe. Each
 * disagreement becomes a note (and so a review item and a question); neither source wins.
 */
export function sourceConflicts(
  text: { instruments: string[]; timeframe: string | null },
  chart: { instruments: string[]; timeframe: string | null },
): { kind: string; subject: string; detail: string }[] {
  const notes: { kind: string; subject: string; detail: string }[] = [];
  const textInstrument = text.instruments[0];
  const chartInstrument = chart.instruments[0];
  if (textInstrument && chartInstrument && textInstrument !== chartInstrument) {
    notes.push({
      kind: "source-conflict-instrument",
      subject: `${textInstrument} vs ${chartInstrument}`,
      detail: `Your text says ${textInstrument}; your chart reads as ${chartInstrument}.`,
    });
  }
  if (text.timeframe && chart.timeframe && text.timeframe !== chart.timeframe) {
    notes.push({
      kind: "source-conflict-timeframe",
      subject: `${text.timeframe} vs ${chart.timeframe}`,
      detail: `Your text says ${text.timeframe}; your chart reads as ${chart.timeframe}.`,
    });
  }
  return notes;
}
