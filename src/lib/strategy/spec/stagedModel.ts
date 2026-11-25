/**
 * The staged (top-down) builder's editing model, and its exact mapping to and from the
 * canonical spec.
 *
 * The UI edits stages by timeframe; the spec stores timeframe contexts and stage
 * references to them. Keeping that bookkeeping here, as pure functions, means the visual
 * builder, the text reader and saved strategies all produce the same spec for the same
 * staged strategy (AC-002.25), and the mapping is tested once.
 *
 * Execution timeframe = the entry trigger's timeframe (the lowest stage): every other
 * stage is a completed-bar context aggregated from it.
 */
import type { Timeframe } from "../../types";
import type { ConditionNode, RiskSpec, RuleSelection, StrategySpec, WorkflowSpec } from "./types";
import { emptyRisk, emptySpec, EXECUTION_CONTEXT_ID } from "./types";

export type StagedLeaf =
  { kind: "pattern"; pattern: string } | { kind: "rule"; selection: RuleSelection };

/** One stage's rules: leaves joined by ALL or ANY. Empty = not defined yet. */
export interface StagedRules {
  join: "all" | "any";
  leaves: StagedLeaf[];
}

export interface StagedModel {
  name: string;
  description: string;
  instrument: string;
  direction: "long" | "short" | null;
  setup: {
    timeframe: Timeframe;
    rules: StagedRules;
    confirmation:
      | { mode: "on-close" }
      | { mode: "next-bars"; rules: StagedRules; withinBars: number | null }
      | null;
  };
  confluence: {
    none: boolean;
    mode: "all" | "any" | "min-count" | null;
    minCount: number | null;
    ordered: boolean;
    items: { id: string; label: string; timeframe: Timeframe; rules: StagedRules }[];
  };
  entry: { timeframe: Timeframe; rules: StagedRules };
  invalidation:
    | { none: true }
    | {
        none: false;
        price: "close" | "wick" | null;
        rule: { timeframe: Timeframe; rules: StagedRules } | null;
      }
    | null;
  expiry: { kind: "bars"; timeframe: Timeframe; bars: number | null } | { kind: "none" } | null;
  risk: RiskSpec;
  /** Open questions carried from the text reader (or Pine) until answered. */
  questions: { path: string; question: string }[];
}

const emptyRules = (): StagedRules => ({ join: "all", leaves: [] });

export function emptyStaged(setup: Timeframe = "H1", entry: Timeframe = "M5"): StagedModel {
  return {
    name: "",
    description: "",
    instrument: "",
    direction: null,
    setup: { timeframe: setup, rules: emptyRules(), confirmation: null },
    confluence: { none: false, mode: null, minCount: null, ordered: false, items: [] },
    entry: { timeframe: entry, rules: emptyRules() },
    invalidation: null,
    expiry: null,
    risk: emptyRisk(),
    questions: [],
  };
}

const ctxIdFor = (tf: Timeframe, exec: Timeframe) =>
  tf === exec ? EXECUTION_CONTEXT_ID : `tf-${tf.toLowerCase()}`;

function nodeOf(rules: StagedRules, context: string, prefix: string): ConditionNode | null {
  const leaves: ConditionNode[] = rules.leaves.map((leaf, i) =>
    leaf.kind === "pattern"
      ? { kind: "pattern", id: `${prefix}-${i}`, pattern: leaf.pattern, context }
      : { kind: "rule", id: `${prefix}-${i}`, selection: leaf.selection, context },
  );
  if (leaves.length === 0) return null;
  if (leaves.length === 1) return leaves[0]!;
  return { kind: rules.join, id: `${prefix}-g`, children: leaves };
}

/** The canonical spec for a staged model. Deterministic: same model, same spec. */
export function specFromStaged(
  model: StagedModel,
  method: StrategySpec["creation"]["method"] = "visual",
): StrategySpec {
  const exec = model.entry.timeframe;
  const spec = emptySpec(method, exec);
  spec.name = model.name;
  spec.description = model.description;
  spec.instruments = model.instrument.trim() ? [model.instrument.trim()] : [];
  spec.direction = model.direction;
  spec.risk = { ...model.risk };
  const used = new Set<Timeframe>();
  const ctx = (tf: Timeframe) => {
    if (tf !== exec) used.add(tf);
    return ctxIdFor(tf, exec);
  };
  const setupCtx = ctx(model.setup.timeframe);
  const conf = model.setup.confirmation;
  const wf: WorkflowSpec = {
    instrument: null,
    setup: {
      label: "Setup",
      context: setupCtx,
      condition: nodeOf(model.setup.rules, setupCtx, "setup"),
      confirmation:
        conf === null
          ? null
          : conf.mode === "on-close"
            ? { mode: "on-close" }
            : {
                mode: "next-bars",
                condition: nodeOf(conf.rules, setupCtx, "confirm"),
                withinBars: conf.withinBars,
              },
    },
    confluence: {
      none: model.confluence.none,
      mode: model.confluence.mode,
      minCount: model.confluence.minCount,
      ordered: model.confluence.ordered,
      items: model.confluence.items.map((item) => {
        const c = ctx(item.timeframe);
        return {
          id: item.id,
          label: item.label,
          context: c,
          condition: nodeOf(item.rules, c, `cf-${item.id}`),
        };
      }),
    },
    entry: {
      label: "Entry trigger",
      context: ctx(exec),
      condition: nodeOf(model.entry.rules, ctx(exec), "entry"),
    },
    invalidation:
      model.invalidation === null
        ? null
        : model.invalidation.none
          ? { none: true, price: null, rule: null }
          : {
              none: false,
              price: model.invalidation.price ? { basis: model.invalidation.price } : null,
              rule: model.invalidation.rule
                ? {
                    context: ctx(model.invalidation.rule.timeframe),
                    condition: nodeOf(
                      model.invalidation.rule.rules,
                      ctx(model.invalidation.rule.timeframe),
                      "inv",
                    ),
                  }
                : null,
            },
    expiry:
      model.expiry === null
        ? null
        : model.expiry.kind === "none"
          ? { kind: "none" }
          : { kind: "bars", context: ctx(model.expiry.timeframe), bars: model.expiry.bars },
  };
  spec.workflow = wf;
  for (const tf of [...used].sort()) {
    spec.contexts.push({
      id: ctxIdFor(tf, exec),
      timeframe: tf,
      role: tf === model.setup.timeframe ? "signal" : "confirmation",
      policy: { mode: "confirmed", offset: 0 },
      source: "aggregate-from-execution",
    });
  }
  spec.unresolved = openQuestions(model).map((q) => ({ ...q }));
  return spec;
}

/**
 * Questions still open. A question about a field the trader has since filled in is
 * answered by that field; concept questions ("what do you mean by a demand area?") stay
 * until the trader marks them answered, because no field can answer them.
 */
export function openQuestions(model: StagedModel): StagedModel["questions"] {
  const answered: Record<string, boolean> = {
    instruments: model.instrument.trim() !== "",
    direction: model.direction !== null,
    "workflow.invalidation": model.invalidation !== null,
    "workflow.expiry": model.expiry !== null,
    "workflow.confluence.mode": model.confluence.mode !== null,
  };
  return model.questions.filter((q) => !answered[q.path]);
}

function rulesOf(node: ConditionNode | null): StagedRules | null {
  if (!node) return { join: "all", leaves: [] };
  const leafOf = (n: ConditionNode): StagedLeaf | null =>
    n.kind === "pattern"
      ? { kind: "pattern", pattern: n.pattern }
      : n.kind === "rule"
        ? { kind: "rule", selection: n.selection }
        : null;
  if (node.kind === "all" || node.kind === "any") {
    const leaves = node.children.map(leafOf);
    return leaves.every((l) => l !== null)
      ? { join: node.kind, leaves: leaves as StagedLeaf[] }
      : null;
  }
  const one = leafOf(node);
  return one ? { join: "all", leaves: [one] } : null;
}

/**
 * The staged model for a spec, or null when the spec holds logic this editor cannot show
 * faithfully (nested groups, negation, text leaves). A null is a refusal to edit, never a
 * lossy conversion: the strategy is still shown and runs as stored.
 */
export function stagedFromSpec(spec: StrategySpec): StagedModel | null {
  const wf = spec.workflow;
  const exec = spec.contexts.find((c) => c.role === "execution");
  if (!wf || !exec) return null;
  const tf = (id: string): Timeframe | null =>
    spec.contexts.find((c) => c.id === id)?.timeframe ?? null;
  const setupTf = tf(wf.setup.context);
  const setupRules = rulesOf(wf.setup.condition);
  const entryRules = rulesOf(wf.entry.condition);
  if (!setupTf || !setupRules || !entryRules || tf(wf.entry.context) !== exec.timeframe)
    return null;
  const m = emptyStaged(setupTf, exec.timeframe);
  m.name = spec.name;
  m.description = spec.description;
  m.instrument = spec.instruments[0] ?? "";
  m.direction = spec.direction;
  m.risk = { ...spec.risk };
  m.setup.rules = setupRules;
  m.entry.rules = entryRules;
  const conf = wf.setup.confirmation;
  if (conf?.mode === "on-close") m.setup.confirmation = { mode: "on-close" };
  else if (conf?.mode === "next-bars") {
    const r = rulesOf(conf.condition);
    if (!r) return null;
    m.setup.confirmation = { mode: "next-bars", rules: r, withinBars: conf.withinBars };
  }
  m.confluence = {
    none: wf.confluence.none,
    mode: wf.confluence.mode,
    minCount: wf.confluence.minCount,
    ordered: wf.confluence.ordered,
    items: [],
  };
  for (const item of wf.confluence.items) {
    const t = tf(item.context);
    const r = rulesOf(item.condition);
    if (!t || !r) return null;
    m.confluence.items.push({ id: item.id, label: item.label, timeframe: t, rules: r });
  }
  const inv = wf.invalidation;
  if (inv === null) m.invalidation = null;
  else if (inv.none) m.invalidation = { none: true };
  else {
    let rule: { timeframe: Timeframe; rules: StagedRules } | null = null;
    if (inv.rule) {
      const t = tf(inv.rule.context);
      const r = rulesOf(inv.rule.condition);
      if (!t || !r) return null;
      rule = { timeframe: t, rules: r };
    }
    m.invalidation = { none: false, price: inv.price?.basis ?? null, rule };
  }
  const ex = wf.expiry;
  if (ex === null) m.expiry = null;
  else if (ex.kind === "none") m.expiry = { kind: "none" };
  else {
    const t = tf(ex.context);
    if (!t) return null;
    m.expiry = { kind: "bars", timeframe: t, bars: ex.bars };
  }
  m.questions = spec.unresolved.map((q) => ({ ...q }));
  return m;
}
