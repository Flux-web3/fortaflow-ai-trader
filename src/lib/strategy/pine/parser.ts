/**
 * A static tokenizer and parser for a subset of Pine Script, for IMPORT ONLY.
 *
 * Nothing here executes anything: the source is tokenized and parsed into a syntax tree
 * with line/column locations, and the converter (convert.ts) reads that tree. There is no
 * eval, no Function constructor and no runtime. Inputs are bounded (size, lines, tokens,
 * nesting depth) so a hostile file cannot exhaust the tab.
 *
 * Pine layout rules implemented:
 *  - a block is a run of lines indented by 4 more spaces (or one tab) than its header;
 *  - a line indented by a number of spaces that is not a multiple of 4 continues the
 *    previous line (Pine's line wrapping), as does any line inside open ( or [;
 *  - `//` starts a comment; `//@version=N` is the version annotation.
 */

export const PINE_LIMITS = Object.freeze({
  maxBytes: 256 * 1024,
  maxLines: 5_000,
  maxTokens: 200_000,
  maxDepth: 64,
});

export interface Loc {
  line: number;
  col: number;
}

export type TokenKind =
  "num" | "str" | "ident" | "op" | "color" | "newline" | "indent" | "dedent" | "eof";

export interface Token {
  kind: TokenKind;
  value: string;
  loc: Loc;
}

export class PineSyntaxError extends Error {
  override name = "PineSyntaxError";
  constructor(
    message: string,
    readonly loc: Loc,
  ) {
    super(`${message} (line ${loc.line})`);
  }
}

const OPS = [
  ":=",
  "=>",
  "==",
  "!=",
  "<=",
  ">=",
  "+=",
  "-=",
  "*=",
  "/=",
  "<",
  ">",
  "=",
  "+",
  "-",
  "*",
  "/",
  "%",
  "?",
  ":",
  ",",
  "(",
  ")",
  "[",
  "]",
  ".",
  "{",
  "}",
];

export interface TokenizeResult {
  tokens: Token[];
  version: number | null;
  versionLine: number | null;
  comments: { line: number; text: string }[];
}

/** Tokenize with INDENT/DEDENT for blocks and NEWLINE between logical lines. */
export function tokenize(source: string): TokenizeResult {
  if (new TextEncoder().encode(source).length > PINE_LIMITS.maxBytes) {
    throw new PineSyntaxError(`The script is larger than ${PINE_LIMITS.maxBytes / 1024} KiB`, {
      line: 1,
      col: 1,
    });
  }
  const lines = source.replace(/\r\n?/g, "\n").split("\n");
  if (lines.length > PINE_LIMITS.maxLines) {
    throw new PineSyntaxError(`The script has more than ${PINE_LIMITS.maxLines} lines`, {
      line: 1,
      col: 1,
    });
  }
  const tokens: Token[] = [];
  const comments: TokenizeResult["comments"] = [];
  let version: number | null = null;
  let versionLine: number | null = null;
  const indents = [0];
  let depth = 0; // open ( and [
  let lastLogicalHadCode = false;

  for (let li = 0; li < lines.length; li += 1) {
    const lineNo = li + 1;
    const raw = lines[li]!;
    // Only the first `//@version=` directive counts; later ones are ordinary comments.
    const directive = versionLine === null ? /^\s*\/\/\s*@version\s*=\s*(\d+)/.exec(raw) : null;
    if (directive) {
      version = Number(directive[1]);
      versionLine = lineNo;
    }
    // Strip comment (not inside a string).
    let code = "";
    let inStr: string | null = null;
    for (let i = 0; i < raw.length; i += 1) {
      const ch = raw[i]!;
      if (inStr) {
        code += ch;
        if (ch === "\\") {
          code += raw[i + 1] ?? "";
          i += 1;
        } else if (ch === inStr) inStr = null;
        continue;
      }
      if (ch === '"' || ch === "'") {
        inStr = ch;
        code += ch;
        continue;
      }
      if (ch === "/" && raw[i + 1] === "/") {
        comments.push({ line: lineNo, text: raw.slice(i + 2).trim() });
        break;
      }
      code += ch;
    }
    if (inStr)
      throw new PineSyntaxError("A string is not closed", { line: lineNo, col: raw.length });
    if (!code.trim()) continue;
    const expanded = code.replace(/\t/g, "    ");
    const indent = expanded.length - expanded.trimStart().length;
    const continuation = depth > 0 || (lastLogicalHadCode && indent % 4 !== 0);
    if (!continuation) {
      if (lastLogicalHadCode)
        tokens.push({ kind: "newline", value: "\n", loc: { line: lineNo, col: 1 } });
      const top = indents[indents.length - 1]!;
      if (indent > top) {
        indents.push(indent);
        tokens.push({ kind: "indent", value: "", loc: { line: lineNo, col: 1 } });
      } else {
        while (indent < indents[indents.length - 1]!) {
          indents.pop();
          tokens.push({ kind: "dedent", value: "", loc: { line: lineNo, col: 1 } });
        }
        if (indent !== indents[indents.length - 1]) {
          throw new PineSyntaxError("Indentation does not match any open block", {
            line: lineNo,
            col: 1,
          });
        }
      }
    }
    lastLogicalHadCode = true;
    let i = indent;
    const text = expanded;
    while (i < text.length) {
      const ch = text[i]!;
      const loc = { line: lineNo, col: i + 1 };
      if (ch === " ") {
        i += 1;
        continue;
      }
      if (ch === '"' || ch === "'") {
        let j = i + 1;
        let value = "";
        while (j < text.length && text[j] !== ch) {
          if (text[j] === "\\") {
            value += text[j + 1] ?? "";
            j += 2;
          } else {
            value += text[j];
            j += 1;
          }
        }
        tokens.push({ kind: "str", value, loc });
        i = j + 1;
        continue;
      }
      if (ch === "#") {
        const m = /^#[0-9a-fA-F]{6}(?:[0-9a-fA-F]{2})?/.exec(text.slice(i));
        if (!m) throw new PineSyntaxError("Invalid colour literal", loc);
        tokens.push({ kind: "color", value: m[0], loc });
        i += m[0].length;
        continue;
      }
      const num = /^(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?/.exec(text.slice(i));
      if (num && /[\d.]/.test(ch)) {
        tokens.push({ kind: "num", value: num[0], loc });
        i += num[0].length;
        continue;
      }
      const id = /^[A-Za-z_][A-Za-z0-9_]*/.exec(text.slice(i));
      if (id) {
        tokens.push({ kind: "ident", value: id[0], loc });
        i += id[0].length;
        continue;
      }
      const op = OPS.find((o) => text.startsWith(o, i));
      if (!op) throw new PineSyntaxError(`Unexpected character "${ch}"`, loc);
      if (op === "(" || op === "[") depth += 1;
      if (op === ")" || op === "]") depth = Math.max(0, depth - 1);
      tokens.push({ kind: "op", value: op, loc });
      i += op.length;
      if (tokens.length > PINE_LIMITS.maxTokens)
        throw new PineSyntaxError("The script is too large to analyse", loc);
    }
  }
  const end = { line: lines.length + 1, col: 1 };
  if (lastLogicalHadCode) tokens.push({ kind: "newline", value: "\n", loc: end });
  while (indents.length > 1) {
    indents.pop();
    tokens.push({ kind: "dedent", value: "", loc: end });
  }
  tokens.push({ kind: "eof", value: "", loc: end });
  return { tokens, version, versionLine, comments };
}

/* ------------------------------------------------------------------ AST */

export type Expr =
  | { type: "num"; value: number; loc: Loc }
  | { type: "str"; value: string; loc: Loc }
  | { type: "bool"; value: boolean; loc: Loc }
  | { type: "na"; loc: Loc }
  | { type: "color"; value: string; loc: Loc }
  | { type: "id"; name: string; loc: Loc }
  | { type: "call"; callee: string; args: Expr[]; named: Record<string, Expr>; loc: Loc }
  | { type: "hist"; target: Expr; offset: Expr; loc: Loc }
  | { type: "unary"; op: "not" | "-" | "+"; arg: Expr; loc: Loc }
  | { type: "binary"; op: string; left: Expr; right: Expr; loc: Loc }
  | { type: "ternary"; cond: Expr; then: Expr; else: Expr; loc: Loc }
  | { type: "tuple"; items: Expr[]; loc: Loc };

export type Stmt =
  | {
      type: "assign";
      names: string[];
      declared: boolean;
      mode: "var" | "varip" | null;
      typeName: string | null;
      value: Expr;
      loc: Loc;
      endLine: number;
    }
  | { type: "reassign"; name: string; op: string; value: Expr; loc: Loc; endLine: number }
  | { type: "expr"; expr: Expr; loc: Loc; endLine: number }
  | { type: "if"; cond: Expr; then: Stmt[]; else: Stmt[] | null; loc: Loc; endLine: number }
  | { type: "func"; name: string; params: string[]; body: Stmt[]; loc: Loc; endLine: number }
  | { type: "import"; path: string; alias: string | null; loc: Loc; endLine: number }
  | { type: "unsupported"; keyword: string; loc: Loc; endLine: number };

export interface ParseResult {
  body: Stmt[];
  version: number | null;
  versionLine: number | null;
  errors: { message: string; line: number }[];
}

const TYPE_WORDS = new Set([
  "int",
  "float",
  "bool",
  "string",
  "color",
  "series",
  "simple",
  "const",
  "line",
  "label",
  "box",
  "table",
]);

class Parser {
  private i = 0;
  private depth = 0;
  readonly errors: ParseResult["errors"] = [];
  constructor(private readonly t: Token[]) {}

  private peek(k = 0): Token {
    return this.t[Math.min(this.i + k, this.t.length - 1)]!;
  }
  private next(): Token {
    const tok = this.peek();
    this.i += 1;
    return tok;
  }
  private isOp(v: string, k = 0): boolean {
    const tok = this.peek(k);
    return tok.kind === "op" && tok.value === v;
  }
  private isWord(v: string, k = 0): boolean {
    const tok = this.peek(k);
    return tok.kind === "ident" && tok.value === v;
  }
  private expectOp(v: string): Token {
    if (!this.isOp(v))
      throw new PineSyntaxError(
        `Expected "${v}" but found "${this.peek().value || this.peek().kind}"`,
        this.peek().loc,
      );
    return this.next();
  }
  private lastLine(): number {
    return this.t[Math.max(0, this.i - 1)]!.loc.line;
  }

  program(): Stmt[] {
    const out: Stmt[] = [];
    while (this.peek().kind !== "eof") {
      if (this.peek().kind === "newline" || this.peek().kind === "dedent") {
        this.next();
        continue;
      }
      const start = this.i;
      try {
        const s = this.statement();
        if (s) out.push(s);
      } catch (e) {
        if (!(e instanceof PineSyntaxError)) throw e;
        this.errors.push({ message: e.message, line: e.loc.line });
        // Recover: skip to the next logical line at this level.
        if (this.i === start) this.next();
        while (!["newline", "eof"].includes(this.peek().kind)) this.next();
      }
    }
    return out;
  }

  /**
   * Step over an indented block without parsing it: unsupported constructs (switch arms,
   * loop bodies, type fields) may use syntax this parser does not model, and their
   * contents are reported by the block's header only.
   */
  private skipBlock(): void {
    this.next(); // newline
    this.next(); // indent
    let depth = 1;
    while (depth > 0 && this.peek().kind !== "eof") {
      const t = this.next();
      if (t.kind === "indent") depth += 1;
      else if (t.kind === "dedent") depth -= 1;
    }
  }

  private block(): Stmt[] {
    if (this.peek().kind === "newline") this.next();
    if (this.peek().kind !== "indent")
      throw new PineSyntaxError("Expected an indented block", this.peek().loc);
    this.next();
    if (++this.depth > PINE_LIMITS.maxDepth)
      throw new PineSyntaxError("Blocks are nested too deeply", this.peek().loc);
    const out: Stmt[] = [];
    while (this.peek().kind !== "dedent" && this.peek().kind !== "eof") {
      if (this.peek().kind === "newline") {
        this.next();
        continue;
      }
      const s = this.statement();
      if (s) out.push(s);
    }
    if (this.peek().kind === "dedent") this.next();
    this.depth -= 1;
    return out;
  }

  private statement(): Stmt | null {
    const tok = this.peek();
    const loc = tok.loc;
    if (tok.kind === "ident") {
      if (tok.value === "import") {
        this.next();
        let path = "";
        while (!["newline", "eof"].includes(this.peek().kind) && !this.isWord("as"))
          path += this.next().value;
        let alias: string | null = null;
        if (this.isWord("as")) {
          this.next();
          alias = this.next().value;
        }
        return { type: "import", path, alias, loc, endLine: this.lastLine() };
      }
      if (tok.value === "if") return this.ifStmt();
      if (["for", "while", "switch", "type", "method", "export", "enum"].includes(tok.value)) {
        const keyword = tok.value;
        // Consume the header and any block; recorded as unsupported, never interpreted.
        while (!["newline", "eof"].includes(this.peek().kind)) this.next();
        if (this.peek().kind === "newline" && this.peek(1).kind === "indent") this.skipBlock();
        return { type: "unsupported", keyword, loc, endLine: this.lastLine() };
      }
      // Function definition: name(params) =>
      if (this.isOp("(", 1) && this.looksLikeFunctionDef()) return this.funcDef();
      // Declarations: [var|varip] [type] name = expr
      let mode: "var" | "varip" | null = null;
      if (tok.value === "var" || tok.value === "varip") {
        mode = tok.value;
        this.next();
      }
      let typeName: string | null = null;
      if (
        this.peek().kind === "ident" &&
        TYPE_WORDS.has(this.peek().value) &&
        this.peek(1).kind === "ident"
      ) {
        typeName = this.next().value;
        if (
          this.peek().kind === "ident" &&
          TYPE_WORDS.has(this.peek().value) &&
          this.peek(1).kind === "ident"
        ) {
          typeName += ` ${this.next().value}`;
        }
      }
      if (this.peek().kind === "ident" && this.isOp("=", 1)) {
        const name = this.next().value;
        this.next();
        const value = this.expr();
        return {
          type: "assign",
          names: [name],
          declared: true,
          mode,
          typeName,
          value,
          loc,
          endLine: this.lastLine(),
        };
      }
      if (
        this.peek().kind === "ident" &&
        (this.isOp(":=", 1) ||
          this.isOp("+=", 1) ||
          this.isOp("-=", 1) ||
          this.isOp("*=", 1) ||
          this.isOp("/=", 1))
      ) {
        const name = this.next().value;
        const op = this.next().value;
        const value = this.expr();
        return { type: "reassign", name, op, value, loc, endLine: this.lastLine() };
      }
    }
    // Tuple declaration: [a, b] = expr
    if (this.isOp("[") && this.tupleAssignAhead()) {
      this.next();
      const names: string[] = [];
      while (!this.isOp("]")) {
        names.push(this.next().value);
        if (this.isOp(",")) this.next();
      }
      this.expectOp("]");
      this.expectOp("=");
      const value = this.expr();
      return {
        type: "assign",
        names,
        declared: true,
        mode: null,
        typeName: null,
        value,
        loc,
        endLine: this.lastLine(),
      };
    }
    const expr = this.expr();
    return { type: "expr", expr, loc, endLine: this.lastLine() };
  }

  private tupleAssignAhead(): boolean {
    let k = 1;
    while (this.peek(k).kind === "ident" || this.isOp(",", k)) k += 1;
    return this.isOp("]", k) && this.isOp("=", k + 1);
  }

  private looksLikeFunctionDef(): boolean {
    let k = 2;
    let d = 1;
    while (d > 0 && this.peek(k).kind !== "eof" && this.peek(k).kind !== "newline") {
      if (this.isOp("(", k)) d += 1;
      if (this.isOp(")", k)) d -= 1;
      k += 1;
    }
    return this.isOp("=>", k);
  }

  private funcDef(): Stmt {
    const loc = this.peek().loc;
    const name = this.next().value;
    this.expectOp("(");
    const params: string[] = [];
    while (!this.isOp(")")) {
      const p = this.next();
      if (p.kind === "ident" && TYPE_WORDS.has(p.value) && this.peek().kind === "ident")
        params.push(this.next().value);
      else params.push(p.value);
      if (this.isOp("=")) {
        this.next();
        this.expr(); // default value: parsed, recorded only through the param list
      }
      if (this.isOp(",")) this.next();
    }
    this.expectOp(")");
    this.expectOp("=>");
    let body: Stmt[];
    if (this.peek().kind === "newline") body = this.block();
    else {
      const e = this.expr();
      body = [{ type: "expr", expr: e, loc: e.loc, endLine: this.lastLine() }];
    }
    return { type: "func", name, params, body, loc, endLine: this.lastLine() };
  }

  private ifStmt(): Stmt {
    const loc = this.next().loc; // if
    const cond = this.expr();
    const then = this.block();
    let otherwise: Stmt[] | null = null;
    if (this.isWord("else")) {
      this.next();
      if (this.isWord("if")) otherwise = [this.ifStmt()];
      else otherwise = this.block();
    }
    return { type: "if", cond, then, else: otherwise, loc, endLine: this.lastLine() };
  }

  /* ---------------- expressions (Pratt) ---------------- */

  expr(): Expr {
    if (++this.depth > PINE_LIMITS.maxDepth * 4)
      throw new PineSyntaxError("Expression is nested too deeply", this.peek().loc);
    try {
      return this.ternary();
    } finally {
      this.depth -= 1;
    }
  }

  private ternary(): Expr {
    const cond = this.binary(0);
    if (this.isOp("?")) {
      const loc = this.next().loc;
      const then = this.expr();
      this.expectOp(":");
      const otherwise = this.expr();
      return { type: "ternary", cond, then, else: otherwise, loc };
    }
    return cond;
  }

  private static readonly PREC: [string[], boolean][] = [
    [["or"], true],
    [["and"], true],
    [["==", "!="], false],
    [["<", ">", "<=", ">="], false],
    [["+", "-"], false],
    [["*", "/", "%"], false],
  ];

  private binary(level: number): Expr {
    if (level >= Parser.PREC.length) return this.unary();
    let left = this.binary(level + 1);
    const [ops, words] = Parser.PREC[level]!;
    for (;;) {
      const tok = this.peek();
      const match = words
        ? tok.kind === "ident" && ops.includes(tok.value)
        : tok.kind === "op" && ops.includes(tok.value);
      if (!match) return left;
      this.next();
      const right = this.binary(level + 1);
      left = { type: "binary", op: tok.value, left, right, loc: tok.loc };
    }
  }

  private unary(): Expr {
    const tok = this.peek();
    if (tok.kind === "ident" && tok.value === "not") {
      this.next();
      return { type: "unary", op: "not", arg: this.unary(), loc: tok.loc };
    }
    if (tok.kind === "op" && (tok.value === "-" || tok.value === "+")) {
      this.next();
      return { type: "unary", op: tok.value, arg: this.unary(), loc: tok.loc };
    }
    return this.postfix(this.primary());
  }

  private postfix(base: Expr): Expr {
    let e = base;
    for (;;) {
      if (this.isOp("[")) {
        const loc = this.next().loc;
        const offset = this.expr();
        this.expectOp("]");
        e = { type: "hist", target: e, offset, loc };
        continue;
      }
      return e;
    }
  }

  private primary(): Expr {
    const tok = this.next();
    const loc = tok.loc;
    switch (tok.kind) {
      case "num":
        return { type: "num", value: Number(tok.value), loc };
      case "str":
        return { type: "str", value: tok.value, loc };
      case "color":
        return { type: "color", value: tok.value, loc };
      case "op":
        if (tok.value === "(") {
          const e = this.expr();
          this.expectOp(")");
          return e;
        }
        if (tok.value === "[") {
          const items: Expr[] = [];
          while (!this.isOp("]")) {
            items.push(this.expr());
            if (this.isOp(",")) this.next();
          }
          this.expectOp("]");
          return { type: "tuple", items, loc };
        }
        throw new PineSyntaxError(`Unexpected "${tok.value}"`, loc);
      case "ident": {
        if (tok.value === "true" || tok.value === "false")
          return { type: "bool", value: tok.value === "true", loc };
        if (tok.value === "na" && !this.isOp("(")) return { type: "na", loc };
        let name = tok.value;
        while (this.isOp(".") && this.peek(1).kind === "ident") {
          this.next();
          name += `.${this.next().value}`;
        }
        if (this.isOp("(")) {
          this.next();
          const args: Expr[] = [];
          const named: Record<string, Expr> = {};
          while (!this.isOp(")")) {
            if (this.peek().kind === "ident" && this.isOp("=", 1)) {
              const key = this.next().value;
              this.next();
              named[key] = this.expr();
            } else args.push(this.expr());
            if (this.isOp(",")) this.next();
            else if (!this.isOp(")"))
              throw new PineSyntaxError(
                `Expected "," or ")" in the call to ${name}`,
                this.peek().loc,
              );
          }
          this.expectOp(")");
          return { type: "call", callee: name, args, named, loc };
        }
        return { type: "id", name, loc };
      }
      default:
        throw new PineSyntaxError(`Unexpected end of ${tok.kind === "eof" ? "file" : "line"}`, loc);
    }
  }
}

export function parsePine(source: string): ParseResult {
  const { tokens, version, versionLine } = tokenize(source);
  const parser = new Parser(tokens);
  const body = parser.program();
  return { body, version, versionLine, errors: parser.errors };
}
