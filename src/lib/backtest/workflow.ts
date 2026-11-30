/**
 * The staged top-down workflow: a higher-timeframe setup, lower-timeframe confluence, then a
 * separate entry trigger, all on one instrument. This is a state machine that the existing
 * engine loop steps once per execution bar. It is not a second engine: it reads only the
 * compiled conditions and as-of contexts that `rules.ts` and `mtf.ts` already provide, and
 * it decides only *whether to signal* on a bar. Fills, costs, stops and exits stay in
 * `engine.ts`.
 *
 * CAUSALITY (AC-006.8, AC-006.9)
 * Every stage reads a timeframe through the as-of alignment: on execution bar i, a
 * higher-timeframe bar is visible only once it has closed at or before bar i's close, and
 * an incomplete bar is never read. A stage is evaluated only when a new bar of its own
 * timeframe becomes visible, so an H1 setup is judged once per H1 close, not on every M5 bar.
 *
 * ORDER WITHIN ONE EXECUTION BAR
 *  1. Invalidation of the active setup (price beyond the setup bar's extreme, or a rule).
 *  2. Setup detection, confirmation or rejection.
 *  3. Confluence, counting only stage bars that closed after the setup was confirmed.
 *  4. The entry trigger, only on a bar after confluence was confirmed.
 *  5. Expiry, after the entry has had its chance on the expiry bar itself.
 * The strict "after" in 3 and 4 is deliberate. A confluence bar that closed at the same
 * instant as the setup bar was forming at the same time as it, so counting it would use
 * information from before the setup existed. The same reasoning applies to entry and
 * confluence.
 *
 * CONSUMPTION
 * A setup produces at most one entry trigger. After it triggers, the setup is consumed and the
 * machine waits for a new setup. A setup seen while another is active is ignored and
 * counted, not queued.
 */
import type {
  StagedWorkflowRules,
  StrategyCondition,
  Timeframe,
  WorkflowEvent,
  WorkflowEventType,
  WorkflowProvenance,
  WorkflowState,
} from "../types";
import { TIMEFRAMES } from "./calendar";
import {
  compileRules,
  type CompiledCondition,
  type CompileOptions,
  type SeriesCache,
  type TimeframeContextData,
} from "./rules";

export class WorkflowError extends Error {
  override name = "WorkflowError";
}

/** Events kept in the trace. The summary counts every event regardless. */
export const MAX_WORKFLOW_EVENTS = 5000;

/** A stage compiled against one timeframe, read on the execution clock. */
interface Stage {
  timeframe: Timeframe;
  groups: CompiledCondition[][];
  labels: string[];
  /** Visible stage-bar index at execution bar i (-1 = none yet). */
  index: (i: number) => number;
  closeTime: (j: number) => number;
  openTime: (j: number) => number;
  /** Values of the visible stage bar, for reference levels. */
  high: (j: number) => number;
  low: (j: number) => number;
}

const holds = (stage: Stage, i: number) =>
  stage.groups.some((group) => group.every((condition) => condition.test(i)));

const isNewBar = (stage: Stage, i: number) => {
  const j = stage.index(i);
  return j >= 0 && (i === 0 || stage.index(i - 1) !== j);
};

export interface WorkflowCompileInput {
  workflow: StagedWorkflowRules;
  executionTimeframe: Timeframe;
  executionMs: number;
  cache: SeriesCache;
  contexts: ReadonlyMap<string, TimeframeContextData>;
  instrument: string;
}

function compileStage(
  name: string,
  timeframe: Timeframe,
  conditions: StrategyCondition[],
  input: WorkflowCompileInput,
): Stage {
  if (!conditions.length) throw new WorkflowError(`The ${name} has no rules.`);
  const execMs = input.executionMs;
  const stageMs = TIMEFRAMES[timeframe].durationMs;
  if (stageMs < execMs) {
    throw new WorkflowError(
      `The ${name} is on ${timeframe}, which is lower than the ${input.executionTimeframe} ` +
        `bars this run has. Lower-timeframe bars cannot be built from higher-timeframe bars, ` +
        `and the engine does not invent them. Run on ${timeframe} data or lower.`,
    );
  }
  const isExecution = stageMs === execMs;
  const tagged = conditions.map((c) =>
    isExecution ? c : ({ ...c, timeframe } satisfies StrategyCondition),
  );
  const options: CompileOptions = { instrument: input.instrument, contexts: input.contexts };
  const compiled = compileRules(tagged, input.cache, options);
  if (compiled.skipped.length) {
    // A staged rule that is quietly dropped changes which setups exist, so the stage is
    // refused as a whole rather than evaluated with part of its rules missing.
    const reasons = compiled.skipped.map((s) => `"${s.label}": ${s.reason}`).join(" ");
    throw new WorkflowError(`The ${name} cannot be evaluated as written. ${reasons}`);
  }
  const labels = compiled.groups.map((group) => group.map((c) => c.label).join(" AND "));
  const bars = input.cache.bars;
  if (isExecution) {
    return {
      timeframe,
      groups: compiled.groups,
      labels,
      index: (i) => i,
      closeTime: (j) => bars.time[j]! + execMs,
      openTime: (j) => bars.time[j]!,
      high: (j) => bars.high[j]!,
      low: (j) => bars.low[j]!,
    };
  }
  const ctx = input.contexts.get(timeframe);
  if (!ctx) {
    throw new WorkflowError(
      `The ${name} needs ${timeframe} bars, which could not be built from this run's ` +
        `${input.executionTimeframe} data.`,
    );
  }
  const map = ctx.asOf(0);
  const htf = ctx.cache.bars;
  return {
    timeframe,
    groups: compiled.groups,
    labels,
    index: (i) => {
      const j = map[i] ?? -1;
      return j >= 0 && ctx.complete[j] === true ? j : -1;
    },
    closeTime: (j) => ctx.closeTime[j]!,
    openTime: (j) => htf.time[j]!,
    high: (j) => htf.high[j]!,
    low: (j) => htf.low[j]!,
  };
}

/** Bar counter on a timeframe, for expiry and confirmation windows. */
function counterStage(timeframe: Timeframe, input: WorkflowCompileInput): Stage {
  // A trivially-true rule is not needed: only the bar index is used.
  const execMs = input.executionMs;
  const bars = input.cache.bars;
  if (TIMEFRAMES[timeframe].durationMs === execMs) {
    return {
      timeframe,
      groups: [],
      labels: [],
      index: (i) => i,
      closeTime: (j) => bars.time[j]! + execMs,
      openTime: (j) => bars.time[j]!,
      high: (j) => bars.high[j]!,
      low: (j) => bars.low[j]!,
    };
  }
  if (TIMEFRAMES[timeframe].durationMs < execMs) {
    throw new WorkflowError(
      `The expiry is counted in ${timeframe} bars, which are lower than this run's ` +
        `${input.executionTimeframe} bars.`,
    );
  }
  const ctx = input.contexts.get(timeframe);
  if (!ctx) throw new WorkflowError(`The expiry needs ${timeframe} bars, which are unavailable.`);
  const map = ctx.asOf(0);
  return {
    timeframe,
    groups: [],
    labels: [],
    // Expiry counts bars that happened, complete or not: a thin hour still passed.
    index: (i) => map[i] ?? -1,
    closeTime: (j) => ctx.closeTime[j]!,
    openTime: (j) => ctx.cache.bars.time[j]!,
    high: (j) => ctx.cache.bars.high[j]!,
    low: (j) => ctx.cache.bars.low[j]!,
  };
}

/** Every timeframe the workflow reads, so the engine can build each context once. */
export function workflowTimeframes(workflow: StagedWorkflowRules): Timeframe[] {
  const set = new Set<Timeframe>([workflow.setup.timeframe, workflow.entry.timeframe]);
  for (const item of workflow.confluence.items) set.add(item.timeframe);
  if (workflow.invalidation.conditions) set.add(workflow.invalidation.conditions.timeframe);
  if (workflow.expiry.kind === "bars") set.add(workflow.expiry.timeframe);
  return [...set];
}

interface ActiveSetup {
  n: number;
  state: Exclude<WorkflowState, "WAITING_FOR_SETUP">;
  setupBar: number;
  refHigh: number;
  refLow: number;
  detectedAt: number;
  /** Execution bar at which the setup became confirmed (-1 until then). */
  confirmedIndex: number;
  confirmedTime: number;
  confirmBarsSeen: number;
  met: { index: number; time: number }[];
  confluenceIndex: number;
  expiryStart: number;
}

export interface WorkflowStepContext {
  /** Flat, not blocked by the daily loss cap, and inside the strategy's sessions. */
  canEnter: boolean;
}

export interface CompiledWorkflow {
  /** Advance to execution bar i. Returns the direction to signal, or null. */
  step(i: number, ctx: WorkflowStepContext): 1 | -1 | null;
  /** Record what happened to the signal issued on bar `signalIndex`. */
  recordFill(signalIndex: number, filled: boolean, detail: string): void;
  provenance(): WorkflowProvenance;
  readonly rulesTested: string[];
}

export function compileWorkflow(input: WorkflowCompileInput): CompiledWorkflow {
  const wf = input.workflow;
  const execMs = input.executionMs;
  const bars = input.cache.bars;
  const dir: 1 | -1 = wf.setup.direction === "long" ? 1 : -1;

  const setupStage = compileStage("setup", wf.setup.timeframe, wf.setup.conditions, input);
  const confirmStage =
    wf.setup.confirmation.mode === "next-bars"
      ? compileStage(
          "setup confirmation",
          wf.setup.timeframe,
          wf.setup.confirmation.conditions,
          input,
        )
      : null;
  if (
    wf.setup.confirmation.mode === "next-bars" &&
    !(Number.isInteger(wf.setup.confirmation.withinBars) && wf.setup.confirmation.withinBars >= 1)
  ) {
    throw new WorkflowError("The confirmation window must be a whole number of bars, at least 1.");
  }
  const items = wf.confluence.items.map((item, k) =>
    compileStage(`confluence ${k + 1} (${item.label})`, item.timeframe, item.conditions, input),
  );
  const { mode, ordered } = wf.confluence;
  let required = items.length;
  if (mode === "any") required = Math.min(1, items.length);
  if (mode === "min-count") {
    const k = wf.confluence.minCount;
    if (!(k !== null && Number.isInteger(k) && k >= 1 && k <= items.length)) {
      throw new WorkflowError(
        `The minimum confluence count must be between 1 and ${items.length}, the number of ` +
          `confluence rules.`,
      );
    }
    required = k;
  }
  const entryStage = compileStage("entry trigger", wf.entry.timeframe, wf.entry.conditions, input);
  const invalidationStage = wf.invalidation.conditions
    ? compileStage(
        "invalidation rule",
        wf.invalidation.conditions.timeframe,
        wf.invalidation.conditions.conditions,
        input,
      )
    : null;
  if (wf.expiry.kind === "bars" && !(Number.isInteger(wf.expiry.bars) && wf.expiry.bars >= 1)) {
    throw new WorkflowError("The setup expiry must be a whole number of bars, at least 1.");
  }
  const expiryStage = wf.expiry.kind === "bars" ? counterStage(wf.expiry.timeframe, input) : null;

  const events: WorkflowEvent[] = [];
  let seq = 0;
  let truncated = false;
  const summary: WorkflowProvenance["summary"] = {
    setupsDetected: 0,
    setupsConfirmed: 0,
    setupsNotConfirmed: 0,
    setupsIgnoredWhileActive: 0,
    invalidated: 0,
    expired: 0,
    entriesTriggered: 0,
    entriesFilled: 0,
    entriesDeclined: 0,
    triggersIgnoredWhileUnavailable: 0,
  };
  const iso = (ms: number) => new Date(ms).toISOString();
  const decisionClose = (i: number) => bars.time[i]! + execMs;

  function emit(
    setup: number,
    type: WorkflowEventType,
    i: number,
    stage: Stage,
    j: number,
    detail: string,
  ) {
    seq += 1;
    if (events.length >= MAX_WORKFLOW_EVENTS) {
      truncated = true;
      return;
    }
    events.push({
      seq,
      setup,
      type,
      time: iso(decisionClose(i)),
      barIndex: i,
      timeframe: stage.timeframe,
      sourceBar: iso(stage.openTime(j)),
      detail,
    });
  }

  let active: ActiveSetup | null = null;
  let setupCount = 0;
  /** Signal bar -> setup number, so the fill outcome is attributed to its setup. */
  const pendingFills = new Map<number, number>();

  const execStage: Stage = {
    timeframe: input.executionTimeframe,
    groups: [],
    labels: [],
    index: (i) => i,
    closeTime: (j) => bars.time[j]! + execMs,
    openTime: (j) => bars.time[j]!,
    high: (j) => bars.high[j]!,
    low: (j) => bars.low[j]!,
  };

  function end() {
    active = null;
  }

  function step(i: number, ctx: WorkflowStepContext): 1 | -1 | null {
    // 1. Invalidation, from the bar after the setup became known.
    if (active && i > active.detectedAt) {
      const a: ActiveSetup = active;
      let reason: string | null = null;
      let stage = execStage;
      let j = i;
      if (wf.invalidation.price) {
        const wick = wf.invalidation.price.basis === "wick";
        const probe =
          dir > 0 ? (wick ? bars.low[i]! : bars.close[i]!) : wick ? bars.high[i]! : bars.close[i]!;
        const level = dir > 0 ? a.refLow : a.refHigh;
        if (dir > 0 ? probe < level : probe > level) {
          reason =
            `Price ${wick ? "traded" : "closed"} ${dir > 0 ? "below the setup low" : "above the setup high"} ` +
            `(${level}).`;
        }
      }
      if (!reason && invalidationStage && isNewBar(invalidationStage, i)) {
        const k = invalidationStage.index(i);
        if (
          invalidationStage.closeTime(k) > decisionClose(a.detectedAt) &&
          holds(invalidationStage, i)
        ) {
          reason = `Invalidation rule held: ${invalidationStage.labels.join(" OR ")}.`;
          stage = invalidationStage;
          j = k;
        }
      }
      if (reason) {
        summary.invalidated += 1;
        emit(a.n, "invalidated", i, stage, j, reason);
        end();
      }
    }

    // 2. Setup detection / confirmation.
    if (isNewBar(setupStage, i)) {
      const j = setupStage.index(i);
      if (!active) {
        if (holds(setupStage, i)) {
          setupCount += 1;
          summary.setupsDetected += 1;
          const a: ActiveSetup = {
            n: setupCount,
            state: "SETUP_DETECTED",
            setupBar: j,
            refHigh: setupStage.high(j),
            refLow: setupStage.low(j),
            detectedAt: i,
            confirmedIndex: -1,
            confirmedTime: Number.NaN,
            confirmBarsSeen: 0,
            met: items.map(() => ({ index: -1, time: Number.NaN })),
            confluenceIndex: -1,
            expiryStart: -1,
          };
          active = a;
          emit(
            a.n,
            "setup-detected",
            i,
            setupStage,
            j,
            `${wf.setup.label}: ${setupStage.labels.join(" OR ")}. Reference high ${a.refHigh}, low ${a.refLow}.`,
          );
          if (wf.setup.confirmation.mode === "on-close")
            confirm(a, i, j, "Confirmed at the setup bar's close.");
        }
      } else {
        const a: ActiveSetup = active;
        if (a.state === "SETUP_DETECTED" && confirmStage) {
          a.confirmBarsSeen += 1;
          if (holds(confirmStage, i)) {
            confirm(a, i, j, `Confirmation rule held: ${confirmStage.labels.join(" OR ")}.`);
          } else if (
            wf.setup.confirmation.mode === "next-bars" &&
            a.confirmBarsSeen >= wf.setup.confirmation.withinBars
          ) {
            summary.setupsNotConfirmed += 1;
            emit(
              a.n,
              "setup-not-confirmed",
              i,
              setupStage,
              j,
              `Not confirmed within ${wf.setup.confirmation.withinBars} ${wf.setup.timeframe} bars.`,
            );
            end();
          }
        } else if (holds(setupStage, i)) {
          summary.setupsIgnoredWhileActive += 1;
        }
      }
    }

    const a = active as ActiveSetup | null;
    if (!a || a.state === "SETUP_DETECTED") return null;

    // 3. Confluence, only from stage bars that closed after confirmation.
    if (a.state === "WAITING_FOR_CONFLUENCE" && i > a.confirmedIndex) {
      for (let k = 0; k < items.length; k += 1) {
        const item = items[k]!;
        if (a.met[k]!.index >= 0 || !isNewBar(item, i)) continue;
        const j = item.index(i);
        if (!(item.closeTime(j) > a.confirmedTime)) continue;
        if (ordered && k > 0 && !(a.met[k - 1]!.index >= 0 && i > a.met[k - 1]!.index)) continue;
        if (!holds(item, i)) continue;
        a.met[k] = { index: i, time: item.closeTime(j) };
        emit(
          a.n,
          "confluence-met",
          i,
          item,
          j,
          `${wf.confluence.items[k]!.label}: ${item.labels.join(" OR ")}.`,
        );
      }
      const count = a.met.filter((m) => m.index >= 0).length;
      if (count >= required) {
        a.state = "WAITING_FOR_ENTRY";
        a.confluenceIndex = i;
        emit(
          a.n,
          "confluence-confirmed",
          i,
          execStage,
          i,
          `${count} of ${items.length} confluence rules met (${describeConfluence(wf)}).`,
        );
      }
    }

    // 4. Entry, only on a bar after confluence was confirmed.
    let signal: 1 | -1 | null = null;
    if (a.state === "WAITING_FOR_ENTRY" && i > a.confluenceIndex && isNewBar(entryStage, i)) {
      if (holds(entryStage, i)) {
        if (ctx.canEnter) {
          const j = entryStage.index(i);
          summary.entriesTriggered += 1;
          emit(
            a.n,
            "entry-triggered",
            i,
            entryStage,
            j,
            `${wf.entry.label}: ${entryStage.labels.join(" OR ")}.`,
          );
          emit(a.n, "consumed", i, entryStage, j, "One entry per setup; waiting for a new setup.");
          pendingFills.set(i, a.n);
          signal = dir;
          end();
          return signal;
        }
        summary.triggersIgnoredWhileUnavailable += 1;
      }
    }

    // 5. Expiry, after the entry has had its chance on this bar.
    if (expiryStage && wf.expiry.kind === "bars" && a.expiryStart >= 0) {
      const elapsed = expiryStage.index(i) - a.expiryStart;
      if (elapsed >= wf.expiry.bars) {
        summary.expired += 1;
        emit(
          a.n,
          "expired",
          i,
          expiryStage,
          expiryStage.index(i),
          `No entry within ${wf.expiry.bars} ${wf.expiry.timeframe} bars of confirmation.`,
        );
        end();
      }
    }
    return signal;
  }

  function confirm(a: ActiveSetup, i: number, j: number, detail: string) {
    a.state = items.length ? "WAITING_FOR_CONFLUENCE" : "WAITING_FOR_ENTRY";
    a.confirmedIndex = i;
    a.confirmedTime = decisionClose(i);
    a.confluenceIndex = items.length ? -1 : i;
    a.expiryStart = expiryStage ? expiryStage.index(i) : -1;
    summary.setupsConfirmed += 1;
    emit(a.n, "setup-confirmed", i, setupStage, j, detail);
  }

  function recordFill(signalIndex: number, filled: boolean, detail: string) {
    const n = pendingFills.get(signalIndex);
    if (n === undefined) return;
    pendingFills.delete(signalIndex);
    const at = Math.min(signalIndex + 1, bars.time.length - 1);
    if (filled) summary.entriesFilled += 1;
    else summary.entriesDeclined += 1;
    emit(n, filled ? "entry-filled" : "entry-declined", at, execStage, at, detail);
  }

  const stages: WorkflowProvenance["stages"] = [
    { stage: "setup", label: wf.setup.label, rules: setupStage.labels },
    ...(confirmStage
      ? [{ stage: "setup confirmation", label: wf.setup.label, rules: confirmStage.labels }]
      : []),
    ...items.map((item, k) => ({
      stage: `confluence ${k + 1}`,
      label: wf.confluence.items[k]!.label,
      rules: item.labels,
    })),
    { stage: "entry", label: wf.entry.label, rules: entryStage.labels },
    ...(invalidationStage
      ? [{ stage: "invalidation", label: "Invalidation rule", rules: invalidationStage.labels }]
      : []),
  ];

  return {
    step,
    recordFill,
    rulesTested: stages.map((s) => `${s.stage}: ${s.rules.join(" OR ")}`),
    provenance: () => ({
      executionTimeframe: input.executionTimeframe,
      setupTimeframe: wf.setup.timeframe,
      confluenceTimeframes: [...new Set(wf.confluence.items.map((item) => item.timeframe))],
      entryTimeframe: wf.entry.timeframe,
      direction: wf.setup.direction,
      confirmation:
        wf.setup.confirmation.mode === "on-close"
          ? "Confirmed at the setup bar's close."
          : `A confirmation rule must hold within ${wf.setup.confirmation.withinBars} ${wf.setup.timeframe} bars.`,
      confluence: describeConfluence(wf),
      invalidation: describeInvalidation(wf),
      expiry:
        wf.expiry.kind === "bars"
          ? `${wf.expiry.bars} ${wf.expiry.timeframe} bars after confirmation.`
          : "No expiry (chosen explicitly).",
      alignment:
        "Each stage reads only completed bars of its timeframe that closed at or before the " +
        "decision bar's close; confluence counts only bars that closed after confirmation, and " +
        "entry only bars after confluence.",
      stages,
      summary: { ...summary },
      events: events.map((e) => ({ ...e })),
      eventsTruncated: truncated,
    }),
  };
}

function describeConfluence(wf: StagedWorkflowRules): string {
  const n = wf.confluence.items.length;
  if (!n) return "No confluence stage (chosen explicitly).";
  const how =
    wf.confluence.mode === "all"
      ? `all ${n}`
      : wf.confluence.mode === "any"
        ? `any 1 of ${n}`
        : `at least ${wf.confluence.minCount} of ${n}`;
  return `${how}${wf.confluence.ordered ? ", in the listed order" : ""}`;
}

function describeInvalidation(wf: StagedWorkflowRules): string {
  const parts: string[] = [];
  if (wf.invalidation.price) {
    parts.push(
      `price ${wf.invalidation.price.basis === "wick" ? "trading" : "closing"} beyond the setup bar's ` +
        `${wf.setup.direction === "long" ? "low" : "high"}`,
    );
  }
  if (wf.invalidation.conditions)
    parts.push(`a ${wf.invalidation.conditions.timeframe} invalidation rule`);
  return parts.length ? parts.join("; ") : "No invalidation (chosen explicitly).";
}
