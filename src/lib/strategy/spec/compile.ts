/**
 * Compiler: canonical spec → the existing engine's strategy definition.
 *
 * Deterministic and pure. The output is the same `StrategyDefinition` / `StrategyRules`
 * shape the engine has always run (OR-separated AND groups of `StrategyCondition`), so
 * there is still exactly one engine. Two additions ride on the conditions as optional
 * JSON keys, the way `text` already does: `timeframe` (the higher-timeframe context a
 * condition is evaluated on) and `offset` (extra completed higher-timeframe bars back).
 *
 * The compiler never approximates:
 *  - nested all/any are expanded to OR-of-AND exactly (distribution), with a size bound;
 *  - `not` is removed only when it is a double negation; anything else is refused, because
 *    the engine has no negation and "not above" is not "below" (equality, NaN);
 *  - out-of-range parameters are refused, never clamped (buildCondition would clamp);
 *  - stops and targets are spelled in the exact forms the engine's exit parser reads, and
 *    a round-trip test proves each spelling parses back to the typed rule.
 */
import { buildCondition } from "../builderVocabulary";
import type {
  RiskRules,
  StagedWorkflowRules,
  StrategyAction,
  StrategyCondition,
  StrategyDefinition,
  Timeframe,
} from "../../types";
import { findPattern } from "./patterns";
import { checkSelection } from "./registry";
import type {
  ConditionNode,
  RiskSpec,
  StopRule,
  StrategySpec,
  TargetRule,
  WorkflowSpec,
} from "./types";
import { executionContext } from "./types";

export const MAX_DNF_GROUPS = 16;
export const MAX_GROUP_SIZE = 16;

export interface CompileDiagnostic {
  code: string;
  severity: "error" | "warning";
  path: string;
  message: string;
}

/** A leaf after compilation planning: the rule plus where it is evaluated. */
interface PlannedLeaf {
  nodeId: string;
  node: Extract<ConditionNode, { kind: "rule" } | { kind: "pattern" }>;
}

type Dnf = PlannedLeaf[][];

function toDnf(node: ConditionNode, path: string, diags: CompileDiagnostic[]): Dnf | null {
  switch (node.kind) {
    case "rule":
    case "pattern":
      return [[{ nodeId: node.id, node }]];
    case "text":
      diags.push({
        code: "TEXT_RULE",
        severity: "error",
        path: `${path}.${node.id}`,
        message: `"${node.text}" is a rule in words; it has no structured form the engine can test.`,
      });
      return null;
    case "not": {
      if (node.child.kind === "not") return toDnf(node.child.child, path, diags);
      diags.push({
        code: "NEGATION_UNSUPPORTED",
        severity: "error",
        path: `${path}.${node.id}`,
        message:
          'The engine has no NOT. Rewrite the rule positively (for example "below" instead of "not above" — note they differ when values are equal).',
      });
      return null;
    }
    case "any": {
      if (node.children.length === 0) {
        diags.push({
          code: "EMPTY_GROUP",
          severity: "error",
          path: `${path}.${node.id}`,
          message: "An ANY group has no conditions.",
        });
        return null;
      }
      const out: Dnf = [];
      for (const child of node.children) {
        const d = toDnf(child, path, diags);
        if (!d) return null;
        out.push(...d);
      }
      return out;
    }
    case "all": {
      if (node.children.length === 0) {
        diags.push({
          code: "EMPTY_GROUP",
          severity: "error",
          path: `${path}.${node.id}`,
          message: "An ALL group has no conditions.",
        });
        return null;
      }
      let acc: Dnf = [[]];
      for (const child of node.children) {
        const d = toDnf(child, path, diags);
        if (!d) return null;
        const next: Dnf = [];
        for (const a of acc) for (const b of d) next.push([...a, ...b]);
        acc = next;
        if (acc.length > MAX_DNF_GROUPS) {
          diags.push({
            code: "TOO_COMPLEX",
            severity: "error",
            path: `${path}.${node.id}`,
            message: `This logic expands to more than ${MAX_DNF_GROUPS} alternative groups; simplify it.`,
          });
          return null;
        }
      }
      return acc;
    }
  }
}

/** Expand a condition tree into the engine's OR-of-AND list, or report why it cannot be. */
export function compileConditions(
  root: ConditionNode | null,
  spec: StrategySpec,
  path: string,
  diags: CompileDiagnostic[],
  /**
   * Compile for one workflow stage: every leaf must read this context, and no timeframe tag
   * is written (the engine applies the stage's timeframe to all of the stage's rules).
   */
  stageContext?: string,
): StrategyCondition[] | null {
  if (!root) return [];
  const dnf = toDnf(root, path, diags);
  if (!dnf) return null;
  const exec = executionContext(spec);
  const out: StrategyCondition[] = [];
  let ok = true;
  dnf.forEach((group, g) => {
    if (group.length > MAX_GROUP_SIZE) {
      diags.push({
        code: "TOO_COMPLEX",
        severity: "error",
        path,
        message: `A group has more than ${MAX_GROUP_SIZE} conditions.`,
      });
      ok = false;
      return;
    }
    group.forEach((leaf, k) => {
      const problems =
        leaf.node.kind === "rule"
          ? checkSelection(leaf.node.selection)
          : findPattern(leaf.node.pattern)
            ? []
            : [
                {
                  code: "UNKNOWN_PATTERN",
                  message: `"${leaf.node.pattern}" is not an implemented, tested pattern.`,
                },
              ];
      for (const p of problems) {
        diags.push({
          code: p.code,
          severity: "error",
          path: `${path}.${leaf.nodeId}`,
          message: p.message,
        });
        ok = false;
      }
      const context = spec.contexts.find((c) => c.id === leaf.node.context);
      if (!context) {
        diags.push({
          code: "UNKNOWN_CONTEXT",
          severity: "error",
          path: `${path}.${leaf.nodeId}`,
          message: `The rule refers to timeframe context "${leaf.node.context}", which the strategy does not define.`,
        });
        ok = false;
        return;
      }
      if (stageContext !== undefined && context.id !== stageContext) {
        diags.push({
          code: "STAGE_CONTEXT",
          severity: "error",
          path: `${path}.${leaf.nodeId}`,
          message:
            "Every rule in a workflow stage reads that stage's timeframe; move this rule to the stage for its timeframe.",
        });
        ok = false;
        return;
      }
      if (problems.length) return;
      const join = k === 0 ? (g === 0 ? "IF" : "OR") : "AND";
      // Unique per expanded occurrence: the same leaf can appear in several groups.
      const condition: StrategyCondition | null =
        leaf.node.kind === "rule"
          ? buildCondition({ ...leaf.node.selection, join }, `${leaf.nodeId}#${g}`)
          : {
              id: `${leaf.nodeId}#${g}`,
              category: "structure",
              subject: findPattern(leaf.node.pattern)!.id,
              operator: "is_true",
              value: "",
              join,
            };
      if (!condition) {
        diags.push({
          code: "UNBUILDABLE",
          severity: "error",
          path: `${path}.${leaf.nodeId}`,
          message: "The rule could not be spelled for the engine.",
        });
        ok = false;
        return;
      }
      if (stageContext === undefined && exec && context.id !== exec.id) {
        condition.timeframe = context.timeframe;
        if (context.policy.mode === "confirmed" && context.policy.offset > 0)
          condition.offset = context.policy.offset;
      }
      out.push(condition);
    });
  });
  return ok ? out : null;
}

const num = (n: number) => String(Number(n.toFixed(6)));

export function spellStop(stop: StopRule): string {
  switch (stop.kind) {
    case "atr":
      return `${num(stop.multiple)}x ATR(${stop.period})`;
    case "pips":
      return `${num(stop.pips)} pips`;
    case "percent":
      return `${num(stop.pct)}%`;
    case "swing":
      return `swing point, ${stop.lookback} bars`;
  }
}

export function spellTarget(target: TargetRule): string {
  switch (target.kind) {
    case "r":
      return `${num(target.multiple)}R`;
    case "pips":
      return `${num(target.pips)} pips`;
    case "percent":
      return `${num(target.pct)}%`;
  }
}

/** The engine's RiskRules for a spec. Unspecified stop/target stay empty (engine notes its default). */
export function compileRisk(risk: RiskSpec, fallbackRiskPct: number): RiskRules {
  const extras = ["Fixed fractional risk"];
  if (risk.breakEvenAtR !== null) extras.push(`break even at ${num(risk.breakEvenAtR)}R`);
  if (risk.trailAtr !== null) extras.push(`trail ${num(risk.trailAtr)}x ATR`);
  return {
    riskPerTradePct: risk.riskPerTradePct ?? fallbackRiskPct,
    maxConcurrentPositions: risk.maxConcurrentPositions,
    maxDailyLossPct: risk.maxDailyLossPct ?? 0,
    stopLoss: risk.stop ? spellStop(risk.stop) : "",
    takeProfit: risk.target ? spellTarget(risk.target) : "",
    positionSizing: extras.join("; "),
    ...(risk.maxBarsInTrade !== null ? { maxBarsInTrade: risk.maxBarsInTrade } : {}),
    ...(risk.flatAtUtcDayEnd ? { flatAtUtcDayEnd: true } : {}),
  };
}

export interface CompileResult {
  ok: boolean;
  definition: StrategyDefinition | null;
  diagnostics: CompileDiagnostic[];
}

/**
 * Compile a spec into the engine definition. Refuses (ok=false) on any error; warnings
 * do not block. The definition carries no information the spec does not.
 */
export function compileSpec(spec: StrategySpec, fallbackRiskPct = 1): CompileResult {
  const diagnostics: CompileDiagnostic[] = [];
  const exec = executionContext(spec);
  if (!exec) {
    diagnostics.push({
      code: "NO_EXECUTION_TIMEFRAME",
      severity: "error",
      path: "contexts",
      message: "Choose the execution timeframe.",
    });
  }
  if (spec.direction === null) {
    diagnostics.push({
      code: "NO_DIRECTION",
      severity: "error",
      path: "direction",
      message: "Choose whether the strategy trades long or short.",
    });
  }
  const staged = spec.workflow ?? null;
  if (staged && spec.entry) {
    diagnostics.push({
      code: "FLAT_AND_STAGED",
      severity: "error",
      path: "entry",
      message:
        "A staged strategy takes its entries from the workflow; remove the flat entry rules or the workflow.",
    });
  }
  if (!spec.entry && !staged) {
    diagnostics.push({
      code: "NO_ENTRY",
      severity: "error",
      path: "entry",
      message: "Add at least one entry condition.",
    });
  }
  const workflow = staged ? compileWorkflowSpec(staged, spec, diagnostics) : null;
  const entry = staged
    ? workflow
      ? compileConditions(staged.entry.condition, spec, "workflow.entry", [])
      : null
    : compileConditions(spec.entry, spec, "entry", diagnostics);
  const exit = compileConditions(spec.exit, spec, "exit", diagnostics);
  const ok =
    !diagnostics.some((d) => d.severity === "error") &&
    entry !== null &&
    exit !== null &&
    exec !== null &&
    (!staged || workflow !== null);
  if (!ok || !exec || !entry || !exit) return { ok: false, definition: null, diagnostics };
  const actions: StrategyAction[] = [
    {
      id: "spec-entry",
      kind: "entry",
      label: spec.direction === "short" ? "Enter short" : "Enter long",
      detail: "Fill at the next bar's open after the signal bar closes",
    },
  ];
  return {
    ok: true,
    diagnostics,
    definition: {
      name: spec.name,
      description: spec.description,
      market: spec.market,
      instruments: [...spec.instruments],
      timeframe: exec.timeframe as Timeframe,
      sessions: [...spec.sessions],
      entryConditions: entry,
      exitConditions: exit,
      actions,
      risk: compileRisk(spec.risk, fallbackRiskPct),
      ...(workflow ? { workflow } : {}),
    },
  };
}

/** Diagnostic codes for workflow decisions the trader has not made yet (asked, never defaulted). */
export const WORKFLOW_UNSTATED_CODES = [
  "WORKFLOW_SETUP_RULE",
  "WORKFLOW_CONFIRMATION",
  "WORKFLOW_CONFLUENCE",
  "WORKFLOW_ENTRY_RULE",
  "WORKFLOW_INVALIDATION",
  "WORKFLOW_EXPIRY",
] as const;

/**
 * The staged workflow in engine form. Each stage is compiled on its own context with no
 * timeframe tags; the engine applies the stage timeframe. Any open decision is an error
 * here, so an incomplete workflow can never reach the engine with a guessed value.
 */
export function compileWorkflowSpec(
  wf: WorkflowSpec,
  spec: StrategySpec,
  diags: CompileDiagnostic[],
): StagedWorkflowRules | null {
  const start = diags.length;
  const err = (code: string, path: string, message: string) =>
    diags.push({ code, severity: "error", path, message });
  const tfOf = (contextId: string, path: string): Timeframe | null => {
    const ctx = spec.contexts.find((c) => c.id === contextId);
    if (!ctx) {
      err(
        "UNKNOWN_CONTEXT",
        path,
        `The stage refers to timeframe context "${contextId}", which the strategy does not define.`,
      );
      return null;
    }
    return ctx.timeframe;
  };
  const stage = (
    node: ConditionNode | null,
    contextId: string,
    path: string,
    code: string,
    ask: string,
  ) => {
    if (!node) {
      err(code, path, ask);
      return null;
    }
    const out = compileConditions(node, spec, path, diags, contextId);
    return out && out.length ? out : null;
  };

  if (spec.direction === null)
    err("NO_DIRECTION", "direction", "Choose whether the setup is long or short.");
  const setupTf = tfOf(wf.setup.context, "workflow.setup");
  const setupRules = stage(
    wf.setup.condition,
    wf.setup.context,
    "workflow.setup",
    "WORKFLOW_SETUP_RULE",
    "Which pattern or rule defines the setup on the higher timeframe?",
  );
  let confirmation: StagedWorkflowRules["setup"]["confirmation"] | null = null;
  const conf = wf.setup.confirmation;
  if (!conf) {
    err(
      "WORKFLOW_CONFIRMATION",
      "workflow.setup.confirmation",
      "When is the setup confirmed: at the close of the setup bar, or only after a confirmation rule holds on a later bar (and within how many bars)?",
    );
  } else if (conf.mode === "on-close") {
    confirmation = { mode: "on-close" };
  } else {
    const rules = stage(
      conf.condition,
      wf.setup.context,
      "workflow.setup.confirmation",
      "WORKFLOW_CONFIRMATION",
      "Which rule confirms the setup?",
    );
    if (conf.withinBars === null)
      err(
        "WORKFLOW_CONFIRMATION",
        "workflow.setup.confirmation.withinBars",
        "Within how many setup-timeframe bars must the confirmation happen?",
      );
    else if (!(Number.isInteger(conf.withinBars) && conf.withinBars >= 1 && conf.withinBars <= 500))
      err(
        "WORKFLOW_RANGE",
        "workflow.setup.confirmation.withinBars",
        "The confirmation window must be a whole number of bars from 1 to 500.",
      );
    if (rules && conf.withinBars !== null)
      confirmation = { mode: "next-bars", conditions: rules, withinBars: conf.withinBars };
  }

  const items: StagedWorkflowRules["confluence"]["items"] = [];
  const c = wf.confluence;
  if (!c.none) {
    if (!c.items.length)
      err(
        "WORKFLOW_CONFLUENCE",
        "workflow.confluence",
        "Which lower-timeframe confluence must appear after the setup is confirmed? (Or choose no confluence stage.)",
      );
    if (c.items.length && c.mode === null)
      err(
        "WORKFLOW_CONFLUENCE",
        "workflow.confluence.mode",
        "Must all confluence rules appear, any one of them, or a minimum number?",
      );
    if (
      c.mode === "min-count" &&
      !(
        c.minCount !== null &&
        Number.isInteger(c.minCount) &&
        c.minCount >= 1 &&
        c.minCount <= c.items.length
      )
    ) {
      err(
        "WORKFLOW_RANGE",
        "workflow.confluence.minCount",
        `The minimum count must be between 1 and ${c.items.length}.`,
      );
    }
    c.items.forEach((item, k) => {
      const tf = tfOf(item.context, `workflow.confluence.${item.id}`);
      const rules = stage(
        item.condition,
        item.context,
        `workflow.confluence.${item.id}`,
        "WORKFLOW_CONFLUENCE",
        `What exactly is confluence ${k + 1} ("${item.label}")?`,
      );
      if (tf && rules)
        items.push({ id: item.id, label: item.label, timeframe: tf, conditions: rules });
    });
  } else if (c.items.length) {
    err(
      "WORKFLOW_CONFLUENCE",
      "workflow.confluence",
      "Confluence is set to none but rules are listed.",
    );
  }

  const entryTf = tfOf(wf.entry.context, "workflow.entry");
  const entryRules = stage(
    wf.entry.condition,
    wf.entry.context,
    "workflow.entry",
    "WORKFLOW_ENTRY_RULE",
    "What exactly triggers the entry on the entry timeframe once confluence is confirmed?",
  );

  let invalidation: StagedWorkflowRules["invalidation"] | null = null;
  const inv = wf.invalidation;
  if (!inv) {
    err(
      "WORKFLOW_INVALIDATION",
      "workflow.invalidation",
      "What invalidates the setup: price closing (or trading) beyond the setup bar's extreme, an opposite pattern, or nothing?",
    );
  } else if (inv.none) {
    if (inv.price || inv.rule)
      err(
        "WORKFLOW_INVALIDATION",
        "workflow.invalidation",
        "Invalidation is set to none but a rule is listed.",
      );
    else invalidation = { price: null, conditions: null };
  } else if (!inv.price && !inv.rule) {
    err(
      "WORKFLOW_INVALIDATION",
      "workflow.invalidation",
      "Add an invalidation rule or choose none.",
    );
  } else {
    let ruleOut: StagedWorkflowRules["invalidation"]["conditions"] = null;
    if (inv.rule) {
      const tf = tfOf(inv.rule.context, "workflow.invalidation.rule");
      const rules = stage(
        inv.rule.condition,
        inv.rule.context,
        "workflow.invalidation.rule",
        "WORKFLOW_INVALIDATION",
        "Which rule invalidates the setup?",
      );
      if (tf && rules) ruleOut = { timeframe: tf, conditions: rules };
    }
    invalidation = { price: inv.price ? { basis: inv.price.basis } : null, conditions: ruleOut };
  }

  let expiry: StagedWorkflowRules["expiry"] | null = null;
  const ex = wf.expiry;
  if (!ex) {
    err(
      "WORKFLOW_EXPIRY",
      "workflow.expiry",
      "How long does a confirmed setup stay valid: how many bars, on which timeframe? (Or should it never expire?)",
    );
  } else if (ex.kind === "none") {
    expiry = { kind: "none" };
  } else {
    const tf = tfOf(ex.context, "workflow.expiry");
    if (ex.bars === null)
      err("WORKFLOW_EXPIRY", "workflow.expiry.bars", "How many bars does the setup stay valid?");
    else if (!(Number.isInteger(ex.bars) && ex.bars >= 1 && ex.bars <= 1000))
      err(
        "WORKFLOW_RANGE",
        "workflow.expiry.bars",
        "The expiry must be a whole number of bars from 1 to 1000.",
      );
    if (tf && ex.bars !== null) expiry = { kind: "bars", timeframe: tf, bars: ex.bars };
  }

  if (diags.slice(start).some((d) => d.severity === "error")) return null;
  if (
    !setupTf ||
    !setupRules ||
    !confirmation ||
    !entryTf ||
    !entryRules ||
    !invalidation ||
    !expiry ||
    !spec.direction
  )
    return null;
  return {
    setup: {
      label: wf.setup.label,
      timeframe: setupTf,
      direction: spec.direction,
      conditions: setupRules,
      confirmation,
    },
    confluence: {
      mode: c.none ? "all" : (c.mode ?? "all"),
      minCount: c.mode === "min-count" ? c.minCount : null,
      ordered: c.ordered,
      items,
    },
    entry: { label: wf.entry.label, timeframe: entryTf, conditions: entryRules },
    invalidation,
    expiry,
  };
}
