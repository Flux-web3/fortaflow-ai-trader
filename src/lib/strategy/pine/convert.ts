/**
 * Pine Script import: static analysis of the parse tree into the canonical strategy spec.
 *
 * NEVER EXECUTED. The script is tokenized and parsed (parser.ts) and this module reads the
 * tree symbolically. Nothing is evaluated: no eval, no Function, no runtime, no network. The
 * source text is not stored or logged; the spec keeps only its SHA-256 fingerprint and line
 * numbers for diagnostics.
 *
 * SUPPORTED SUBSET (each mapping is exact unless the report says "with warnings"):
 *   series     close, ta.ema(close, n), ta.sma(close, n), ta.rsi(close, n),
 *              ta.highest(high, n)[1] and ta.lowest(low, n)[1] (the engine's N-bar level
 *              excludes the current bar, as `[1]` does), numeric literals, input.* defaults
 *   compare    >, < (exact); >=, <= (with a warning: the engine has no "or equal");
 *              ta.crossover / ta.crossunder (prev <= / >= and now > / <);
 *              close > open and close < open (bullish / bearish candle)
 *   logic      and, or, not (the compiler accepts only a double negation)
 *   timeframes request.security(syminfo.tickerid, tf, expr[, lookahead=...]) for whole
 *              rules on one timeframe; see `securityContext` for the lookahead mapping
 *   orders     strategy.entry (market), strategy.close / close_all, strategy.exit with
 *              percent-of-entry stop= / limit=
 * Everything else is reported with its lines and a reason, never approximated.
 */
import { sha256 } from "@noble/hashes/sha2";
import type { Timeframe } from "../../types";
import { checkSelection } from "../spec/registry";
import type {
  ConditionNode,
  RuleSelection,
  StopRule,
  StrategySpec,
  TargetRule,
} from "../spec/types";
import { emptySpec, EXECUTION_CONTEXT_ID } from "../spec/types";
import { type Expr, parsePine, PineSyntaxError, type Stmt } from "./parser";

export type ConversionStatus =
  | "fully-mapped"
  | "mapped-with-warnings"
  | "needs-clarification"
  | "needs-manual-editing"
  | "unsupported"
  | "rejected";

export const CONVERSION_STATUS_LABEL: Readonly<Record<ConversionStatus, string>> = {
  "fully-mapped": "Fully mapped within the supported subset",
  "mapped-with-warnings": "Mapped with warnings",
  "needs-clarification": "Needs user clarification",
  "needs-manual-editing": "Needs manual editing",
  unsupported: "Unsupported",
  rejected: "Rejected",
};

export type FindingKind =
  | "mapped"
  | "warning"
  | "clarification"
  | "manual"
  | "unsupported"
  | "lookahead"
  | "repaint"
  | "info";

export interface ConversionFinding {
  kind: FindingKind;
  code: string;
  message: string;
  lines: [number, number];
}

export interface TimeframeRequest {
  lines: [number, number];
  timeframe: Timeframe | null;
  raw: string;
  lookahead: "on" | "off" | "default";
  historyOffset: number;
  mapped: { offset: number } | null;
  note: string;
}

export interface ConversionReport {
  status: ConversionStatus;
  statusLabel: string;
  scriptType: "strategy" | "indicator" | "library" | "unknown";
  version: number | null;
  fingerprint: string;
  findings: ConversionFinding[];
  timeframeRequests: TimeframeRequest[];
  orderSemantics: string[];
  /** Plain-language summary counts. */
  counts: Record<FindingKind, number>;
}

export interface ConvertOptions {
  /** The user confirmed they have the right to upload and process this script. */
  rightsConfirmed: boolean;
  executionTimeframe: Timeframe;
  instrument?: string;
}

export interface ConvertResult {
  report: ConversionReport;
  spec: StrategySpec | null;
}

const TF_STRINGS: Record<string, Timeframe> = {
  "1": "M1",
  "5": "M5",
  "15": "M15",
  "30": "M30",
  "60": "H1",
  "240": "H4",
  D: "D1",
  "1D": "D1",
  W: "W1",
  "1W": "W1",
};

const VISUAL_CALLS = new Set([
  "plot",
  "plotshape",
  "plotchar",
  "plotarrow",
  "plotcandle",
  "plotbar",
  "hline",
  "fill",
  "bgcolor",
  "barcolor",
  "label.new",
  "line.new",
  "box.new",
  "table.new",
  "alert",
  "alertcondition",
]);

const REALTIME_IDS = new Set([
  "barstate.isrealtime",
  "barstate.isnew",
  "barstate.islast",
  "barstate.isconfirmed",
  "timenow",
]);

type Ctx = { tf: Timeframe; offset: number } | null;

type Operand =
  | { kind: "close" }
  | { kind: "open" }
  | { kind: "ma"; ma: "ema" | "sma"; period: number }
  | { kind: "rsi"; period: number }
  | { kind: "level"; side: "high" | "low"; lookback: number }
  | { kind: "num"; value: number };

type Value =
  | { k: "series"; op: Operand; ctx: Ctx }
  | { k: "bool"; node: ConditionNode; ctx: Ctx | "mixed" }
  | { k: "str"; value: string }
  | { k: "tf"; tf: Timeframe | null; raw: string }
  | { k: "source"; name: "close" | "open" | "high" | "low" }
  | { k: "dir"; dir: "long" | "short" }
  | { k: "unknown"; reason: string; code: string; kind: FindingKind; reported?: boolean };

type Unknown = Extract<Value, { k: "unknown" }>;

const sameCtx = (a: Ctx, b: Ctx) =>
  (a === null && b === null) ||
  (a !== null && b !== null && a.tf === b.tf && a.offset === b.offset);

export function sourceFingerprint(source: string): string {
  return Array.from(sha256(new TextEncoder().encode(source)), (b) =>
    b.toString(16).padStart(2, "0"),
  ).join("");
}

export function convertPine(source: string, options: ConvertOptions): ConvertResult {
  const fingerprint = sourceFingerprint(source);
  const findings: ConversionFinding[] = [];
  const requests: TimeframeRequest[] = [];
  const order: string[] = [];
  const add = (kind: FindingKind, code: string, message: string, lines: [number, number]): void => {
    findings.push({ kind, code, message, lines });
  };

  const finish = (
    status: ConversionStatus,
    scriptType: ConversionReport["scriptType"],
    version: number | null,
    spec: StrategySpec | null,
  ): ConvertResult => {
    const counts = {
      mapped: 0,
      warning: 0,
      clarification: 0,
      manual: 0,
      unsupported: 0,
      lookahead: 0,
      repaint: 0,
      info: 0,
    } as Record<FindingKind, number>;
    for (const f of findings) counts[f.kind] += 1;
    return {
      report: {
        status,
        statusLabel: CONVERSION_STATUS_LABEL[status],
        scriptType,
        version,
        fingerprint,
        findings,
        timeframeRequests: requests,
        orderSemantics: order,
        counts,
      },
      spec,
    };
  };

  if (!options.rightsConfirmed) {
    add(
      "unsupported",
      "RIGHTS",
      "Confirm you have the right to upload and process this script before it is analysed.",
      [0, 0],
    );
    return finish("rejected", "unknown", null, null);
  }

  let parsed;
  try {
    parsed = parsePine(source);
  } catch (error) {
    if (error instanceof PineSyntaxError) {
      add("unsupported", "SYNTAX", error.message, [error.loc.line, error.loc.line]);
      return finish("rejected", "unknown", null, null);
    }
    throw error;
  }
  for (const e of parsed.errors) add("manual", "SYNTAX", e.message, [e.line, e.line]);

  const version = parsed.version;
  if (typeof version !== "number") {
    add(
      "unsupported",
      "VERSION",
      "The script has no //@version annotation. Pine without one is version 1, which is not supported. Pine v5 and v6 are.",
      [1, 1],
    );
    return finish("unsupported", "unknown", null, null);
  }
  if (version < 5) {
    add(
      "unsupported",
      "VERSION",
      `Pine v${version} is not supported (its function names differ). Convert the script to v5 or v6 first.`,
      [parsed.versionLine ?? 1, parsed.versionLine ?? 1],
    );
    return finish("unsupported", "unknown", version, null);
  }
  if (version > 6) {
    add(
      "warning",
      "VERSION",
      `Pine v${version} is newer than the analysed subset (v5/v6); constructs are checked against v6 semantics.`,
      [parsed.versionLine ?? 1, parsed.versionLine ?? 1],
    );
  }

  // Declaration.
  let scriptType: ConversionReport["scriptType"] = "unknown";
  let title = "";
  const decl = parsed.body.find(
    (s): s is Extract<Stmt, { type: "expr" }> =>
      s.type === "expr" &&
      s.expr.type === "call" &&
      ["strategy", "indicator", "library"].includes(s.expr.callee),
  );
  if (decl && decl.expr.type === "call") {
    scriptType = decl.expr.callee as "strategy" | "indicator" | "library";
    const t = decl.expr.args[0] ?? decl.expr.named["title"];
    if (t?.type === "str") title = t.value;
  }
  if (scriptType === "library") {
    add(
      "unsupported",
      "LIBRARY",
      "A library exports functions for other scripts and has no strategy to import.",
      [decl!.loc.line, decl!.endLine],
    );
    return finish("rejected", "library", version, null);
  }
  if (scriptType === "unknown") {
    add(
      "unsupported",
      "DECLARATION",
      "No strategy(), indicator() or library() declaration was found.",
      [1, 1],
    );
    return finish("unsupported", "unknown", version, null);
  }

  const env = new Map<string, Value>();
  const stateful = new Set<string>();
  const ctxs = new Map<string, Ctx>();
  let nodeSeq = 0;
  const nid = (p: string) => `${p}${(nodeSeq += 1)}`;

  // Entry/exit collection.
  const entries: { dir: "long" | "short"; node: ConditionNode | null; lines: [number, number] }[] =
    [];
  const exits: { node: ConditionNode | null; lines: [number, number] }[] = [];
  let stop: StopRule | null = null;
  let target: TargetRule | null = null;

  const unknown = (code: string, reason: string, kind: FindingKind = "unsupported"): Unknown => ({
    k: "unknown",
    reason,
    code,
    kind,
  });

  function num(e: Expr): number | null {
    if (e.type === "num") return e.value;
    if (e.type === "unary" && e.op === "-" && e.arg.type === "num") return -e.arg.value;
    const v = e.type === "id" ? env.get(e.name) : e.type === "call" ? evalCall(e) : null;
    if (v && v.k === "series" && v.op.kind === "num") return v.op.value;
    return null;
  }

  function evalExpr(e: Expr): Value {
    switch (e.type) {
      case "num":
        return { k: "series", op: { kind: "num", value: e.value }, ctx: null };
      case "str":
        return { k: "str", value: e.value };
      case "bool":
      case "na":
      case "color":
      case "tuple":
        return unknown("EXPRESSION", `This ${e.type} value has no strategy meaning here.`);
      case "id": {
        if (["close", "open", "high", "low"].includes(e.name)) {
          return e.name === "close"
            ? { k: "series", op: { kind: "close" }, ctx: null }
            : e.name === "open"
              ? { k: "series", op: { kind: "open" }, ctx: null }
              : { k: "source", name: e.name as "high" | "low" };
        }
        if (e.name === "strategy.long") return { k: "dir", dir: "long" };
        if (e.name === "strategy.short") return { k: "dir", dir: "short" };
        if (e.name === "syminfo.tickerid" || e.name === "syminfo.ticker")
          return { k: "str", value: "__self__" };
        if (e.name === "timeframe.period")
          return { k: "tf", tf: options.executionTimeframe, raw: "timeframe.period" };
        if (REALTIME_IDS.has(e.name)) {
          add(
            "repaint",
            "REALTIME_STATE",
            `${e.name} behaves differently on historical and realtime bars; rules using it repaint and are not converted.`,
            [e.loc.line, e.loc.line],
          );
          return {
            ...unknown("REPAINT", `${e.name} is realtime-only state.`, "repaint"),
            reported: true,
          };
        }
        if (stateful.has(e.name))
          return unknown(
            "STATEFUL",
            `"${e.name}" is reassigned with := or declared var, so its value depends on bar-by-bar state that is not converted. Build the sequence as a staged workflow instead.`,
            "manual",
          );
        const v = env.get(e.name);
        return (
          v ??
          unknown(
            "UNKNOWN_NAME",
            `"${e.name}" is not a supported built-in or a variable this import could resolve.`,
          )
        );
      }
      case "hist": {
        const off = num(e.offset);
        const t = e.target;
        if (
          off === 1 &&
          t.type === "call" &&
          (t.callee === "ta.highest" || t.callee === "ta.lowest")
        ) {
          const src = t.args[0];
          const n = t.args[1] ? num(t.args[1]) : null;
          const want = t.callee === "ta.highest" ? "high" : "low";
          if (src?.type === "id" && src.name === want && n !== null) {
            return { k: "series", op: { kind: "level", side: want, lookback: n }, ctx: null };
          }
          return unknown(
            "LEVEL",
            `${t.callee} is supported only on ${want} with a fixed length, read one bar back.`,
          );
        }
        return unknown(
          "HISTORY",
          "History references ([n]) are supported only for ta.highest(high, n)[1] and ta.lowest(low, n)[1], and as the request.security offset.",
          "manual",
        );
      }
      case "unary": {
        const v = evalExpr(e.arg);
        if (e.op === "not") {
          if (v.k !== "bool")
            return v.k === "unknown" ? v : unknown("LOGIC", "not applies to a condition.");
          return { k: "bool", node: { kind: "not", id: nid("n"), child: v.node }, ctx: v.ctx };
        }
        if (e.op === "-" && v.k === "series" && v.op.kind === "num")
          return { k: "series", op: { kind: "num", value: -v.op.value }, ctx: null };
        return unknown("EXPRESSION", "Arithmetic on series is not converted.", "manual");
      }
      case "binary":
        return evalBinary(e);
      case "ternary":
        return unknown("TERNARY", "Conditional (?:) expressions are not converted.", "manual");
      case "call":
        return evalCall(e);
    }
  }

  function evalBinary(e: Extract<Expr, { type: "binary" }>): Value {
    if (e.op === "and" || e.op === "or") {
      const a = evalExpr(e.left);
      const b = evalExpr(e.right);
      if (a.k === "unknown") return a;
      if (b.k === "unknown") return b;
      if (a.k !== "bool" || b.k !== "bool")
        return unknown("LOGIC", `${e.op} needs two conditions.`);
      const ctx =
        a.ctx === "mixed" || b.ctx === "mixed" ? "mixed" : sameCtx(a.ctx, b.ctx) ? a.ctx : "mixed";
      const kind = e.op === "and" ? "all" : "any";
      const flat = (n: ConditionNode) => (n.kind === kind ? n.children : [n]);
      return {
        k: "bool",
        node: {
          kind,
          id: nid(kind === "all" ? "g" : "o"),
          children: [...flat(a.node), ...flat(b.node)],
        },
        ctx,
      };
    }
    const cmp: Record<string, "above" | "below"> = {
      ">": "above",
      "<": "below",
      ">=": "above",
      "<=": "below",
    };
    if (e.op in cmp) {
      if (e.op === ">=" || e.op === "<=") {
        add(
          "warning",
          "OR_EQUAL",
          `"${e.op}" is mapped to "${e.op[0]}": the engine has no "or equal" comparison, so the two differ only when the values are exactly equal.`,
          [e.loc.line, e.loc.line],
        );
      }
      return compare(e.left, e.right, cmp[e.op]!, e.loc.line);
    }
    if (e.op === "==" || e.op === "!=") {
      return unknown(
        "EQUALITY",
        `"${e.op}" is not converted: the engine's "equals" is a tolerance test, not exact equality.`,
      );
    }
    return unknown("ARITHMETIC", `Arithmetic (${e.op}) on series is not converted.`, "manual");
  }

  function evalCall(e: Extract<Expr, { type: "call" }>): Value {
    const c = e.callee;
    const arg = (i: number, name: string) => e.args[i] ?? e.named[name];
    if (c.startsWith("input")) {
      const def = arg(0, "defval");
      if (!def) return unknown("INPUT", "An input with no default value cannot be imported.");
      const v = evalExpr(def);
      add(
        "info",
        "INPUT_DEFAULT",
        `Input "${strOf(arg(1, "title")) ?? c}" imported at its default value; change it in the builder if you used another.`,
        [e.loc.line, e.loc.line],
      );
      if (c === "input.timeframe" && v.k === "str")
        return { k: "tf", tf: TF_STRINGS[v.value] ?? null, raw: v.value };
      return v;
    }
    if (c === "ta.ema" || c === "ta.sma" || c === "ta.rsi") {
      const src = arg(0, "source");
      const n = arg(1, "length");
      const length = n ? num(n) : null;
      const sv = src ? evalExpr(src) : null;
      if (!(sv && sv.k === "series" && sv.op.kind === "close"))
        return unknown("SOURCE", `${c} is supported on close only.`, "manual");
      if (length === null || !Number.isInteger(length))
        return unknown("LENGTH", `${c} needs a fixed whole-number length.`, "manual");
      if (c === "ta.rsi") return { k: "series", op: { kind: "rsi", period: length }, ctx: null };
      if (c === "ta.ema")
        add(
          "info",
          "EMA_SEED",
          "ta.ema is mapped to the engine EMA (seeded with an SMA of the first n bars); early bars of the series can differ slightly from TradingView's until the seed washes out.",
          [e.loc.line, e.loc.line],
        );
      return {
        k: "series",
        op: { kind: "ma", ma: c === "ta.ema" ? "ema" : "sma", period: length },
        ctx: null,
      };
    }
    if (c === "ta.highest" || c === "ta.lowest") {
      return unknown(
        "LEVEL_CURRENT_BAR",
        `${c} without [1] includes the current bar; the engine's N-bar level excludes it. Use ${c}(…)[1] for an exact mapping.`,
        "manual",
      );
    }
    if (c === "ta.crossover" || c === "ta.crossunder") {
      const a = e.args[0];
      const b = e.args[1];
      if (!a || !b) return unknown("ARGS", `${c} needs two series.`);
      return compare(a, b, c === "ta.crossover" ? "crosses_above" : "crosses_below", e.loc.line);
    }
    if (c === "request.security") return security(e);
    if (c === "request.security_lower_tf") {
      return unknown(
        "LOWER_TF",
        "request.security_lower_tf reads intrabar data, which this engine does not have and does not invent.",
      );
    }
    if (c.startsWith("request."))
      return unknown("REQUEST", `${c} requests external data, which is not imported.`);
    return unknown("CALL", `${c}() is not in the supported subset.`);
  }

  function security(e: Extract<Expr, { type: "call" }>): Value {
    const lines: [number, number] = [e.loc.line, e.loc.line];
    const sym = e.args[0] ?? e.named["symbol"];
    const tfE = e.args[1] ?? e.named["timeframe"];
    let exprE = e.args[2] ?? e.named["expression"];
    const symV = sym ? evalExpr(sym) : null;
    if (!(symV && symV.k === "str" && symV.value === "__self__")) {
      const raw = sym?.type === "str" ? sym.value : "another symbol";
      return unknown(
        "OTHER_SYMBOL",
        `request.security on ${raw}: every rule must read the strategy's own instrument (syminfo.tickerid).`,
      );
    }
    const tfV = tfE ? evalExpr(tfE) : null;
    const raw = tfV?.k === "str" ? tfV.value : tfV?.k === "tf" ? tfV.raw : "?";
    const tf = tfV?.k === "str" ? (TF_STRINGS[tfV.value] ?? null) : tfV?.k === "tf" ? tfV.tf : null;
    const gaps = e.named["gaps"];
    const la = e.named["lookahead"];
    const lookahead: TimeframeRequest["lookahead"] = !la
      ? "default"
      : la.type === "id" && la.name === "barmerge.lookahead_on"
        ? "on"
        : "off";
    let historyOffset = 0;
    if (exprE && exprE.type === "hist") {
      const off = num(exprE.offset);
      if (off !== null && Number.isInteger(off) && off >= 0) {
        historyOffset = off;
        exprE = exprE.target;
      }
    }
    const request: TimeframeRequest = {
      lines,
      timeframe: tf,
      raw,
      lookahead,
      historyOffset,
      mapped: null,
      note: "",
    };
    requests.push(request);
    if (!tf) {
      request.note = `Timeframe "${raw}" is not one of M1, M5, M15, M30, H1, H4, D1, W1.`;
      return unknown("TIMEFRAME", request.note);
    }
    if (gaps && gaps.type === "id" && gaps.name === "barmerge.gaps_on") {
      request.note =
        "gaps_on returns na between higher-timeframe closes; the engine holds the last completed value, so the semantics differ.";
      return unknown("GAPS_ON", request.note);
    }
    // Lookahead mapping (TradingView's documented historical semantics; not re-verified
    // against the live documentation in this session — see the PR notes):
    //   lookahead_on  + expr[1]  -> previous completed bar, no future data: offset n-1
    //   lookahead_on  + expr     -> the bar's FINAL value before it closes: LOOKAHEAD
    //   lookahead_off + expr[n]  -> on history, the last completed bar, n further back
    //   lookahead_off + expr     -> same as expr[0] on history; repaints in realtime
    let offset: number;
    if (lookahead === "on") {
      if (historyOffset === 0) {
        request.note =
          "lookahead_on without [1] reads the higher-timeframe bar's final value before it has closed (future data on historical bars).";
        add("lookahead", "LOOKAHEAD", request.note, lines);
        return { ...unknown("LOOKAHEAD", request.note, "lookahead"), reported: true };
      }
      offset = historyOffset - 1;
    } else {
      offset = historyOffset;
      if (historyOffset === 0) {
        add(
          "repaint",
          "REALTIME_REPAINT",
          "Without [1] and lookahead_on, request.security repaints on realtime bars. On historical bars it equals the last completed bar, which is what the backtest uses.",
          lines,
        );
      }
    }
    if (offset > 10) {
      request.note = "More than 10 completed bars back is not supported.";
      return unknown("OFFSET", request.note, "manual");
    }
    if (tf === options.executionTimeframe && offset === 0) {
      request.mapped = { offset: 0 };
      request.note = "Same timeframe as execution: read directly.";
      return exprE ? evalExpr(exprE) : unknown("ARGS", "request.security needs an expression.");
    }
    if (!exprE) return unknown("ARGS", "request.security needs an expression.");
    const inner = evalExpr(exprE);
    if (inner.k === "unknown") {
      request.note = `Expression not converted: ${inner.reason}`;
      return inner;
    }
    const ctx: Ctx = { tf, offset };
    if (inner.k === "bool") {
      if (inner.ctx !== null)
        return unknown("NESTED_SECURITY", "Nested request.security calls are not converted.");
      request.mapped = { offset };
      request.note = `Whole rule evaluated on completed ${tf} bars${offset ? `, ${offset} back` : ""}.`;
      return { k: "bool", node: retag(inner.node, ctxId(ctx)), ctx };
    }
    if (inner.k === "series") {
      request.mapped = { offset };
      request.note = `Series on completed ${tf} bars${offset ? `, ${offset} back` : ""}.`;
      return { k: "series", op: inner.op, ctx };
    }
    return unknown("EXPRESSION", "request.security returns a value this import cannot use.");
  }

  function ctxId(ctx: Ctx): string {
    if (!ctx) return EXECUTION_CONTEXT_ID;
    const id = `pine-${ctx.tf.toLowerCase()}${ctx.offset ? `-o${ctx.offset}` : ""}`;
    ctxs.set(id, ctx);
    return id;
  }

  function retag(node: ConditionNode, context: string): ConditionNode {
    switch (node.kind) {
      case "rule":
      case "pattern":
        return { ...node, context };
      case "all":
      case "any":
        return { ...node, children: node.children.map((c) => retag(c, context)) };
      case "not":
        return { ...node, child: retag(node.child, context) };
      case "text":
        return node;
    }
  }

  function compare(
    le: Expr,
    re: Expr,
    operator: "above" | "below" | "crosses_above" | "crosses_below",
    line: number,
  ): Value {
    const a = evalExpr(le);
    const b = evalExpr(re);
    if (a.k === "unknown") return a;
    if (b.k === "unknown") return b;
    if (a.k !== "series" || b.k !== "series")
      return unknown("COMPARE", "Only price and indicator series can be compared.");
    const ctxA = a.op.kind === "num" ? b.ctx : a.ctx;
    const ctxB = b.op.kind === "num" ? a.ctx : b.ctx;
    if (!sameCtx(ctxA, ctxB)) {
      return unknown(
        "MIXED_TIMEFRAMES",
        "This compares values from two different timeframes. The engine evaluates each rule on one timeframe; put the whole comparison inside one request.security call.",
        "manual",
      );
    }
    // close vs open is a candle pattern, not an indicator rule.
    if (
      (operator === "above" || operator === "below") &&
      a.op.kind === "close" &&
      b.op.kind === "open"
    ) {
      return {
        k: "bool",
        node: {
          kind: "pattern",
          id: nid("p"),
          pattern: operator === "above" ? "bullish candle" : "bearish candle",
          context: ctxId(ctxA),
        },
        ctx: ctxA,
      };
    }
    if (
      (operator === "above" || operator === "below") &&
      a.op.kind === "open" &&
      b.op.kind === "close"
    ) {
      return {
        k: "bool",
        node: {
          kind: "pattern",
          id: nid("p"),
          pattern: operator === "above" ? "bearish candle" : "bullish candle",
          context: ctxId(ctxA),
        },
        ctx: ctxA,
      };
    }
    const flip = {
      above: "below",
      below: "above",
      crosses_above: "crosses_below",
      crosses_below: "crosses_above",
    } as const;
    const selection =
      selectionFor(a.op, b.op, operator) ?? selectionFor(b.op, a.op, flip[operator]);
    if (!selection)
      return unknown(
        "COMPARE",
        "This comparison has no equivalent in the rule vocabulary.",
        "manual",
      );
    const problems = checkSelection(selection);
    if (problems.length) {
      return unknown(
        "PARAMETER",
        `${problems.map((p) => p.message).join(" ")} (line ${line})`,
        "manual",
      );
    }
    return {
      k: "bool",
      node: { kind: "rule", id: nid("r"), selection, context: ctxId(ctxA) },
      ctx: ctxA,
    };
  }

  function strOf(e: Expr | undefined): string | null {
    return e?.type === "str" ? e.value : null;
  }

  function strategySettings(call: Extract<Expr, { type: "call" }>, line: number, end: number) {
    const lines: [number, number] = [line, end];
    order.push(
      "Market orders fill at the open of the bar after the signal bar closes — the same as Pine's default broker emulator.",
    );
    order.push(
      "When a bar touches both the stop and the target, the engine assumes the stop was hit first; Pine's emulator infers an intrabar path, so such bars can resolve differently.",
    );
    const n = call.named;
    const pyr = n["pyramiding"] ? num(n["pyramiding"]) : null;
    if (pyr !== null && pyr > 1)
      add(
        "unsupported",
        "PYRAMIDING",
        `pyramiding=${pyr}: the engine holds one position at a time.`,
        lines,
      );
    const poc = n["process_orders_on_close"];
    if (poc?.type === "bool" && poc.value)
      add(
        "unsupported",
        "ORDERS_ON_CLOSE",
        "process_orders_on_close=true fills at the signal bar's close; the engine fills at the next bar's open. Results would differ, so this is not imported as equivalent.",
        lines,
      );
    const tick = n["calc_on_every_tick"];
    if (tick?.type === "bool" && tick.value)
      add(
        "repaint",
        "EVERY_TICK",
        "calc_on_every_tick affects realtime bars only; the historical backtest is unaffected.",
        lines,
      );
    for (const k of ["commission_type", "commission_value", "slippage"]) {
      if (n[k])
        add(
          "info",
          "COSTS",
          `${k} is not imported: the engine applies its own instrument cost model, shown on every result.`,
          lines,
        );
    }
    if (n["default_qty_type"] || n["default_qty_value"] || n["initial_capital"]) {
      add(
        "clarification",
        "SIZING",
        "Pine position sizing is not imported. FortaFlow sizes each trade from a risk percentage and the stop distance. What risk per trade should this strategy use?",
        lines,
      );
    }
  }

  function selectionFor(
    l: Operand,
    r: Operand,
    operator: RuleSelection["operator"],
  ): RuleSelection | null {
    if (l.kind === "close" && r.kind === "ma")
      return {
        indicatorId: "price",
        params: {},
        operator,
        valueId: r.ma,
        valueParams: { period: r.period },
      };
    if (l.kind === "close" && r.kind === "level")
      return {
        indicatorId: "levels",
        params: {},
        operator,
        valueId: `swing-${r.side}`,
        valueParams: { lookback: r.lookback },
      };
    if (l.kind === "ma" && r.kind === "ma")
      return {
        indicatorId: l.ma,
        params: { period: l.period },
        operator,
        valueId: r.ma,
        valueParams: { period: r.period },
      };
    if (l.kind === "ma" && r.kind === "close")
      return {
        indicatorId: l.ma,
        params: { period: l.period },
        operator,
        valueId: "price",
        valueParams: {},
      };
    if (l.kind === "rsi" && r.kind === "num")
      return {
        indicatorId: "rsi",
        params: { period: l.period },
        operator,
        valueId: "level",
        valueParams: { level: r.value },
      };
    return null;
  }

  function cond(e: Expr, lines: [number, number]): ConditionNode | null {
    const v = evalExpr(e);
    if (v.k === "bool") {
      // and/or across timeframes is fine: each rule is evaluated on its own timeframe.
      add("mapped", "CONDITION", "Condition converted.", lines);
      return v.node;
    }
    if (v.k === "unknown") {
      if (v.reported) {
        // Already reported where it was found; still marks the rule as not converted.
        add(
          "manual",
          "NOT_CONVERTED",
          "This condition was not converted (see the finding above).",
          lines,
        );
      } else add(v.kind, v.code, v.reason, lines);
    } else add("unsupported", "CONDITION", "This is not a condition.", lines);
    return null;
  }

  function andNodes(parts: (ConditionNode | null)[]): ConditionNode | null | "failed" {
    if (parts.some((p) => p === null)) return "failed";
    const ok = parts as ConditionNode[];
    if (ok.length === 0) return null;
    return ok.length === 1 ? ok[0]! : { kind: "all", id: nid("g"), children: ok };
  }

  function orderCall(
    call: Extract<Expr, { type: "call" }>,
    guards: (ConditionNode | null)[],
    lines: [number, number],
  ) {
    const when = call.named["when"];
    const guard = when ? [...guards, cond(when, lines)] : guards;
    const node = andNodes(guard);
    if (call.callee === "strategy.entry") {
      const d = call.args[1] ?? call.named["direction"];
      const dv = d ? evalExpr(d) : null;
      if (!(dv && dv.k === "dir"))
        return add(
          "unsupported",
          "DIRECTION",
          "strategy.entry direction must be strategy.long or strategy.short.",
          lines,
        );
      for (const k of ["limit", "stop", "oca_name", "qty"]) {
        if (call.named[k])
          add(
            k === "qty" ? "info" : "unsupported",
            k === "qty" ? "QTY" : "ORDER_TYPE",
            k === "qty"
              ? "qty on the entry is not imported (sizing is by risk)."
              : `strategy.entry ${k}= is not supported: the engine places market entries only.`,
            lines,
          );
      }
      if (call.named["limit"] || call.named["stop"]) return;
      if (node === "failed")
        return add(
          "manual",
          "ENTRY",
          `This ${dv.dir} entry was not imported because its condition was not converted.`,
          lines,
        );
      if (node === null)
        return add(
          "manual",
          "ENTRY",
          "An unconditional entry fires on every bar; not imported.",
          lines,
        );
      entries.push({ dir: dv.dir, node, lines });
      add(
        "mapped",
        "ENTRY",
        `${dv.dir === "long" ? "Long" : "Short"} market entry converted.`,
        lines,
      );
      return;
    }
    if (call.callee === "strategy.close" || call.callee === "strategy.close_all") {
      if (node === "failed")
        return add(
          "manual",
          "EXIT",
          "This exit was not imported because its condition was not converted.",
          lines,
        );
      if (node === null)
        return add("manual", "EXIT", "An unconditional close is not imported.", lines);
      exits.push({ node, lines });
      add("mapped", "EXIT", "Signal exit converted (closes at the bar's close).", lines);
      return;
    }
    if (call.callee === "strategy.exit") {
      const pct = (e: Expr | undefined, sign: 1 | -1): number | null => {
        // strategy.position_avg_price * (1 - x)  |  strategy.position_avg_price * (1 + x)
        if (!e || e.type !== "binary" || e.op !== "*") return null;
        const [p, f] =
          e.left.type === "id" && e.left.name === "strategy.position_avg_price"
            ? [e.left, e.right]
            : [e.right, e.left];
        if (!(p.type === "id" && p.name === "strategy.position_avg_price")) return null;
        if (f.type !== "binary" || f.left.type !== "num" || f.left.value !== 1) return null;
        if (f.op !== (sign < 0 ? "-" : "+")) return null;
        const x = num(f.right);
        return x !== null && x > 0 ? x * 100 : null;
      };
      const dirs = new Set(entries.map((x) => x.dir));
      const long = !dirs.has("short");
      const s = pct(call.named["stop"], long ? -1 : 1);
      const t = pct(call.named["limit"], long ? 1 : -1);
      if (s !== null) stop = { kind: "percent", pct: Number(s.toFixed(6)) };
      if (t !== null) target = { kind: "percent", pct: Number(t.toFixed(6)) };
      for (const k of ["loss", "profit", "trail_points", "trail_offset", "trail_price"]) {
        if (call.named[k])
          add(
            "clarification",
            "EXIT_TICKS",
            `strategy.exit ${k}= is in ticks or a trailing rule, which is not imported. What should the ${k.startsWith("trail") ? "trailing rule" : k === "loss" ? "stop" : "target"} be?`,
            lines,
          );
      }
      if ((call.named["stop"] && s === null) || (call.named["limit"] && t === null)) {
        add(
          "manual",
          "EXIT_PRICE",
          "strategy.exit stop/limit is imported only in the form strategy.position_avg_price * (1 ± x).",
          lines,
        );
      }
      if (s !== null || t !== null)
        add("mapped", "EXIT", "Percentage stop/target converted.", lines);
      if (guards.length)
        add(
          "warning",
          "EXIT_GUARD",
          "The stop/target is applied to every trade; the condition around strategy.exit was not imported.",
          lines,
        );
      return;
    }
    add(
      "unsupported",
      "ORDER",
      `${call.callee} is not supported (the engine places market entries and signal/stop/target exits only).`,
      lines,
    );
  }

  function walk(body: Stmt[], guards: (ConditionNode | null)[], scopeLine?: number) {
    for (const s of body) {
      const lines: [number, number] = [s.loc.line, s.endLine];
      // An order inside an if block is reported from the if line, where its condition is.
      const orderLines: [number, number] = [
        Math.min(scopeLine ?? s.loc.line, s.loc.line),
        s.endLine,
      ];
      switch (s.type) {
        case "assign": {
          if (s.mode) {
            for (const n of s.names) stateful.add(n);
            add(
              s.mode === "varip" ? "repaint" : "manual",
              s.mode === "varip" ? "VARIP" : "STATEFUL",
              s.mode === "varip"
                ? `varip ${s.names.join(", ")} keeps intrabar state on realtime bars and repaints.`
                : `var ${s.names.join(", ")} carries state from bar to bar. Rules that depend on it are not converted; build a setup → confluence → entry sequence as a staged workflow instead.`,
              lines,
            );
            break;
          }
          if (s.names.length !== 1) {
            add("unsupported", "TUPLE", "Tuple assignments are not converted.", lines);
            for (const n of s.names) env.set(n, unknown("TUPLE", "Assigned from a tuple."));
            break;
          }
          if (guards.length) {
            add(
              "manual",
              "SCOPED",
              `"${s.names[0]}" is assigned inside an if block; its value depends on that branch and is not converted.`,
              lines,
            );
            env.set(s.names[0]!, unknown("SCOPED", "Assigned conditionally.", "manual"));
            break;
          }
          {
            // Report an unconvertible value once, where it is defined, even if no order uses
            // it; a use site then says only that its condition was not converted.
            const v = evalExpr(s.value);
            if (v.k === "unknown" && !v.reported) {
              add(v.kind, v.code, `${s.names[0]}: ${v.reason}`, lines);
              env.set(s.names[0]!, { ...v, reported: true });
            } else env.set(s.names[0]!, v);
          }
          break;
        }
        case "reassign":
          stateful.add(s.name);
          add(
            "manual",
            "STATEFUL",
            `"${s.name}" is reassigned with ${s.op}, so its value is bar-by-bar state that is not converted. A staged workflow can express setup → confluence → entry sequences directly.`,
            lines,
          );
          break;
        case "if": {
          const c = cond(s.cond, [s.loc.line, s.loc.line]);
          walk(s.then, [...guards, c], scopeLine ?? s.loc.line);
          if (s.else) {
            add(
              "manual",
              "ELSE",
              "else branches are not converted (they would need a negated condition).",
              lines,
            );
          }
          break;
        }
        case "expr": {
          const e = s.expr;
          if (e.type !== "call") {
            add("info", "IGNORED", "Statement with no effect on trading; ignored.", lines);
            break;
          }
          if (["strategy", "indicator", "library"].includes(e.callee)) break;
          if (e.callee.startsWith("strategy.")) {
            orderCall(e, guards, orderLines);
            break;
          }
          if (VISUAL_CALLS.has(e.callee)) {
            add("info", "VISUAL", `${e.callee}() is display or alerting only; ignored.`, lines);
            break;
          }
          add("unsupported", "CALL", `${e.callee}() is not in the supported subset.`, lines);
          break;
        }
        case "func":
          add("unsupported", "FUNCTION", `User function ${s.name}() is not converted.`, lines);
          env.set(s.name, unknown("FUNCTION", "User functions are not converted."));
          break;
        case "import":
          add("unsupported", "IMPORT", `Library import ${s.path} is not supported.`, lines);
          break;
        case "unsupported":
          add("unsupported", "CONSTRUCT", `"${s.keyword}" blocks are not converted.`, lines);
          break;
      }
    }
  }

  if (decl && decl.expr.type === "call" && scriptType === "strategy") {
    strategySettings(decl.expr, decl.loc.line, decl.endLine);
  }
  walk(parsed.body, []);

  // Build the spec.
  const spec = emptySpec("pine", options.executionTimeframe);
  spec.name = title || "Imported Pine script";
  spec.description = `Imported from a Pine v${version} ${scriptType}.`;
  spec.creation = {
    method: "pine",
    methodsUsed: ["pine"],
    pine: { fingerprint, version, scriptType },
  };
  spec.origins["creation"] = {
    origin: "pine",
    detail: `Pine v${version} ${scriptType}, SHA-256 ${fingerprint.slice(0, 12)}…`,
  };
  if (options.instrument) {
    spec.instruments = [options.instrument];
    spec.origins["instruments"] = { origin: "user" };
  } else {
    spec.unresolved.push({
      path: "instruments",
      question: "Which instrument should this imported strategy trade?",
    });
  }
  for (const [id, ctx] of ctxs) {
    if (!ctx) continue;
    spec.contexts.push({
      id,
      timeframe: ctx.tf,
      role: "confirmation",
      policy: { mode: "confirmed", offset: ctx.offset },
      source: "aggregate-from-execution",
    });
  }
  for (const f of findings) {
    if (["unsupported", "manual", "lookahead"].includes(f.kind)) {
      spec.unsupported.push({
        path: `pine.L${f.lines[0]}`,
        text: f.message,
        reason: f.kind === "lookahead" ? "LOOKAHEAD" : f.code,
        lines: f.lines,
      });
    }
    if (f.kind === "repaint" && f.code !== "REALTIME_REPAINT" && f.code !== "EVERY_TICK") {
      spec.unsupported.push({
        path: `pine.L${f.lines[0]}`,
        text: f.message,
        reason: `REPAINT:${f.code}`,
        lines: f.lines,
      });
    }
    if (f.kind === "clarification")
      spec.unresolved.push({ path: `pine.L${f.lines[0]}`, question: f.message });
  }

  const dirs = new Set(entries.map((e) => e.dir));
  if (dirs.size > 1) {
    add(
      "manual",
      "BOTH_DIRECTIONS",
      "The script enters both long and short. A FortaFlow strategy trades one direction; import it twice, once per direction.",
      entries[0]!.lines,
    );
    spec.unsupported.push({
      path: "direction",
      text: "Both long and short entries.",
      reason: "BOTH_DIRECTIONS",
    });
    spec.unresolved.push({
      path: "direction",
      question: "This script trades both directions. Which direction should this strategy keep?",
    });
  } else if (dirs.size === 1) {
    spec.direction = [...dirs][0]!;
    spec.origins["direction"] = { origin: "pine", lines: entries[0]!.lines };
  }
  const chosen = dirs.size === 1 ? entries : [];
  if (chosen.length) {
    spec.entry =
      chosen.length === 1
        ? chosen[0]!.node
        : { kind: "any", id: nid("o"), children: chosen.map((e) => e.node!) };
    spec.origins["entry"] = {
      origin: "pine",
      lines: [
        Math.min(...chosen.map((e) => e.lines[0])),
        Math.max(...chosen.map((e) => e.lines[1])),
      ],
    };
  }
  if (exits.length) {
    spec.exit =
      exits.length === 1
        ? exits[0]!.node
        : { kind: "any", id: nid("o"), children: exits.map((e) => e.node!) };
    spec.origins["exit"] = {
      origin: "pine",
      lines: [Math.min(...exits.map((e) => e.lines[0])), Math.max(...exits.map((e) => e.lines[1]))],
    };
  }
  if (stop) {
    spec.risk.stop = stop;
    spec.origins["risk.stop"] = { origin: "pine" };
  }
  if (target) {
    spec.risk.target = target;
    spec.origins["risk.target"] = { origin: "pine" };
  }
  if (scriptType === "strategy" && !stop)
    spec.unresolved.push({
      path: "risk.stop",
      question:
        "The script sets no percentage stop the import can read. What is the stop-loss rule?",
    });
  if (scriptType === "strategy" && !target)
    spec.unresolved.push({
      path: "risk.target",
      question:
        "The script sets no percentage target the import can read. What is the take-profit rule?",
    });
  if (scriptType === "indicator") {
    add(
      "clarification",
      "INDICATOR",
      "This is an indicator: it places no orders. Choose which of its conditions should be the entry, and the direction.",
      decl ? [decl.loc.line, decl.endLine] : [1, 1],
    );
    spec.unresolved.push({
      path: "entry",
      question:
        "This indicator places no orders. Which condition should trigger an entry, and in which direction?",
    });
  }

  const has = (k: FindingKind) => findings.some((f) => f.kind === k);
  let status: ConversionStatus;
  if (scriptType === "strategy" && !spec.entry)
    status = has("manual") || has("lookahead") ? "needs-manual-editing" : "unsupported";
  else if (has("manual") || has("lookahead") || has("unsupported")) status = "needs-manual-editing";
  else if (has("clarification") || spec.unresolved.length) status = "needs-clarification";
  else if (has("warning") || has("repaint")) status = "mapped-with-warnings";
  else status = "fully-mapped";
  return finish(status, scriptType, version, spec);
}
