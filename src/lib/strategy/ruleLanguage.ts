/**
 * `src/lib/strategy/ruleLanguage.ts` — the one place a stored rule becomes English.
 *
 * WHY THIS EXISTS AT ALL
 * A condition is stored as machine tokens because the backtest engine keys off them:
 * `{ join: "AND", subject: "RSI(14)", operator: "crosses_above", value: "50" }`. Every
 * one of those four fields is a wire spelling, and a trader must never be shown any of
 * them raw. `crosses_above` on screen is the database leaking through the interface —
 * it tells the reader that software is involved and makes them decode rather than read.
 * The product requirement is verbatim: the strategy builder reads as English with no raw
 * JSON visible anywhere.
 *
 * The target sentence, which every mapping here is shaped to complete:
 *
 *     When EMA 20 crosses above EMA 50 AND RSI 14 is above 50, then Enter Long
 *
 * WHY IT IS A LIB MODULE AND NOT A COMPONENT CONSTANT
 * Because it was a component constant, and that is how it went wrong. `LogicTree.tsx`
 * held a private `operatorPhrase`, `builderVocabulary.ts` held `OPERATOR_LABELS`, and the
 * two had already drifted apart on two of the nine operators — the same rule read one way
 * in the read-only tree and another in the editor. Wording that differs by which component
 * you are looking at is not wording, it is a bug with a synonym. Vocabulary is domain data,
 * so it lives beside the domain and has exactly one owner: this file.
 *
 * WHY EVERY MAP IS `Record<Union, string>` AND NOT A LOOKUP WITH A FALLBACK
 * An exhaustive Record makes a new operator a compile error here, which is the only moment
 * anyone will be thinking about how to say it. A `?? operator` fallback would instead ship
 * the raw token to the screen — silently, and only for the case nobody had considered.
 * `phraseOperator` still guards at runtime, because conditions also arrive from the AI
 * parser and from stored JSON that TypeScript never checked.
 */

import type { ConditionOperator, StrategyAction, StrategyCondition } from "../types";

/** How a condition joins the one before it, as stored. */
export type ConditionJoin = StrategyCondition["join"];

/** The five things a strategy's action rows can be, as stored. */
export type ActionKind = StrategyAction["kind"];

/**
 * Trader wording for each operator.
 *
 * De-underscoring the token gets most of the way there and then stops short: the bare
 * comparatives come out as fragments. "RSI(14) above 55" is a schema row read aloud;
 * "RSI(14) is above 55" is a sentence, and someone checking their own rule is reading it,
 * not inspecting a record. So the copula is part of the phrase, not left to the caller to
 * remember — a caller that forgets produces the fragment again.
 *
 * Two entries are worth their reasoning:
 *
 * `is_true` becomes "shows", not "is true". It only ever pairs with a structure or
 * confirmation subject where the *value* names the event, so "is true" produces "Structure
 * is true opposing structure break" — three words of glue and no grammar. "Structure shows
 * opposing structure break" is the sentence a trader would actually say.
 *
 * `equals` becomes "is", not "is at". This map serves every category, not just numeric
 * ones: "Session is London" and "Instrument is EURUSD" are the common case, and "is at"
 * breaks both of them to buy a slightly better reading of "Price is at previous day high".
 * The reconciliation cost one word in the builder's operator select, which previously said
 * "is at" because it only ever saw numeric subjects.
 */
export const OPERATOR_PHRASES: Record<ConditionOperator, string> = {
  equals: "is",
  above: "is above",
  below: "is below",
  crosses_above: "crosses above",
  crosses_below: "crosses below",
  breaks: "breaks",
  sweeps: "sweeps",
  within: "is within",
  is_true: "shows",
};

/**
 * The word that opens a condition row.
 *
 * "IF" is how the join is stored; "When" is how a trader says it out loud. The rest of the
 * row is built to read straight through — "When EMA 20 crosses above EMA 50 And RSI 14 is
 * above 50, then Enter Long" — so the opener has to be the word that starts that sentence
 * rather than the keyword a programmer would type.
 *
 * Sentence case, not caps: the caller decides presentation, and `label-caps` upper-cases
 * the chip in CSS. Returning "WHEN" here would make the string unusable in running prose
 * and force a `.toLowerCase()` somewhere downstream.
 */
export const JOIN_LABELS: Record<ConditionJoin, string> = {
  IF: "When",
  AND: "And",
  OR: "Or",
};

/**
 * Trader wording for an action row's `kind`.
 *
 * `kind` is a machine token the engine keys off, and it was being printed straight to the
 * screen — so the Actions list said "SIZE" and "STOP" at a trader. `stop` in particular is
 * not a verb here; it is the stop loss, and the two-word name is the one on every other
 * screen in the product.
 */
export const ACTION_KIND_LABELS: Record<ActionKind, string> = {
  entry: "Entry",
  exit: "Exit",
  stop: "Stop loss",
  target: "Target",
  size: "Position size",
};

/**
 * De-underscore anything unrecognised.
 *
 * The last line of defence, not a design. If a token reaches here it means the stored data
 * is ahead of this file, and the choice is between "crosses_above" and "crosses above" on
 * screen. Neither is right, but only one of them shows the reader a database column. Kept
 * separate and named so the fallbacks below are obviously fallbacks.
 */
const humanise = (token: string) => token.replace(/_/g, " ").trim();

/**
 * The operator as words, safe against tokens TypeScript never saw.
 *
 * Conditions arrive from the AI parser and from `strategy_versions.definition` — stored
 * JSON, typed by assertion rather than by check. An operator this build does not know is
 * therefore reachable at runtime even though the Record above is exhaustive, and the union
 * type is no protection at that boundary.
 */
export function phraseOperator(operator: ConditionOperator): string {
  return OPERATOR_PHRASES[operator] ?? humanise(operator);
}

/** The join as its opening word, with the same runtime guard as `phraseOperator`. */
export function phraseJoin(join: ConditionJoin): string {
  return JOIN_LABELS[join] ?? humanise(join);
}

/** The action kind as its trader-facing name, with the same runtime guard. */
export function phraseActionKind(kind: ActionKind): string {
  return ACTION_KIND_LABELS[kind] ?? humanise(kind);
}

/**
 * One condition as a single readable clause: "RSI(14) is above 50".
 *
 * Without the join, because the join belongs to the row's chip rather than to the clause,
 * and because callers that lay the rule out vertically already show it. Exported for the
 * callers that need the whole sentence in one string — an aria-label, a tooltip, a copied
 * summary — where composing it from three spans is not available.
 *
 * `subject` and `value` are passed through untouched: both are already trader-facing text
 * ("RSI(14)", "Previous Day High") produced by `builderVocabulary`, not tokens.
 *
 * A row carrying `text` is a rule the trader typed as a sentence, and it is returned
 * verbatim. This function is the single place the product decides how a rule reads —
 * `LogicTree`, the coach, the strategy summaries and every aria-label come through here —
 * so honouring `text` in one branch is what makes a written rule read as itself everywhere
 * instead of as the empty or half-guessed triple stored alongside it. Trimmed rather than
 * used raw because the string comes straight from a textarea, and a trailing newline turns
 * into a stray space in the middle of an assembled sentence; blank after trimming falls
 * through to the triple, so a row whose text was cleared still shows whatever structure it
 * has rather than nothing at all.
 */
export function phraseCondition(condition: {
  subject: string;
  operator: ConditionOperator;
  value: string;
  text?: string;
}): string {
  const written = condition.text?.trim();
  if (written) return written;
  const parts = [condition.subject, phraseOperator(condition.operator), condition.value];
  return parts.filter((part) => part !== "").join(" ");
}

/**
 * A whole condition group as one sentence, for the same one-string callers.
 *
 * "When EMA(20) crosses above EMA(50) and RSI(14) is above 50". The first row's stored
 * join is used rather than assuming `IF`, because a group whose first row says `AND` is
 * data this function should report faithfully rather than tidy up. Joins after the first
 * are lower-cased: they are conjunctions inside a sentence, not openers.
 */
export function phraseConditionGroup(
  conditions: readonly {
    subject: string;
    operator: ConditionOperator;
    value: string;
    join: ConditionJoin;
    text?: string;
  }[],
): string {
  return conditions
    .map((condition, index) => {
      const join = phraseJoin(condition.join);
      const opener = index === 0 ? join : join.toLowerCase();
      return `${opener} ${phraseCondition(condition)}`;
    })
    .join(" ");
}
