/**
 * The strategy builder, in the order the pieces run.
 *
 *   1. `ambiguity.ts` — a parsed draft to the list of things that cannot be tested.
 *
 * A barrel from the first module rather than after the second, so that the route
 * imports `@/lib/strategy` from the start and adding the next module does not touch
 * the page. `src/lib/import/index.ts` is the same shape for the same reason.
 *
 * Type-only re-exports are written `export type` because `verbatimModuleSyntax` is
 * on — without it the emitted module would name types at runtime.
 */

export { clarityLabel, detectAmbiguity, probeBars } from "./ambiguity";

export type { AmbiguityFinding, AmbiguityKind, AmbiguityReport, StrategySketch } from "./ambiguity";

export { canonicalJson, sameConditions } from "./conditionEquality";

export {
  ACTION_KIND_LABELS,
  JOIN_LABELS,
  OPERATOR_PHRASES,
  phraseActionKind,
  phraseCondition,
  phraseConditionGroup,
  phraseJoin,
  phraseOperator,
} from "./ruleLanguage";

export type { ActionKind, ConditionJoin } from "./ruleLanguage";
