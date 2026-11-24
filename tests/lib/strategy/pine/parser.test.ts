/** The static Pine parser: layout rules, precedence, locations and error recovery. */
import { describe, expect, test } from "bun:test";
import { parsePine, tokenize } from "../../../../src/lib/strategy/pine/parser";

describe("tokenizer", () => {
  test("reads the first //@version directive and strips comments outside strings", () => {
    const t = tokenize('//@version=6\n// note\nx = "a // not a comment" // trailing\n//@version=5');
    expect(t.version).toBe(6);
    expect(t.versionLine).toBe(1);
    expect(t.tokens.filter((k) => k.kind === "str").map((k) => k.value)).toEqual([
      "a // not a comment",
    ]);
  });

  test("indentation opens and closes blocks; a non-multiple-of-4 indent continues the line", () => {
    const r = parsePine("//@version=5\nif a and\n  b\n    x = 1\ny = 2");
    expect(r.errors).toEqual([]);
    expect(r.body.map((s) => s.type)).toEqual(["if", "assign"]);
    const first = r.body[0]!;
    expect(first.type === "if" && first.cond.type === "binary" && first.cond.op).toBe("and");
  });

  test("lines inside open brackets continue", () => {
    const r = parsePine("//@version=5\nx = ta.ema(close,\n     20)");
    expect(r.errors).toEqual([]);
    expect(r.body[0]).toMatchObject({ type: "assign", value: { type: "call", callee: "ta.ema" } });
  });
});

describe("parser", () => {
  test("precedence: and binds tighter than or, comparison tighter than and; [] is postfix", () => {
    const r = parsePine("//@version=5\nz = a > 1 and b < 2 or c[1] > d");
    const v = r.body[0]!.type === "assign" ? r.body[0]!.value : null;
    expect(v).toMatchObject({
      type: "binary",
      op: "or",
      left: { op: "and" },
      right: { op: ">", left: { type: "hist" } },
    });
  });

  test("named arguments, var declarations, reassignment and else", () => {
    const r = parsePine(
      '//@version=5\nvar float s = na\nif c\n    s := 1\nelse\n    s := 2\nstrategy.entry("L", strategy.long, when = c)',
    );
    expect(r.errors).toEqual([]);
    expect(r.body[0]).toMatchObject({ type: "assign", mode: "var", typeName: "float" });
    expect(r.body[1]).toMatchObject({ type: "if", else: [{ type: "reassign", op: ":=" }] });
    expect(r.body[2]).toMatchObject({
      type: "expr",
      expr: { type: "call", named: { when: { type: "id", name: "c" } } },
    });
  });

  test("an unclosed bracket continues to the end of the file and is reported once", () => {
    const r = parsePine("//@version=5\nx = (1 +\ny = 2");
    expect(r.errors).toHaveLength(1);
    expect(r.body).toEqual([]);
  });

  test("records locations and recovers after a bad line", () => {
    const r = parsePine("//@version=5\nx = 1 +\ny = 2\nz = 3");
    expect(r.errors.length).toBeGreaterThan(0);
    expect(r.body.some((s) => s.type === "assign" && s.names[0] === "z" && s.loc.line === 4)).toBe(
      true,
    );
  });

  test("loops, switch and type blocks are kept as unsupported statements with lines", () => {
    const r = parsePine("//@version=5\nfor i = 0 to 3\n    x = i\nswitch\n    a => 1\ny = 1");
    expect(
      r.body
        .filter((s) => s.type === "unsupported")
        .map((s) => s.type === "unsupported" && s.keyword),
    ).toEqual(["for", "switch"]);
    expect(r.body.at(-1)).toMatchObject({ type: "assign", names: ["y"], loc: { line: 6 } });
  });
});
