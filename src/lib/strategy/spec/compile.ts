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
  StrategyAction,
  StrategyCondition,
  StrategyDefinition,
  Timeframe,
} from "../../types";
import { checkSelection } from "./registry";
import type { ConditionNode, RiskSpec, StopRule, StrategySpec, TargetRule } from "./types";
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
  node: Extract<ConditionNode, { kind: "rule" }>;
}

type Dnf = PlannedLeaf[][];

function toDnf(node: ConditionNode, path: string, diags: CompileDiagnostic[]): Dnf | null {
  switch (node.kind) {
    case "rule":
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
  path: "entry" | "exit",
  diags: CompileDiagnostic[],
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
      const problems = checkSelection(leaf.node.selection);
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
      if (problems.length) return;
      // Unique per expanded occurrence: the same leaf can appear in several groups.
      const condition = buildCondition(
        { ...leaf.node.selection, join: k === 0 ? (g === 0 ? "IF" : "OR") : "AND" },
        `${leaf.nodeId}#${g}`,
      );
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
      if (exec && context.id !== exec.id) {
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
  if (!spec.entry) {
    diagnostics.push({
      code: "NO_ENTRY",
      severity: "error",
      path: "entry",
      message: "Add at least one entry condition.",
    });
  }
  const entry = compileConditions(spec.entry, spec, "entry", diagnostics);
  const exit = compileConditions(spec.exit, spec, "exit", diagnostics);
  const ok =
    !diagnostics.some((d) => d.severity === "error") &&
    entry !== null &&
    exit !== null &&
    exec !== null;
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
    },
  };
}
