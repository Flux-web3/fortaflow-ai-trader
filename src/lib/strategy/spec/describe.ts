/**
 * Plain-language description of a spec, generated from the spec itself (never from the
 * user's original text), so it states exactly what will be tested. Rule wording reuses
 * the vocabulary's own row model, so the builder, the summary and the results screen say
 * the same thing.
 */
import { findIndicator, findValue } from "../builderVocabulary";
import { OPERATOR_PHRASES } from "../ruleLanguage";
import { spellStop, spellTarget } from "./compile";
import { TIMEFRAMES } from "./timeframes";
import type { ConditionNode, RuleSelection, StrategySpec, TimeframeContext } from "./types";
import { executionContext } from "./types";

/**
 * One rule in words, from the stored numbers exactly (no clamping), using the same
 * spellings the engine is handed — e.g. "RSI(14) crosses below 30".
 */
export function ruleSentence(selection: RuleSelection): string {
  const ind = findIndicator(selection.indicatorId);
  const value = ind ? findValue(ind, selection.valueId) : undefined;
  if (!ind || !value) return `Unknown rule (${selection.indicatorId} / ${selection.valueId})`;
  const subject = ind.spell(selection.params);
  const right = value.spell(selection.valueParams, selection.params);
  return `${subject} ${OPERATOR_PHRASES[selection.operator] ?? selection.operator} ${right}`;
}

export function describeContext(ctx: TimeframeContext): string {
  const tf = TIMEFRAMES[ctx.timeframe]?.label ?? ctx.timeframe;
  if (ctx.role === "execution") return `${tf} (execution)`;
  if (ctx.policy.mode === "developing") return `${tf}, forming bar`;
  return ctx.policy.offset > 0
    ? `${tf}, completed bars, ${ctx.policy.offset} bar${ctx.policy.offset === 1 ? "" : "s"} back`
    : `${tf}, completed bars`;
}

export function describeNode(node: ConditionNode, spec: StrategySpec): string {
  switch (node.kind) {
    case "rule": {
      const ctx = spec.contexts.find((c) => c.id === node.context);
      const suffix = ctx && ctx.role !== "execution" ? ` [${describeContext(ctx)}]` : "";
      return `${ruleSentence(node.selection)}${suffix}`;
    }
    case "text":
      return `"${node.text}" (in words only — not testable)`;
    case "not":
      return `NOT (${describeNode(node.child, spec)})`;
    case "all":
      return node.children.length === 1
        ? describeNode(node.children[0]!, spec)
        : `ALL of: ${node.children.map((c) => `(${describeNode(c, spec)})`).join(" AND ")}`;
    case "any":
      return node.children.length === 1
        ? describeNode(node.children[0]!, spec)
        : `ANY of: ${node.children.map((c) => `(${describeNode(c, spec)})`).join(" OR ")}`;
  }
}

export function describeSpec(spec: StrategySpec): string[] {
  const lines: string[] = [];
  const exec = executionContext(spec);
  lines.push(
    `${spec.direction === "long" ? "Long" : spec.direction === "short" ? "Short" : "Direction not set"} · ` +
      `${spec.instruments.length ? spec.instruments.join(", ") : "no instrument set"} · ` +
      `${exec ? describeContext(exec) : "no execution timeframe"}`,
  );
  const others = spec.contexts.filter((c) => c.role !== "execution");
  if (others.length) lines.push(`Also reads: ${others.map(describeContext).join("; ")}.`);
  if (spec.sessions.length) lines.push(`Only during: ${spec.sessions.join(", ")}.`);
  lines.push(`Enter when ${spec.entry ? describeNode(spec.entry, spec) : "— no entry rule yet"}.`);
  lines.push(
    spec.exit
      ? `Exit early when ${describeNode(spec.exit, spec)}.`
      : "No signal exit: trades close at the stop, the target or a time exit.",
  );
  const r = spec.risk;
  lines.push(
    `Stop: ${r.stop ? spellStop(r.stop) : "not set"} · Target: ${r.target ? spellTarget(r.target) : "not set"}` +
      `${r.riskPerTradePct !== null ? ` · Risk ${r.riskPerTradePct}% per trade` : ""}` +
      `${r.breakEvenAtR !== null ? ` · break even at ${r.breakEvenAtR}R` : ""}` +
      `${r.trailAtr !== null ? ` · trail ${r.trailAtr}x ATR` : ""}` +
      `${r.maxBarsInTrade !== null ? ` · exit after ${r.maxBarsInTrade} bars` : ""}` +
      `${r.flatAtUtcDayEnd ? " · flat at the UTC day end" : ""}.`,
  );
  lines.push("Fills: at the next bar's open after the signal bar closes; one position at a time.");
  return lines;
}
