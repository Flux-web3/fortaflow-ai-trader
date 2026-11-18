/**
 * Inputs for the self-tests of the Zod bounds guard. Data only: each case is a tiny
 * virtual project, analysed in memory and never written to disk.
 *
 * `bypass` names what a case probes; `expect` lists every finding the guard must report,
 * as [file, line, rule]. An empty `expect` means the code is correct and must pass.
 */
import type { Rule } from "./analyzer.ts";

export interface Case {
  name: string;
  /** Source files, keyed by a path relative to the case's own directory. */
  files: Record<string, string>;
  expect: [file: string, line: number, rule: Rule][];
}

const src = (...lines: string[]) => lines.join("\n") + "\n";
const one = (name: string, code: string, expect: [number, Rule][]): Case => ({
  name,
  files: { "a.ts": code },
  expect: expect.map(([line, rule]) => ["a.ts", line, rule]),
});
const Z = 'import { z } from "zod";';

/** Constructs that must be reported. */
export const BYPASSES: Case[] = [
  one(
    "aliased named import",
    src('import { z as v } from "zod";', "export const tags = v.array(v.string());"),
    [[2, "unbounded"]],
  ),
  one(
    "namespace import",
    src('import * as zod from "zod";', "export const tags = zod.array(zod.string());"),
    [[2, "unbounded"]],
  ),
  one(
    "default import under another name",
    src('import schema from "zod";', "export const tags = schema.array(schema.string());"),
    [[2, "unbounded"]],
  ),
  one(
    "zod/v4 entry point",
    src('import * as v4 from "zod/v4";', "export const tags = v4.array(v4.string());"),
    [[2, "unbounded"]],
  ),
  one(
    "zod/mini entry point (functional wrappers)",
    src(
      'import * as zm from "zod/mini";',
      "export const tags = zm.optional(zm.array(zm.string()));",
    ),
    [[2, "unbounded"]],
  ),
  one(
    "zod/v4/core constructor",
    src(
      'import * as core from "zod/v4/core";',
      'const element = new core.$ZodString({ type: "string" });',
      'export const tags = new core.$ZodArray({ type: "array", element });',
    ),
    [[3, "unbounded"]],
  ),
  one(
    "destructured constructors",
    src(Z, "const { array, string } = z;", "export const tags = array(string());"),
    [[3, "unbounded"]],
  ),
  one(
    "constructor alias",
    src(Z, "const list = z.array;", "export const tags = list(z.string());"),
    [[3, "unbounded"]],
  ),
  one(
    "indirect calls: element access, .call, .apply, Reflect.apply, a getter",
    src(
      Z,
      'export const a = z["array"](z.string());',
      "export const b = z.array.call(null, z.string());",
      "export const c = z.array.apply(null, [z.string()]);",
      "export const d = Reflect.apply(z.array, null, [z.string()]);",
      "const ns = { get list() { return z.array; } };",
      "export const e = ns.list(z.string());",
    ),
    [
      [2, "unbounded"],
      [3, "unbounded"],
      [4, "unbounded"],
      [5, "unbounded"],
      [7, "unbounded"],
    ],
  ),
  one(
    "a bounded array wrapped again by .array()",
    src(Z, "export const rows = z.array(z.string()).max(10).array();"),
    [[2, "unbounded"]],
  ),
  {
    name: "named re-export through a first-party module",
    files: {
      "schemas.ts": src('export { z as s } from "zod";'),
      "use.ts": src('import { s } from "./schemas";', "export const tags = s.array(s.string());"),
    },
    expect: [["use.ts", 2, "unbounded"]],
  },
  {
    name: "star re-export through a first-party module",
    files: {
      "schemas.ts": src('export * from "zod/v4";'),
      "use.ts": src(
        'import { array, string } from "./schemas";',
        "export const tags = array(string());",
      ),
    },
    expect: [["use.ts", 2, "unbounded"]],
  },
  one(
    "wrapper function, bounded only by its caller",
    src(
      Z,
      "const listOf = <T extends z.ZodType>(item: T) => z.array(item);",
      "export const tags = listOf(z.string()).max(10);",
    ),
    [[2, "unbounded"]],
  ),
  one(
    "wrapper function over an aliased binding",
    src(
      'import { z as v } from "zod";',
      "function listOf<T extends v.ZodType>(item: T) {",
      "  return v.array(item);",
      "}",
      "export const tags = listOf(v.string());",
    ),
    [[3, "unbounded"]],
  ),
  {
    name: "third-party factory returning a collection",
    files: {
      "node_modules/zod-helpers/index.d.ts": src(
        Z,
        "export declare function listOf<T extends z.ZodType>(item: T): z.ZodArray<T>;",
      ),
      "a.ts": src(
        Z,
        'import { listOf } from "zod-helpers";',
        "export const tags = listOf(z.string());",
        "export const bounded = listOf(z.string()).max(10);",
      ),
    },
    expect: [["a.ts", 3, "unbounded"]],
  },
  one(
    "unbounded collection nested in a bounded one",
    src(
      Z,
      "export const trades = z",
      "  .array(z.object({ tags: z.array(z.string()) }))",
      "  .max(10);",
    ),
    [[3, "unbounded"]],
  ),
  one(
    "multi-line chain ending in a wrapper",
    src(Z, "export const tags = z", "  .array(z.string())", "  .min(1)", "  .optional();"),
    [[2, "unbounded"]],
  ),
  one(
    "z.array(x, params) carries no bound",
    src(Z, 'export const tags = z.array(z.string(), { error: "Expected a list" });'),
    [[2, "unbounded"]],
  ),
  one(
    "new z.ZodArray(def)",
    src(Z, 'export const tags = new z.ZodArray({ type: "array", element: z.string() });'),
    [[2, "unbounded"]],
  ),
  one("z.string().array()", src(Z, "export const tags = z.string().array();"), [[2, "unbounded"]]),
  one("z.set unbounded", src(Z, "export const ids = z.set(z.string()).min(1);"), [
    [2, "unbounded"],
  ]),
  one("z.map unbounded", src(Z, "export const m = z.map(z.string(), z.number());"), [
    [2, "unbounded"],
  ]),
  one("z.record with open keys", src(Z, "export const r = z.record(z.string(), z.number());"), [
    [2, "record-open-keys"],
  ]),
  one(
    "z.tuple(...).rest(...)",
    src(Z, "export const t = z.tuple([z.string()]).rest(z.number());"),
    [[2, "tuple-rest"]],
  ),
  one("z.tuple(items, rest)", src(Z, "export const t = z.tuple([z.string()], z.number());"), [
    [2, "tuple-rest"],
  ]),
  one(
    "object catchall",
    src(Z, "export const o = z.object({ id: z.string() }).catchall(z.string());"),
    [[2, "catchall"]],
  ),
  one(
    "zod/mini catchall and a rest added to a stored tuple",
    src(
      'import { z } from "zod/mini";',
      'import * as classic from "zod";',
      "export const o = z.catchall(z.object({}), z.string());",
      "const pair = classic.tuple([classic.string()]);",
      "export const rest = pair.rest(classic.number());",
    ),
    [
      [3, "catchall"],
      [5, "tuple-rest"],
    ],
  ),
  one("z.json()", src(Z, "export const j = z.json();"), [[2, "json"]]),
  one(
    "bound placed after .refine()",
    src(Z, "export const tags = z.array(z.string()).refine((a) => a.length > 0).max(10);"),
    [[2, "bound-after-check"]],
  ),
  one(
    "absurd literal bound .max(1e9)",
    src(Z, "export const tags = z.array(z.string()).max(1e9);"),
    [[2, "bound-too-large"]],
  ),
  one(
    "absurd bound .max(Number.MAX_SAFE_INTEGER)",
    src(Z, "export const tags = z.array(z.string()).max(Number.MAX_SAFE_INTEGER);"),
    [[2, "bound-not-policy"]],
  ),
  one(
    "huge local constant .max(SOME_CONST)",
    src(
      Z,
      "const SOME_CONST = 1_000_000_000;",
      "export const tags = z.array(z.string()).max(SOME_CONST);",
    ),
    [[3, "bound-not-policy"]],
  ),
  one(
    "non-literal bound .max(n)",
    src(Z, "export const tagsOf = (n: number) => z.array(z.string()).max(n);"),
    [[2, "bound-not-policy"]],
  ),
  one(
    "small local constant is still not the policy",
    src(Z, "const MAX_TAGS = 20;", "export const tags = z.array(z.string()).max(MAX_TAGS);"),
    [[3, "bound-not-policy"]],
  ),
  one("negative bound", src(Z, "export const tags = z.array(z.string()).max(-1);"), [
    [2, "bound-not-policy"],
  ]),
  one("bound over the ceiling", src(Z, "export const tags = z.array(z.string()).max(10_001);"), [
    [2, "bound-too-large"],
  ]),
  one(
    "nested bounds multiply past the ceiling",
    src(Z, "export const grid = z.array(z.array(z.number()).max(1000)).max(1000);"),
    [[2, "nested-too-large"]],
  ),
  {
    name: "nested bounds multiply across files",
    files: {
      "item.ts": src(Z, "export const Item = z.object({ tags: z.array(z.string()).max(100) });"),
      "list.ts": src(
        Z,
        'import { Item } from "./item";',
        "export const Items = z.array(Item).max(1000);",
      ),
    },
    expect: [["list.ts", 3, "nested-too-large"]],
  },
  one(
    "recursive schema through a bounded array",
    src(
      Z,
      "type Node = { children: Node[] };",
      "export const Tree: z.ZodType<Node> = z.object({",
      "  children: z.lazy(() => z.array(Tree).max(10)),",
      "});",
    ),
    [[4, "recursive"]],
  ),
  one(
    "cast to any",
    src(Z, "const loose = z as any;", "export const tags = loose.array(loose.string());"),
    [[2, "zod-escapes-types"]],
  ),
  one(
    "any-typed binding",
    src(Z, "const loose: any = z;", "export const tags = loose.array(loose.string());"),
    [[2, "zod-escapes-types"]],
  ),
  one(
    "passed into an any parameter",
    src(
      Z,
      "function build(lib: any) {",
      "  return lib.array(lib.string());",
      "}",
      "export const tags = build(z);",
    ),
    [[5, "zod-escapes-types"]],
  ),
  one(
    "schema instance cast to any",
    src(Z, "const loose = z.string() as any;", "export const tags = loose.array();"),
    [[2, "zod-escapes-types"]],
  ),
  one(
    "schema passed into an unknown parameter",
    src(
      Z,
      "function wrap(schema: unknown) {",
      "  return (schema as { array(): unknown }).array();",
      "}",
      "export const tags = wrap(z.string());",
    ),
    [[5, "zod-escapes-types"]],
  ),
  one(
    "require() in TypeScript",
    src('const zod = require("zod");', "export const tags = zod.z.array(zod.z.string());"),
    [[1, "zod-unresolved"]],
  ),
  one(
    "unknown URL specifier",
    src(
      'import { z } from "https://cdn.example.com/zod@4";',
      "export const tags = z.array(z.string());",
    ),
    [[1, "zod-unresolved"]],
  ),
  one(
    "dynamic import",
    src(
      "export async function load() {",
      '  const { z: dz } = await import("zod");',
      "  return dz.array(dz.string());",
      "}",
    ),
    [[3, "unbounded"]],
  ),
  one(
    "Deno npm: specifier",
    src('import { z as dz } from "npm:zod@4.6.7";', "export const tags = dz.array(dz.string());"),
    [[2, "unbounded"]],
  ),
  // Conservative by design: the bound has to be in the chain that creates the collection.
  one(
    "bound applied to a stored array or around a ternary",
    src(
      Z,
      "const base = z.array(z.string());",
      "export const later = base.max(10);",
      "declare const c: boolean;",
      "export const either = (c ? z.array(z.string()) : z.array(z.number())).max(3);",
    ),
    [
      [2, "unbounded"],
      [5, "unbounded"],
      [5, "unbounded"],
    ],
  ),
  one(
    "exception without a reason",
    src(Z, "// zod-bounds: allow", "export const r = z.record(z.string(), z.number());"),
    [
      [2, "allow-without-reason"],
      [3, "record-open-keys"],
    ],
  ),
  one(
    "exception that suppresses nothing",
    src(Z, "// zod-bounds: allow legacy", "export const tags = z.array(z.string()).max(10);"),
    [[2, "allow-unused"]],
  ),
];

/** Correct code that must pass, including text the old regex guard misread. */
export const ACCEPTED: Case[] = [
  one(
    "comments and string literals that mention constructors",
    src(
      Z,
      "// z.array(z.string()) was here",
      "/* z.set(z.string()) */",
      'export const doc = "use z.array(z.string()) with a bound";',
      "export const tpl = `z.record(z.string(), z.number())`;",
      "export const ok = z.string();",
    ),
    [],
  ),
  one(
    "a non-Zod .array() method",
    src("const buffer = { array: () => [1, 2, 3] };", "export const values = buffer.array();"),
    [],
  ),
  one(
    "Zod 4 functional size checks",
    src(
      Z,
      "export const tags = z.array(z.string()).check(z.maxLength(10));",
      "export const ids = z.set(z.string()).check(z.maxSize(10));",
      "export const both = z.array(z.string()).check(z.minLength(1), z.maxLength(10));",
    ),
    [],
  ),
  one(
    "zod/mini with a size check",
    src(
      'import { z } from "zod/mini";',
      "export const tags = z.optional(z.array(z.string()).check(z.maxLength(10)));",
    ),
    [],
  ),
  one(
    "bounded forms",
    src(
      Z,
      "const s = z.string();",
      "export const a = z.array(s).max(10);",
      "export const b = z.array(s).length(3);",
      "export const c = z.array(s).min(1).max(10);",
      "export const d = z.array(s).nonempty().max(5).optional();",
      'export const e = z.array(s).describe("tags").max(5);',
      "export const f = z.array(s).max(1_000);",
      "export const g = s.array().max(5);",
      'export const h = z.array(s, { error: "Expected a list" }).max(5);',
      "export const i = z.array(s).max(10).refine((v) => v.length > 0);",
      "export const j = z",
      "  .array(z.object({ tags: z.array(s).max(3) }))",
      "  .min(1)",
      "  .max(20);",
    ),
    [],
  ),
  one(
    "bounded sets, maps and fixed tuples",
    src(
      Z,
      "export const a = z.set(z.string()).max(10);",
      "export const b = z.set(z.string()).size(3);",
      "export const c = z.map(z.string(), z.number()).max(10);",
      "export const d = z.tuple([z.string(), z.number()]);",
    ),
    [],
  ),
  one(
    "records with finite keys and closed objects",
    src(
      Z,
      'const Side = z.enum(["buy", "sell"]);',
      "export const a = z.record(Side, z.number());",
      'export const b = z.partialRecord(z.enum(["a", "b"]), z.number());',
      'export const c = z.record(z.literal(["x", "y"]), z.number());',
      'export const d = z.record(z.union([z.literal("p"), z.literal("q")]), z.number());',
      "export const e = z.object({}).catchall(z.never());",
      "export const f = z.strictObject({ id: z.string() });",
    ),
    [],
  ),
  one(
    "policy constants as bounds",
    src(
      Z,
      'import { MAX_BATCH_ROWS } from "@/lib/validation/limits";',
      'import * as limits from "@/lib/validation/limits";',
      "export const a = z.array(z.string()).max(MAX_BATCH_ROWS);",
      "export const b = z.array(z.string()).max(limits.MAX_BATCH_ROWS);",
    ),
    [],
  ),
  one(
    "nesting exactly at the ceiling",
    src(Z, "export const grid = z.array(z.array(z.number()).max(10)).max(1000);"),
    [],
  ),
  one(
    "bounded schemas passed through the standard library",
    src(
      Z,
      "export const frozen = Object.freeze(z.array(z.string()).max(10));",
      "console.log(z.array(z.string()).max(3));",
    ),
    [],
  ),
  one(
    "Zod errors and issues handed to loosely typed code",
    src(
      Z,
      "function report(error: unknown) {",
      "  return String(error);",
      "}",
      "const result = z.string().safeParse(1);",
      "if (!result.success) report(result.error);",
      "if (!result.success) report(result.error.issues[0]);",
      "export const asAny = result.error as any;",
    ),
    [],
  ),
  one(
    "reviewed exception",
    src(
      Z,
      "// zod-bounds: allow keys are capped by the preprocess step above",
      "export const r = z.record(z.string(), z.number());",
    ),
    [],
  ),
];
