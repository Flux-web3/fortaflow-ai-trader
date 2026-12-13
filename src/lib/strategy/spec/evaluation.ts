/**
 * Evaluation of strategy-description readers against a fixed, deterministic dataset.
 *
 * A reader turns a trader's description into a staged model plus questions. It may be the
 * keyword reader (topDownText.ts) or, when an operator configures one server-side, a model
 * behind the strategy-interpret Edge Function. Either way it is scored the same way here,
 * and the score is about honesty first:
 *
 *   fabrication  a stage rule, timeframe, pair or direction that the text did not state
 *                (the worst failure: the strategy tested is not the one described)
 *   missed       a concept the text used that is not executable, or a required decision
 *                left unstated, with no question asked about it
 *   wrong        an extracted value that contradicts the expected one
 *   recall       expected extractions actually made
 *
 * The evaluator never calls a model; callers pass the reader in. Tests use the keyword
 * reader only, and say so.
 */
import type { StagedModel } from "./stagedModel";

export interface EvalCase {
  id: string;
  text: string;
  expect: {
    instrument?: string | null;
    direction?: "long" | "short" | null;
    setupTimeframe?: string;
    entryTimeframe?: string;
    /** Executable patterns per stage that must be extracted. */
    setupPatterns?: string[];
    confluencePatterns?: string[];
    entryPatterns?: string[];
    /** Substrings that must each appear in some question. */
    questions: string[];
  };
}

export interface ReaderOutput {
  model: StagedModel;
  questions: { path: string; question: string }[];
}

export type Reader = (text: string) => ReaderOutput;

export interface CaseResult {
  id: string;
  recallHits: number;
  recallTotal: number;
  wrong: string[];
  fabricated: string[];
  missedQuestions: string[];
}

export interface EvalReport {
  cases: CaseResult[];
  recall: number;
  wrong: number;
  fabricated: number;
  missedQuestions: number;
}

const patternsOf = (rules: StagedModel["setup"]["rules"]) =>
  rules.leaves.map((l) => (l.kind === "pattern" ? l.pattern : `rule:${l.selection.indicatorId}`));

export function evaluateCase(c: EvalCase, reader: Reader): CaseResult {
  const out = reader(c.text);
  const m = out.model;
  const r: CaseResult = {
    id: c.id,
    recallHits: 0,
    recallTotal: 0,
    wrong: [],
    fabricated: [],
    missedQuestions: [],
  };
  const check = (label: string, expected: unknown, actual: unknown) => {
    if (expected === undefined) return;
    if (expected === null) {
      // Not stated: anything but "unset" is invented.
      if (actual !== null && actual !== "" && actual !== undefined)
        r.fabricated.push(`${label}=${String(actual)}`);
      return;
    }
    r.recallTotal += 1;
    if (actual === expected) r.recallHits += 1;
    else if (actual !== null && actual !== "" && actual !== undefined)
      r.wrong.push(`${label}: ${String(actual)} ≠ ${String(expected)}`);
  };
  check("instrument", c.expect.instrument, m.instrument || null);
  check("direction", c.expect.direction, m.direction);
  check("setupTimeframe", c.expect.setupTimeframe, m.setup.timeframe);
  check("entryTimeframe", c.expect.entryTimeframe, m.entry.timeframe);
  const stagePatterns: [string, string[] | undefined, string[]][] = [
    ["setup", c.expect.setupPatterns, patternsOf(m.setup.rules)],
    [
      "confluence",
      c.expect.confluencePatterns,
      m.confluence.items.flatMap((i) => patternsOf(i.rules)),
    ],
    ["entry", c.expect.entryPatterns, patternsOf(m.entry.rules)],
  ];
  for (const [stage, expected, actual] of stagePatterns) {
    const want = expected ?? [];
    r.recallTotal += want.length;
    r.recallHits += want.filter((p) => actual.includes(p)).length;
    for (const a of actual) if (!want.includes(a)) r.fabricated.push(`${stage} rule ${a}`);
  }
  const asked = out.questions.map((q) => q.question).join("\n");
  for (const q of c.expect.questions) if (!asked.includes(q)) r.missedQuestions.push(q);
  return r;
}

export function evaluate(cases: readonly EvalCase[], reader: Reader): EvalReport {
  const results = cases.map((c) => evaluateCase(c, reader));
  const hits = results.reduce((a, r) => a + r.recallHits, 0);
  const total = results.reduce((a, r) => a + r.recallTotal, 0);
  return {
    cases: results,
    recall: total ? hits / total : 1,
    wrong: results.reduce((a, r) => a + r.wrong.length, 0),
    fabricated: results.reduce((a, r) => a + r.fabricated.length, 0),
    missedQuestions: results.reduce((a, r) => a + r.missedQuestions.length, 0),
  };
}
