/**
 * Comparing rules for equality, without being fooled by how their JSON is spelled.
 *
 * WHY THIS MODULE EXISTS — a real defect, found in review
 * The edit screen decides whether to enable Save by asking "does the draft differ from the
 * rules on file?". The obvious way to ask that is `JSON.stringify(a) !== JSON.stringify(b)`,
 * and it was wrong in the way that is hardest to notice: it worked until it didn't.
 *
 * The two sides of that comparison arrive by different routes. Rules on file come out of a
 * `jsonb` column (`0001_initial_schema.sql:77`) and are handed straight to the app with a raw
 * cast (`src/lib/supabase/rows.ts:123`) — and Postgres does not store jsonb object keys as they
 * were written. It canonicalises them by key length, then bytewise, so a `StrategyCondition`
 * comes back as `{id, join, note, value, subject, category, operator}`. Rules rebuilt by the
 * visual builder come out in `buildCondition`'s literal order instead
 * (`src/lib/strategy/builderVocabulary.ts:850`): `{id, category, subject, operator, value, join}`.
 *
 * `JSON.stringify` is key-order sensitive. So two identical rules serialise to different text
 * as soon as one has made a round trip through the database and the other has been through the
 * builder — which is exactly the state after a trader edits a rule and then puts it back as it
 * was. Save stayed enabled with nothing left to save, and taking it wrote a version whose
 * definition matched its predecessor exactly: a junk entry in the one history a trader relies
 * on to explain why a backtest turned out differently.
 *
 * WHY IT SORTS KEYS RATHER THAN NAMING FIELDS
 * A field-by-field comparison of `StrategyCondition` would be shorter, and it would rot. The
 * type has grown before — `note` is optional and recent — and the next field added would be
 * silently excluded from the comparison, so a change to it would leave Save greyed out with a
 * real edit unsaved. Sorting keys cannot fall behind the type.
 *
 * WHY IT RECURSES
 * A `StrategyCondition` is flat today: seven keys, every value a string. The recursion is for
 * the values it may grow, and for the neighbouring jsonb columns with the same hazard —
 * `actions` and `risk` are stored the same way and are not flat.
 */

/*
 * Relative, not the `@/` alias, matching `ruleLanguage.ts` and `ambiguity.ts`. The alias would
 * work in the app and break `check:tests`, whose config declares no `paths` on purpose.
 */
import type { StrategyCondition } from "../types";

/**
 * `JSON.stringify`, with object keys sorted at every depth.
 *
 * Agrees with `JSON.stringify` on everything except key order, including dropping keys whose
 * value is `undefined` — which matters here, because an omitted optional field and one present
 * as `undefined` are the same rule and must compare equal.
 *
 * The output is for comparison only. It is stable and unambiguous, but it is not a promise
 * about format, so never persist it or send it over the wire.
 */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, item]) => item !== undefined)
      // Any total order works, as long as both sides use this one. Keys from
      // `Object.entries` are unique, so the comparator never has to return 0.
      .sort(([left], [right]) => (left < right ? -1 : 1))
      .map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`);
    return `{${entries.join(",")}}`;
  }
  // `JSON.stringify` returns undefined for a function or a bare `undefined`. Neither can
  // appear in a condition, and "null" is the honest answer if one ever does.
  return JSON.stringify(value) ?? "null";
}

/**
 * Whether two rule lists are the same rules.
 *
 * Order within a list is significant and is meant to be: `join` describes how a condition
 * relates to the one before it, so moving a row changes what the strategy tests.
 */
export function sameConditions(a: StrategyCondition[], b: StrategyCondition[]): boolean {
  return canonicalJson(a) === canonicalJson(b);
}
