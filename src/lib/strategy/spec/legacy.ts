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
import type { StrategyCondition, StrategyDefinition } from "../../types";
import type { ConditionNode, StrategySpec, TimeframeContext } from "./types";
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
): ConditionNode | null {
  if (conditions.length === 0) return null;
  const leaf = (c: StrategyCondition): ConditionNode => {
    const selection = c.text === undefined ? parseSelection(c) : null;
    if (!selection) {
      const words =
        c.text?.trim() || `${c.subject} ${c.operator.replace(/_/g, " ")} ${c.value}`.trim();
      return { kind: "text", id: c.id, text: words };
    }
    const { join: _join, ...rule } = selection;
    let context = EXECUTION_CONTEXT_ID;
    if (c.timeframe) {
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
  spec.entry = treeOf(def.entryConditions, "entry", extra);
  spec.exit = treeOf(def.exitConditions, "exit", extra);
  spec.contexts.push(...extra.values());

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
