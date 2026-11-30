/**
 * Layered validation of a canonical spec. Pure and deterministic, so the same function
 * runs in the browser for feedback and again at every trusted boundary (before a version
 * is saved and before a backtest runs) — the UI's verdict is never the only check.
 *
 * Stages, in order:
 *   1 structural   2 semantic   3 timeframe   4 lookahead/repainting   5 pine conversion
 *   6 instrument   7 data compatibility (when a dataset is given)   8 engine capability
 *   9 backtest readiness
 * Every diagnostic names its stage, a field path and, for imported Pine, source lines.
 */
import { SESSIONS_ALL } from "./sessions";
import { compileSpec, WORKFLOW_UNSTATED_CODES } from "./compile";
import { resolveInstrumentRef, sameInstrumentRef } from "./instruments";
import { selectionNeedsTradedVolume } from "./registry";
import { calendarFor, isCoarser, periodStart, TIMEFRAMES, timeframeFromMs } from "./timeframes";
import type { Timeframe } from "../../types";
import type { ConditionNode, StrategySpec, WorkflowSpec } from "./types";
import { executionContext, SPEC_SCHEMA } from "./types";
import { TIMEFRAME_ORDER } from "./timeframes";

export type ValidationStage =
  | "structural"
  | "semantic"
  | "timeframe"
  | "lookahead"
  | "pine"
  | "instrument"
  | "data"
  | "capability"
  | "readiness";

export type ValidationStatus =
  | "structurally-invalid"
  | "needs-clarification"
  | "conversion-review-required"
  | "semantically-invalid"
  | "timeframe-incompatible"
  | "potential-lookahead-bias"
  | "unsupported"
  | "incomplete"
  | "validated"
  | "ready-for-backtesting";

/** Plain labels for the validation states, as the builder shows them. */
export const VALIDATION_STATUS_LABEL: Record<ValidationStatus, string> = {
  "structurally-invalid": "Structurally invalid",
  "needs-clarification": "Needs clarification",
  "conversion-review-required": "Conversion review required",
  "semantically-invalid": "Semantically invalid",
  "timeframe-incompatible": "Timeframe incompatible",
  "potential-lookahead-bias": "Potential lookahead bias",
  unsupported: "Unsupported",
  incomplete: "Incomplete",
  validated: "Validated",
  "ready-for-backtesting": "Ready for backtesting",
};

export interface Diagnostic {
  stage: ValidationStage;
  severity: "error" | "warning" | "info";
  code: string;
  path: string;
  message: string;
  lines?: [number, number];
}

/** The backtest window being asked for, when known (epoch ms, end exclusive). */
export interface RequestedRange {
  startMs: number;
  endMs: number;
}

/** What the data stage needs to know about a dataset (no bars). */
export interface DatasetProfile {
  id: string;
  instrumentId: string;
  productType: string;
  intervalMs: number;
  volumeIsTraded: boolean;
  priceSide: string;
  firstOpenMs: number | null;
  lastOpenMs: number | null;
  barCount: number;
}

export interface ValidationResult {
  status: ValidationStatus;
  diagnostics: Diagnostic[];
  /** Validated as a strategy (independent of any dataset). */
  valid: boolean;
  /** Validated and compatible with the given dataset. */
  readyForBacktest: boolean;
}

const STATUS_ORDER: [ValidationStage, ValidationStatus][] = [
  ["structural", "structurally-invalid"],
  ["pine", "conversion-review-required"],
  ["semantic", "semantically-invalid"],
  ["timeframe", "timeframe-incompatible"],
  ["lookahead", "potential-lookahead-bias"],
  ["capability", "unsupported"],
  ["instrument", "unsupported"],
  ["data", "unsupported"],
];

function walk(node: ConditionNode | null, visit: (n: ConditionNode) => void): void {
  if (!node) return;
  visit(node);
  if (node.kind === "all" || node.kind === "any") node.children.forEach((c) => walk(c, visit));
  if (node.kind === "not") walk(node.child, visit);
}

/** Every condition tree a workflow holds, with its path and the context its stage reads. */
function workflowRoots(
  wf: WorkflowSpec,
): { node: ConditionNode | null; path: string; context: string }[] {
  const out: { node: ConditionNode | null; path: string; context: string }[] = [
    { node: wf.setup.condition, path: "workflow.setup", context: wf.setup.context },
  ];
  if (wf.setup.confirmation?.mode === "next-bars") {
    out.push({
      node: wf.setup.confirmation.condition,
      path: "workflow.setup.confirmation",
      context: wf.setup.context,
    });
  }
  for (const item of wf.confluence.items) {
    out.push({
      node: item.condition,
      path: `workflow.confluence.${item.id}`,
      context: item.context,
    });
  }
  out.push({ node: wf.entry.condition, path: "workflow.entry", context: wf.entry.context });
  if (wf.invalidation?.rule) {
    out.push({
      node: wf.invalidation.rule.condition,
      path: "workflow.invalidation.rule",
      context: wf.invalidation.rule.context,
    });
  }
  return out;
}

/** All condition trees in the spec: entry, exit and every workflow stage. */
function allRoots(spec: StrategySpec): [ConditionNode | null, string][] {
  return [
    [spec.entry, "entry"],
    [spec.exit, "exit"],
    ...(spec.workflow
      ? workflowRoots(spec.workflow).map((r) => [r.node, r.path] as [ConditionNode | null, string])
      : []),
  ];
}

function structural(spec: StrategySpec, out: Diagnostic[]): void {
  const d = (code: string, path: string, message: string): void => {
    out.push({ stage: "structural", severity: "error", code, path, message });
  };
  if (spec.schema !== SPEC_SCHEMA)
    d("SCHEMA", "schema", `Unknown strategy schema "${String(spec.schema)}".`);
  if (!Array.isArray(spec.contexts)) {
    d("CONTEXTS", "contexts", "Timeframe contexts are missing.");
    return;
  }
  const execs = spec.contexts.filter((c) => c.role === "execution");
  if (execs.length > 1)
    d("CONTEXTS", "contexts", "A strategy has exactly one execution timeframe.");
  const ids = new Set<string>();
  for (const c of spec.contexts) {
    if (ids.has(c.id))
      d("DUPLICATE_ID", `contexts.${c.id}`, `Timeframe context id "${c.id}" is used twice.`);
    ids.add(c.id);
    if (!TIMEFRAME_ORDER.includes(c.timeframe))
      d("TIMEFRAME", `contexts.${c.id}`, `"${String(c.timeframe)}" is not a supported timeframe.`);
  }
  const nodeIds = new Set<string>();
  for (const [root, path] of allRoots(spec)) {
    walk(root, (n) => {
      if (!n || typeof n !== "object" || !("kind" in n)) {
        d("NODE", path, "A condition is malformed.");
        return;
      }
      if (nodeIds.has(n.id))
        d("DUPLICATE_ID", `${path}.${n.id}`, `Condition id "${n.id}" is used twice.`);
      nodeIds.add(n.id);
      if (n.kind === "rule" && (!n.selection || typeof n.selection.indicatorId !== "string")) {
        d("NODE", `${path}.${n.id}`, "A rule has no indicator selection.");
      }
    });
  }
  for (const s of spec.sessions) {
    if (!SESSIONS_ALL.includes(s))
      d("SESSION", "sessions", `"${String(s)}" is not a supported session.`);
  }
  const r = spec.risk;
  const finiteOrNull = (v: number | null, path: string) => {
    if (v !== null && !Number.isFinite(v)) d("NUMBER", path, "Must be a number.");
  };
  finiteOrNull(r.riskPerTradePct, "risk.riskPerTradePct");
  finiteOrNull(r.breakEvenAtR, "risk.breakEvenAtR");
  finiteOrNull(r.trailAtr, "risk.trailAtr");
  finiteOrNull(r.maxBarsInTrade, "risk.maxBarsInTrade");
  finiteOrNull(r.maxDailyLossPct, "risk.maxDailyLossPct");
}

function semantic(spec: StrategySpec, out: Diagnostic[]): void {
  const e = (
    code: string,
    path: string,
    message: string,
    severity: Diagnostic["severity"] = "error",
  ) => out.push({ stage: "semantic", severity, code, path, message });
  const r = spec.risk;
  if (r.riskPerTradePct !== null && !(r.riskPerTradePct > 0 && r.riskPerTradePct <= 100))
    e("RISK_RANGE", "risk.riskPerTradePct", "Risk per trade must be above 0% and at most 100%.");
  if (r.stop) {
    const v =
      r.stop.kind === "atr"
        ? r.stop.multiple
        : r.stop.kind === "pips"
          ? r.stop.pips
          : r.stop.kind === "percent"
            ? r.stop.pct
            : r.stop.lookback;
    if (!(v > 0)) e("STOP_RANGE", "risk.stop", "The stop distance must be positive.");
  }
  if (r.target) {
    const v =
      r.target.kind === "r"
        ? r.target.multiple
        : r.target.kind === "pips"
          ? r.target.pips
          : r.target.pct;
    if (!(v > 0)) e("TARGET_RANGE", "risk.target", "The target distance must be positive.");
  }
  if (r.maxBarsInTrade !== null && !(Number.isInteger(r.maxBarsInTrade) && r.maxBarsInTrade > 0))
    e("TIME_EXIT", "risk.maxBarsInTrade", "The time exit must be a whole number of bars above 0.");
  if (r.breakEvenAtR !== null && !(r.breakEvenAtR > 0))
    e("BREAKEVEN", "risk.breakEvenAtR", "Break-even must trigger at a positive R.");
  // Contradictions inside one ALL group: the same reading above X and below Y with X >= Y.
  const checkGroup = (node: ConditionNode, path: string) => {
    if (node.kind !== "all") return;
    const bounds = new Map<string, { lo: number; hi: number }>();
    for (const c of node.children) {
      if (c.kind !== "rule") continue;
      const level = Object.values(c.selection.valueParams)[0];
      if (level === undefined || !/level|zero|threshold/.test(c.selection.valueId)) continue;
      const key = `${c.context}|${c.selection.indicatorId}|${JSON.stringify(c.selection.params)}`;
      const b = bounds.get(key) ?? { lo: -Infinity, hi: Infinity };
      if (c.selection.operator === "above") b.lo = Math.max(b.lo, level);
      if (c.selection.operator === "below") b.hi = Math.min(b.hi, level);
      bounds.set(key, b);
      if (b.lo >= b.hi) {
        e(
          "CONTRADICTION",
          `${path}.${node.id}`,
          "These conditions can never all be true at once (above one level and below a lower one).",
        );
      }
    }
  };
  for (const [root, path] of allRoots(spec)) walk(root, (n) => checkGroup(n, path));
}

function timeframe(spec: StrategySpec, out: Diagnostic[]): void {
  const e = (
    code: string,
    path: string,
    message: string,
    severity: Diagnostic["severity"] = "error",
  ) => out.push({ stage: "timeframe", severity, code, path, message });
  const exec = executionContext(spec);
  if (!exec) {
    e(
      "NO_EXECUTION_TIMEFRAME",
      "contexts",
      "Choose the execution timeframe (the bars trades are decided and filled on).",
    );
    return;
  }
  const used = new Set<string>();
  for (const [root] of allRoots(spec)) {
    walk(root, (n) => {
      if (n.kind === "rule" || n.kind === "pattern") used.add(n.context);
    });
  }
  if (spec.workflow) {
    for (const r of workflowRoots(spec.workflow)) used.add(r.context);
    const ex = spec.workflow.expiry;
    if (ex?.kind === "bars") used.add(ex.context);
    workflowTimeframes(spec, spec.workflow, exec.timeframe, e);
  }
  for (const c of spec.contexts) {
    if (c.role === "execution") continue;
    const path = `contexts.${c.id}`;
    if (c.role === "lower" || !isCoarser(c.timeframe, exec.timeframe)) {
      e(
        "LOWER_TIMEFRAME_UNSUPPORTED",
        path,
        `${TIMEFRAMES[c.timeframe].label} is not above the execution timeframe (${TIMEFRAMES[exec.timeframe].label}). Lower-timeframe (intrabar) conditions are not executable in this engine: it would need every intrabar, and it does not invent them.`,
      );
      continue;
    }
    if (TIMEFRAMES[c.timeframe].durationMs % TIMEFRAMES[exec.timeframe].durationMs !== 0) {
      e(
        "NOT_A_MULTIPLE",
        path,
        `${c.timeframe} cannot be built from whole ${exec.timeframe} bars.`,
      );
    }
    if (c.policy.mode === "developing") {
      e(
        "DEVELOPING_UNSUPPORTED",
        path,
        "Reading the still-forming higher-timeframe bar is not executed: historical runs use completed bars only.",
      );
    } else if (!(
      Number.isInteger(c.policy.offset) &&
      c.policy.offset >= 0 &&
      c.policy.offset <= 10
    )) {
      e("OFFSET", path, "The completed-bar offset must be a whole number from 0 to 10.");
    }
    if (c.source !== "aggregate-from-execution") {
      e(
        "SOURCE",
        path,
        "Higher timeframes are built by aggregating the execution dataset; a separate dataset per timeframe is not supported yet.",
      );
    }
    if (!used.has(c.id))
      e(
        "UNUSED_CONTEXT",
        path,
        `${TIMEFRAMES[c.timeframe].label} is declared but no rule uses it.`,
        "warning",
      );
  }
}

/**
 * Top-down ordering: the setup is on a strictly higher timeframe than every confluence
 * rule, confluence is no lower than the entry, and nothing is below the execution bars.
 */
function workflowTimeframes(
  spec: StrategySpec,
  wf: WorkflowSpec,
  execTf: Timeframe,
  e: (code: string, path: string, message: string, severity?: Diagnostic["severity"]) => void,
): void {
  const tf = (id: string) => spec.contexts.find((c) => c.id === id)?.timeframe ?? null;
  const setup = tf(wf.setup.context);
  const entry = tf(wf.entry.context);
  const label = (t: Timeframe) => TIMEFRAMES[t].label;
  for (const r of [
    { id: wf.setup.context, path: "workflow.setup" },
    { id: wf.entry.context, path: "workflow.entry" },
    ...wf.confluence.items.map((i) => ({ id: i.context, path: `workflow.confluence.${i.id}` })),
  ]) {
    const t = tf(r.id);
    if (t && t !== execTf && !isCoarser(t, execTf)) {
      e(
        "LOWER_TIMEFRAME_UNSUPPORTED",
        r.path,
        `${label(t)} is below the execution timeframe (${label(execTf)}). Run on ${label(t)} data or lower; lower-timeframe bars are never invented.`,
      );
    }
  }
  if (setup && entry && !isCoarser(setup, entry)) {
    e(
      "TOP_DOWN_ORDER",
      "workflow.setup",
      `The setup timeframe (${label(setup)}) must be higher than the entry timeframe (${label(entry)}).`,
    );
  }
  for (const item of wf.confluence.items) {
    const t = tf(item.context);
    if (!t) continue;
    if (setup && !isCoarser(setup, t)) {
      e(
        "TOP_DOWN_ORDER",
        `workflow.confluence.${item.id}`,
        `Confluence "${item.label}" is on ${label(t)}, which is not lower than the setup timeframe (${label(setup)}).`,
      );
    }
    if (entry && isCoarser(entry, t)) {
      e(
        "TOP_DOWN_ORDER",
        `workflow.confluence.${item.id}`,
        `Confluence "${item.label}" is on ${label(t)}, below the entry timeframe (${label(entry)}).`,
      );
    }
  }
}

function lookahead(spec: StrategySpec, out: Diagnostic[]): void {
  for (const u of spec.unsupported) {
    if (/LOOKAHEAD|REPAINT/.test(u.reason)) {
      out.push({
        stage: "lookahead",
        severity: "error",
        code: "LOOKAHEAD",
        path: u.path,
        message: u.text,
        ...(u.lines ? { lines: u.lines } : {}),
      });
    }
  }
  if (spec.contexts.some((c) => c.role !== "execution")) {
    out.push({
      stage: "lookahead",
      severity: "info",
      code: "CONFIRMED_ONLY",
      path: "contexts",
      message:
        "Higher-timeframe values are read only from bars that had closed by the decision bar's close.",
    });
  }
}

function pine(spec: StrategySpec, out: Diagnostic[]): void {
  if (spec.creation.method !== "pine" && !spec.creation.pine) return;
  const reviewed = spec.origins["pine.review"]?.origin === "user";
  for (const u of spec.unsupported) {
    if (/LOOKAHEAD|REPAINT/.test(u.reason)) continue;
    out.push({
      stage: "pine",
      severity: reviewed ? "warning" : "error",
      code: "PINE_UNCONVERTED",
      path: u.path,
      message: `${u.text} — ${u.reason}`,
      ...(u.lines ? { lines: u.lines } : {}),
    });
  }
  if (!reviewed) {
    out.push({
      stage: "pine",
      severity: "error",
      code: "PINE_REVIEW",
      path: "origins.pine.review",
      message: "Review the conversion report and confirm the translated rules before this can run.",
    });
  }
}

function instrument(spec: StrategySpec, out: Diagnostic[], dataset?: DatasetProfile): void {
  if (spec.instruments.length === 0) {
    out.push({
      stage: "instrument",
      severity: "error",
      code: "NO_INSTRUMENT",
      path: "instruments",
      message: "Choose at least one instrument.",
    });
  }
  if (spec.workflow) {
    if (spec.instruments.length > 1) {
      out.push({
        stage: "instrument",
        severity: "error",
        code: "SINGLE_INSTRUMENT",
        path: "instruments",
        message:
          "A top-down workflow reads one pair across its timeframes; choose a single instrument.",
      });
    }
    const stated = spec.workflow.instrument;
    if (stated) {
      const ref = resolveInstrumentRef(stated);
      if (ref.kind === "unmapped") {
        out.push({
          stage: "instrument",
          severity: "error",
          code: "INSTRUMENT_UNMAPPED",
          path: "workflow.instrument",
          message: `"${stated}" uses the ${ref.provider} symbol form, which has no explicit mapping to a canonical instrument here. Choose the instrument directly.`,
        });
      } else if (
        spec.instruments.length &&
        !spec.instruments.some((i) => sameInstrumentRef(i, stated))
      ) {
        out.push({
          stage: "instrument",
          severity: "error",
          code: "SAME_INSTRUMENT",
          path: "workflow.instrument",
          message: `The workflow stages name ${stated}, but the strategy trades ${spec.instruments.join(", ")}. Every stage must read the same pair.`,
        });
      }
    }
  }
  if (dataset && dataset.productType === "fx_spot") {
    for (const [root] of allRoots(spec)) {
      walk(root, (n) => {
        if (n.kind === "rule" && selectionNeedsTradedVolume(n.selection)) {
          out.push({
            stage: "instrument",
            severity: "error",
            code: "VOLUME_ON_FX",
            path: `rule.${n.id}`,
            message: "This rule needs traded volume, which spot FX data does not have.",
          });
        }
      });
    }
  }
}

function data(
  spec: StrategySpec,
  out: Diagnostic[],
  dataset: DatasetProfile,
  range?: RequestedRange,
): void {
  const e = (
    code: string,
    path: string,
    message: string,
    severity: Diagnostic["severity"] = "error",
  ) => out.push({ stage: "data", severity, code, path, message });
  const exec = executionContext(spec);
  const tf = timeframeFromMs(dataset.intervalMs);
  if (!exec) return;
  if (tf !== exec.timeframe) {
    e(
      "INTERVAL_MISMATCH",
      `contexts.${exec.id}`,
      `The dataset has ${tf ? TIMEFRAMES[tf].label : `${dataset.intervalMs} ms`} bars but the strategy executes on ${TIMEFRAMES[exec.timeframe].label}. Datasets are never resampled silently.`,
    );
  }
  for (const [root] of allRoots(spec)) {
    walk(root, (n) => {
      if (n.kind === "rule" && selectionNeedsTradedVolume(n.selection) && !dataset.volumeIsTraded) {
        e(
          "NO_TRADED_VOLUME",
          `rule.${n.id}`,
          "This rule reads traded volume, which this dataset does not contain.",
        );
      }
    });
  }
  const calendar = calendarFor(dataset.productType);
  for (const c of spec.contexts) {
    if (c.role === "execution" || !isCoarser(c.timeframe, exec.timeframe)) continue;
    // Execution bars must sit inside one higher-timeframe bar: their starts must land on
    // the execution grid of that calendar (e.g. FX H4 bars start at 17:00 New York).
    if (dataset.firstOpenMs !== null) {
      const start = periodStart(dataset.firstOpenMs, c.timeframe, calendar);
      if ((dataset.firstOpenMs - start) % dataset.intervalMs !== 0) {
        e(
          "MISALIGNED",
          `contexts.${c.id}`,
          `${c.timeframe} bars cannot be built from this dataset: its bars do not align to ${c.timeframe} boundaries.`,
        );
      }
    }
    if (dataset.firstOpenMs !== null && dataset.lastOpenMs !== null) {
      const spanBars =
        (dataset.lastOpenMs - dataset.firstOpenMs) / TIMEFRAMES[c.timeframe].durationMs;
      if (spanBars < 3)
        e(
          "TOO_SHORT",
          `contexts.${c.id}`,
          `The dataset covers fewer than three ${c.timeframe} bars.`,
        );
      else if (spanBars < 60)
        e(
          "SHORT_HISTORY",
          `contexts.${c.id}`,
          `Only about ${Math.floor(spanBars)} ${c.timeframe} bars: long indicators on this timeframe may not warm up.`,
          "warning",
        );
    }
  }
  if (
    spec.instruments.length &&
    !spec.instruments.some((i) => sameInstrument(i, dataset.instrumentId))
  ) {
    e(
      "INSTRUMENT_MISMATCH",
      "instruments",
      `The dataset is ${dataset.instrumentId}, which is not one of the strategy's instruments (${spec.instruments.join(", ")}).`,
      // A staged strategy's identity is the point of the workflow: a mismatch blocks it.
      spec.workflow ? "error" : "warning",
    );
  }
  if (range && dataset.firstOpenMs !== null && dataset.lastOpenMs !== null) {
    const dataEnd = dataset.lastOpenMs + dataset.intervalMs;
    if (range.startMs < dataset.firstOpenMs || range.endMs > dataEnd) {
      e(
        "RANGE_NOT_COVERED",
        "range",
        `The dataset covers ${new Date(dataset.firstOpenMs).toISOString()} to ${new Date(dataEnd).toISOString()}, which does not include the whole requested range. Missing bars are never filled in.`,
        spec.workflow ? "error" : "warning",
      );
    }
  }
  if (spec.workflow && dataset.firstOpenMs !== null && dataset.lastOpenMs !== null) {
    const setupTf = spec.contexts.find((c) => c.id === spec.workflow!.setup.context)?.timeframe;
    const ex = spec.workflow.expiry;
    if (setupTf) {
      const span =
        (dataset.lastOpenMs + dataset.intervalMs - dataset.firstOpenMs) /
        TIMEFRAMES[setupTf].durationMs;
      const needed = 2 + (ex?.kind === "bars" && ex.bars ? ex.bars : 0);
      if (span < needed) {
        e(
          "OVERLAP_TOO_SHORT",
          "workflow.setup",
          `The data spans about ${Math.floor(span)} ${setupTf} bars; a setup plus its validity window needs at least ${needed}. The backtest is blocked rather than run on too little history.`,
        );
      }
    }
  }
}

const norm = (s: string) => s.toUpperCase().replace(/[^A-Z0-9]/g, "");
function sameInstrument(spec: string, datasetId: string): boolean {
  const sym = datasetId.split(":").pop() ?? datasetId;
  return norm(spec) === norm(sym) || norm(spec) === norm(datasetId);
}

function capability(spec: StrategySpec, out: Diagnostic[]): void {
  const compiled = compileSpec(spec);
  for (const d of compiled.diagnostics) {
    if (["NO_EXECUTION_TIMEFRAME", "NO_DIRECTION", "NO_ENTRY"].includes(d.code)) continue; // readiness
    if ((WORKFLOW_UNSTATED_CODES as readonly string[]).includes(d.code)) {
      // An open decision: a question for the trader, not an engine limitation.
      out.push({
        stage: "readiness",
        severity: "error",
        code: d.code,
        path: d.path,
        message: d.message,
      });
      continue;
    }
    out.push({
      stage: "capability",
      severity: d.severity,
      code: d.code,
      path: d.path,
      message: d.message,
    });
  }
  if (spec.risk.maxConcurrentPositions !== 1) {
    out.push({
      stage: "capability",
      severity: "error",
      code: "PYRAMIDING",
      path: "risk.maxConcurrentPositions",
      message:
        "The engine holds one position at a time; pyramiding or multiple concurrent positions are not modelled.",
    });
  }
}

function readiness(spec: StrategySpec, out: Diagnostic[]): void {
  const e = (code: string, path: string, message: string) =>
    out.push({ stage: "readiness", severity: "error", code, path, message });
  if (!spec.name.trim()) e("NO_NAME", "name", "Give the strategy a name.");
  if (spec.direction === null) e("NO_DIRECTION", "direction", "Choose long or short.");
  if (!spec.entry && !spec.workflow) e("NO_ENTRY", "entry", "Add an entry condition.");
  if (!spec.risk.stop)
    e(
      "NO_STOP",
      "risk.stop",
      "Set a measurable stop-loss (otherwise the engine would use its own default).",
    );
  if (!spec.risk.target)
    e(
      "NO_TARGET",
      "risk.target",
      "Set a measurable take-profit (otherwise the engine would use its own default).",
    );
  for (const u of spec.unresolved) e("UNRESOLVED", u.path, u.question);
  for (const [path, o] of Object.entries(spec.origins)) {
    if (o.origin === "assumed")
      e("ASSUMPTION", path, `Not confirmed: ${o.detail ?? path}. Confirm or change it.`);
  }
}

export function validateSpec(
  spec: StrategySpec,
  dataset?: DatasetProfile,
  range?: RequestedRange,
): ValidationResult {
  const diagnostics: Diagnostic[] = [];
  structural(spec, diagnostics);
  if (diagnostics.some((d) => d.severity === "error")) {
    return { status: "structurally-invalid", diagnostics, valid: false, readyForBacktest: false };
  }
  semantic(spec, diagnostics);
  timeframe(spec, diagnostics);
  lookahead(spec, diagnostics);
  pine(spec, diagnostics);
  instrument(spec, diagnostics, dataset);
  if (dataset) data(spec, diagnostics, dataset, range);
  capability(spec, diagnostics);
  readiness(spec, diagnostics);

  const errors = diagnostics.filter((d) => d.severity === "error");
  const clarification = errors.some(
    (d) =>
      d.stage === "readiness" &&
      (d.code === "UNRESOLVED" ||
        d.code === "ASSUMPTION" ||
        (WORKFLOW_UNSTATED_CODES as readonly string[]).includes(d.code)),
  );
  let status: ValidationStatus = "validated";
  for (const [stage, s] of STATUS_ORDER) {
    if (errors.some((d) => d.stage === stage)) {
      status = s;
      break;
    }
  }
  if (status === "validated" && clarification) status = "needs-clarification";
  else if (status === "validated" && errors.some((d) => d.stage === "readiness"))
    status = "incomplete";
  // Valid as a strategy: no error outside the dataset-specific stage.
  const valid = errors.every((d) => d.stage === "data");
  const readyForBacktest = errors.length === 0 && !!dataset;
  if (status === "validated" && readyForBacktest) status = "ready-for-backtesting";
  return { status, diagnostics, valid, readyForBacktest };
}
