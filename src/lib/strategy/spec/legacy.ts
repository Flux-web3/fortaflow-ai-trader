/**
 * Legacy adapter: a stored `StrategyDefinition` (every strategy saved before V1) → spec.
 *
 * Lossless where the definition is catalogue-built, honest where it is not:
 *  - each condition is recovered through `parseSelection` (the vocabulary's exact-spelling
 *    reverse lookup); a condition it cannot recover becomes a `text` leaf carrying the
 *    condition's own words, so it is shown and reported, never dropped or guessed;
 *  - the IF/AND/OR list becomes any-of-all groups, exactly the grouping the engine applies;
 *  - direction is read by the engine's own `declaredDirection`, stops and targets by the
 *    engine's own `buildExitPlan`; a stop or target the engine would replace with its
 *    default is left unspecified (null) and listed as unresolved, not filled in.
 */
import { declaredDirection } from "../../backtest/engine";
import { buildExitPlan } from "../../backtest/exits";
import { parseSelection } from "../builderVocabulary";
import type {
  StagedWorkflowRules,
  StrategyCondition,
  StrategyDefinition,
  Timeframe,
} from "../../types";
import { findPattern } from "./patterns";
import type { ConditionNode, StrategySpec, TimeframeContext, WorkflowSpec } from "./types";
import { emptySpec, EXECUTION_CONTEXT_ID } from "./types";

function contextIdFor(tf: string): string {
  return `ctx-${tf.toLowerCase()}`;
}

function groupsOf(conditions: StrategyCondition[]): StrategyCondition[][] {
  const groups: StrategyCondition[][] = [];
  for (const c of conditions) {
    if (groups.length === 0 || c.join === "OR") groups.push([]);
    groups[groups.length - 1]!.push(c);
  }
  return groups;
}

function treeOf(
  conditions: StrategyCondition[],
  prefix: string,
  contexts: Map<string, TimeframeContext>,
  /** For a workflow stage: every leaf reads this context (stage rules carry no tag). */
  forcedContext?: string,
): ConditionNode | null {
  if (conditions.length === 0) return null;
  const leaf = (c: StrategyCondition): ConditionNode => {
    const pattern =
      c.text === undefined &&
      c.operator === "is_true" &&
      (c.category === "structure" || c.category === "confirmation") &&
      !c.timeframe &&
      c.value.trim() === ""
        ? findPattern(c.subject)
        : undefined;
    if (pattern)
      return {
        kind: "pattern",
        id: c.id,
        pattern: pattern.id,
        context: forcedContext ?? EXECUTION_CONTEXT_ID,
      };
    const selection = c.text === undefined ? parseSelection(c) : null;
    if (!selection) {
      const words =
        c.text?.trim() || `${c.subject} ${c.operator.replace(/_/g, " ")} ${c.value}`.trim();
      return { kind: "text", id: c.id, text: words };
    }
    const { join: _join, ...rule } = selection;
    let context = forcedContext ?? EXECUTION_CONTEXT_ID;
    if (!forcedContext && c.timeframe) {
      const id = contextIdFor(c.timeframe) + (c.offset ? `-o${c.offset}` : "");
      if (!contexts.has(id)) {
        contexts.set(id, {
          id,
          timeframe: c.timeframe,
          role: "confirmation",
          policy: { mode: "confirmed", offset: c.offset ?? 0 },
          source: "aggregate-from-execution",
        });
      }
      context = id;
    }
    return { kind: "rule", id: c.id, selection: rule, context };
  };
  const groups = groupsOf(conditions).map((g, i): ConditionNode =>
    g.length === 1 ? leaf(g[0]!) : { kind: "all", id: `${prefix}-g${i}`, children: g.map(leaf) },
  );
  return groups.length === 1 ? groups[0]! : { kind: "any", id: `${prefix}-any`, children: groups };
}

export function specFromDefinition(def: StrategyDefinition): StrategySpec {
  const spec = emptySpec("legacy", def.timeframe);
  spec.name = def.name;
  spec.description = def.description;
  spec.market = def.market;
  spec.instruments = [...def.instruments];
  spec.sessions = [...def.sessions];
  const dir = declaredDirection({ ...def });
  spec.direction = dir === 1 ? "long" : dir === -1 ? "short" : null;
  if (spec.direction === null) {
    spec.unresolved.push({
      path: "direction",
      question: "Does this strategy trade long or short?",
    });
  }
  const extra = new Map<string, TimeframeContext>();
  if (def.workflow) {
    // Entries come from the workflow; the flat list on a staged definition is display only.
    spec.direction = def.workflow.setup.direction;
    spec.workflow = workflowFromRules(def.workflow, def.timeframe, extra);
    spec.exit = treeOf(def.exitConditions, "exit", extra);
    spec.contexts.push(...extra.values());
    return finishRisk(spec, def);
  }
  spec.entry = treeOf(def.entryConditions, "entry", extra);
  spec.exit = treeOf(def.exitConditions, "exit", extra);
  spec.contexts.push(...extra.values());
  return finishRisk(spec, def);
}

/** The stage context for a timeframe: the execution context, or one shared per timeframe. */
function stageContext(
  tf: Timeframe,
  execTf: Timeframe,
  contexts: Map<string, TimeframeContext>,
): string {
  if (tf === execTf) return EXECUTION_CONTEXT_ID;
  const id = contextIdFor(tf);
  if (!contexts.has(id)) {
    contexts.set(id, {
      id,
      timeframe: tf,
      role: "signal",
      policy: { mode: "confirmed", offset: 0 },
      source: "aggregate-from-execution",
    });
  }
  return id;
}

function workflowFromRules(
  wf: StagedWorkflowRules,
  execTf: Timeframe,
  contexts: Map<string, TimeframeContext>,
): WorkflowSpec {
  const ctx = (tf: Timeframe) => stageContext(tf, execTf, contexts);
  const setupCtx = ctx(wf.setup.timeframe);
  const confirmation: WorkflowSpec["setup"]["confirmation"] =
    wf.setup.confirmation.mode === "on-close"
      ? { mode: "on-close" }
      : {
          mode: "next-bars",
          condition: treeOf(wf.setup.confirmation.conditions, "wf-confirm", contexts, setupCtx),
          withinBars: wf.setup.confirmation.withinBars,
        };
  const invRule = wf.invalidation.conditions;
  return {
    instrument: null,
    setup: {
      label: wf.setup.label,
      context: setupCtx,
      condition: treeOf(wf.setup.conditions, "wf-setup", contexts, setupCtx),
      confirmation,
    },
    confluence: {
      none: wf.confluence.items.length === 0,
      mode: wf.confluence.items.length ? wf.confluence.mode : null,
      minCount: wf.confluence.minCount,
      ordered: wf.confluence.ordered,
      items: wf.confluence.items.map((item) => {
        const c = ctx(item.timeframe);
        return {
          id: item.id,
          label: item.label,
          context: c,
          condition: treeOf(item.conditions, `wf-${item.id}`, contexts, c),
        };
      }),
    },
    entry: {
      label: wf.entry.label,
      context: ctx(wf.entry.timeframe),
      condition: treeOf(wf.entry.conditions, "wf-entry", contexts, ctx(wf.entry.timeframe)),
    },
    invalidation: {
      none: !wf.invalidation.price && !invRule,
      price: wf.invalidation.price ? { ...wf.invalidation.price } : null,
      rule: invRule
        ? {
            context: ctx(invRule.timeframe),
            condition: treeOf(
              invRule.conditions,
              "wf-invalidation",
              contexts,
              ctx(invRule.timeframe),
            ),
          }
        : null,
    },
    expiry:
      wf.expiry.kind === "none"
        ? { kind: "none" }
        : { kind: "bars", context: ctx(wf.expiry.timeframe), bars: wf.expiry.bars },
  };
}

function finishRisk(spec: StrategySpec, def: StrategyDefinition): StrategySpec {
  const plan = buildExitPlan(def.risk);
  const unread = (n: string) => /could not be read/.test(n);
  const stopText = def.risk.stopLoss?.trim() ?? "";
  const targetText = def.risk.takeProfit?.trim() ?? "";
  const stopUnread = plan.notes.some((n) => unread(n) && n.includes("stop rule"));
  const targetUnread = plan.notes.some((n) => unread(n) && n.includes("take-profit"));
  spec.risk = {
    riskPerTradePct: Number.isFinite(def.risk.riskPerTradePct) ? def.risk.riskPerTradePct : null,
    stop: stopText && !stopUnread ? plan.stop : null,
    target: targetText && !targetUnread ? plan.target : null,
    breakEvenAtR: plan.breakEvenAtR,
    trailAtr: plan.trailAtr,
    maxBarsInTrade: plan.maxBars,
    flatAtUtcDayEnd: plan.exitAtDayEnd,
    maxConcurrentPositions: def.risk.maxConcurrentPositions || 1,
    maxDailyLossPct: def.risk.maxDailyLossPct ? def.risk.maxDailyLossPct : null,
  };
  if (!spec.risk.stop) {
    spec.unresolved.push({
      path: "risk.stop",
      question: stopText
        ? `The stop "${stopText}" is not a measurable rule. What should it be?`
        : "What is the stop-loss rule?",
    });
  }
  if (!spec.risk.target) {
    spec.unresolved.push({
      path: "risk.target",
      question: targetText
        ? `The target "${targetText}" is not a measurable rule. What should it be?`
        : "What is the take-profit rule?",
    });
  }
  spec.origins["definition"] = {
    origin: "derived",
    detail: "Read from a strategy saved before Strategy Builder V1.",
  };
  return spec;
}
