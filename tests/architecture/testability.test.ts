/**
 * Rule 3.1, enforced on the files it is actually about.
 *
 * The rule: any module holding adapter logic, mapping, normalisation, rate
 * limiting, retry, dedup, cursor or reconciliation logic must not import
 * `@supabase/supabase-js` and must not reference `Deno`. Persistence and config
 * are injected. Only `integrations/index.ts`, `integrations/config.ts` and
 * `integrations/repo/db.ts` may touch either.
 *
 * WHY THIS IS A TEST AND NOT A TSCONFIG
 * The first attempt at enforcing this was `tsconfig.tests.json` omitting
 * `edge-globals.d.ts`, so that `Deno` was simply an undeclared name in anything a
 * test imported. That is clever but it enforces the wrong predicate. It fires on
 * whatever the tests happen to import, which means a brand new adapter that
 * reaches for `Deno.env` is caught only once somebody writes a test for it — and
 * it fires on `broker/shared.ts`, a legacy file that has always read the
 * environment and that the team brief explicitly excludes from this work. A gate
 * that produces two permanent known-failures is a gate people learn to ignore.
 *
 * Reading the source text instead inverts both problems: it checks every
 * restricted file whether or not it is imported, it exempts the three entry points
 * by name, it cannot be silenced by adding a declaration file, and when it fails
 * it names the file, the line number and the offending line.
 *
 * WHY IT MATTERS ENOUGH TO TEST
 * This is not style. `bun` cannot resolve an `npm:` specifier and has no `Deno`
 * global, so a single `Deno.env.get()` inside a mapping module makes that module —
 * and every module importing it — unloadable by the test runner. The failure does
 * not look like a rule violation, it looks like the test suite being broken, and
 * the cheapest way out of it is to delete the test. So the rule has to fail before
 * that, loudly, pointing at the line.
 */

import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const INTEGRATIONS = fileURLToPath(
  new URL("../../supabase/functions/integrations/", import.meta.url),
);

/**
 * The three files the brief permits to touch the runtime and the database client.
 * Paths are relative to `integrations/` and compared with forward slashes.
 */
const EXEMPT = new Set(["index.ts", "config.ts", "repo/db.ts"]);

interface SourceFile {
  /** Path relative to `integrations/`, forward slashes, e.g. `providers/binance/orders.ts`. */
  relative: string;
  absolute: string;
  text: string;
}

function walk(directory: string, prefix = ""): SourceFile[] {
  let entries: string[];
  try {
    entries = readdirSync(directory);
  } catch {
    // The tree does not exist yet. Nothing to say rather than something wrong.
    return [];
  }

  const found: SourceFile[] = [];
  for (const entry of entries) {
    const absolute = `${directory}/${entry}`;
    const relative = prefix ? `${prefix}/${entry}` : entry;
    if (statSync(absolute).isDirectory()) {
      found.push(...walk(absolute, relative));
      continue;
    }
    if (!entry.endsWith(".ts")) continue;
    found.push({ relative, absolute, text: readFileSync(absolute, "utf8") });
  }
  return found;
}

/** Every restricted file: everything under `integrations/` except the three exemptions. */
const restricted = (): SourceFile[] =>
  walk(INTEGRATIONS).filter((file) => !EXEMPT.has(file.relative));

/**
 * The file with its comments blanked out, line by line and line for line.
 *
 * WHY A SCANNER AND NOT `trimmed.startsWith("//")`
 * The prefix heuristic this replaces only exempted a line that was *entirely* a
 * comment, and the false positive that matters is a trailing one. Kraken's private
 * reads are genuinely `POST` — that is its transport requirement for an authenticated
 * read, not a state change — so real read-only code contains lines like
 *
 *     { method: "POST", path: "/0/private/TradesHistory" }, // never AddOrder
 *
 * where the quoted `"POST"` is code and `AddOrder` is prose. Under the old heuristic
 * that line is code, matches, and fails the build on a comment written specifically to
 * document compliance — which teaches the next person to delete the explanation. The
 * same hole was in the `Deno`, `fetch` and supabase checks: `// never Deno.env here`
 * on the end of a line would have failed all three.
 *
 * WHY IT HAS TO KNOW ABOUT STRING LITERALS
 * Blanking from the first `//` would cut `"https://api.kraken.com/0/private/AddOrder"`
 * down to `"https:` and hide a real mutating URL. That is a false *negative* in a
 * security gate, which is far worse than the false positive being fixed, so the scanner
 * tracks quotes and only treats `//` and `/*` as comments outside them.
 *
 * Comment characters are replaced with spaces rather than removed so that every line
 * number and every column stays exactly where it was, and the reported line is still
 * the real source line.
 */
function stripComments(text: string): string {
  let output = "";
  let index = 0;
  let inBlockComment = false;
  /** The quote character we are inside, or empty when in code. */
  let quote = "";

  while (index < text.length) {
    const char = text[index] as string;
    const next = index + 1 < text.length ? text[index + 1] : "";

    if (inBlockComment) {
      if (char === "*" && next === "/") {
        output += "  ";
        index += 2;
        inBlockComment = false;
        continue;
      }
      // Newlines are kept so line numbering survives a block comment.
      output += char === "\n" ? "\n" : " ";
      index += 1;
      continue;
    }

    if (quote) {
      // A backslash escapes the next character, including a closing quote. Without
      // this, `"\""` would end the literal early and the rest of the line would be
      // scanned as code.
      if (char === "\\") {
        output += "  ";
        index += 2;
        continue;
      }
      if (char === quote) quote = "";
      // A newline inside an unterminated quote resets rather than running away: a
      // non-template literal cannot span lines, so this is a syntax error the type
      // checker will catch, and guessing wrong here should not corrupt the rest.
      if (char === "\n") quote = "";
      output += char;
      index += 1;
      continue;
    }

    if (char === "/" && next === "/") {
      // Blank to end of line, keeping the newline itself.
      while (index < text.length && text[index] !== "\n") {
        output += " ";
        index += 1;
      }
      continue;
    }
    if (char === "/" && next === "*") {
      output += "  ";
      index += 2;
      inBlockComment = true;
      continue;
    }
    if (char === '"' || char === "'" || char === "`") quote = char;
    output += char;
    index += 1;
  }

  return output;
}

/**
 * Every line whose *code* matches, paired with the original source line for the report.
 *
 * The match runs against the comment-blanked text and the message quotes the untouched
 * line, so a developer sees what they actually wrote rather than a row of spaces.
 */
function offendingLines(file: SourceFile, pattern: RegExp): string[] {
  const source = file.text.split(/\r?\n/);
  return stripComments(file.text)
    .split(/\r?\n/)
    .map((code, index) => ({ code, number: index + 1 }))
    .filter(({ code }) => pattern.test(code))
    .map(({ number }) => `  ${file.relative}:${number}  ${trimmedLine(source[number - 1] ?? "")}`);
}

/**
 * Assert that nothing was found, in a way that shows the diagnostic when it fails.
 *
 * WHY THE ASSERTION IS ON A STRING
 * The previous version ran `expect(offenders).toEqual([])` and then `throw new Error(...)`
 * with the full explanation. The `expect` fails first, so the throw was unreachable and
 * every diagnostic in this file was dead code — a developer tripping the gate saw an
 * empty-array mismatch and no hint as to which file or why. For an architecture gate the
 * explanation is most of the value, so it has to be inside the thing that fails.
 *
 * Building a report string and asserting it is empty puts the explanation, the file, the
 * line number and the offending source into the assertion diff itself. There is no
 * second statement to be unreachable.
 */
function expectNoOffenders(offenders: readonly string[], explanation: string): void {
  const report = offenders.length === 0 ? "" : `\n${explanation}\n${offenders.join("\n")}\n`;
  expect(report).toBe("");
}

describe("rule 3.1 — injected persistence and config", () => {
  test("no restricted module references the Deno global", () => {
    const offenders = restricted().flatMap((file) =>
      // `\bDeno\s*\.` rather than just "Deno" so that the word in prose, in an
      // identifier like `DenoCompatible`, or in a doc URL does not match.
      offendingLines(file, /\bDeno\s*\./),
    );

    expectNoOffenders(
      offenders,
      `These modules reach for the Deno global, so bun cannot load them and no test ` +
        `can exercise them. Take the value as an argument instead — config is read in ` +
        `integrations/config.ts and passed down.`,
    );
  });

  test("no restricted module imports supabase-js", () => {
    const offenders = restricted().flatMap((file) =>
      offendingLines(file, /from\s+["']npm:@supabase\/supabase-js|@supabase\/supabase-js/),
    );

    expectNoOffenders(
      offenders,
      `These modules import supabase-js directly. bun cannot resolve an npm: specifier, ` +
        `so importing one makes the module untestable; persistence belongs behind the ` +
        `injected repository port implemented in integrations/repo/db.ts.`,
    );
  });

  test("no restricted module calls global fetch", () => {
    // Rule 3.2. An adapter that calls `fetch` directly cannot be given a scripted
    // response, so its error handling, its retry behaviour and its signing are all
    // untestable — and in production it bypasses the rate limiter and the timeout
    // that the shared transport applies.
    const offenders = restricted().flatMap((file) => offendingLines(file, /(?<![.\w])fetch\s*\(/));

    expectNoOffenders(
      offenders,
      `These modules call global fetch. Adapters receive a transport from core so tests ` +
        `can stub it and so every request goes through one timeout and one limiter.`,
    );
  });
});

/**
 * The shape of the mistake, rather than a single spelling of it. These are the paths
 * and method names the six providers in scope actually use to mutate an account:
 *   Binance   POST /api/v3/order, /fapi/v1/order, DELETE .../order
 *   Bybit     POST /v5/order/create, /v5/order/cancel, /v5/asset/transfer/...
 *   OKX       POST /api/v5/trade/order, /api/v5/asset/withdrawal
 *   Coinbase  POST /api/v3/brokerage/orders, .../withdrawals
 *   Kraken    POST /0/private/AddOrder, /0/private/Withdraw
 *   MetaApi   POST /users/current/accounts/{id}/trade
 *
 * Module-level so the self-tests below can run the real predicate over synthetic
 * source. A gate tested only against a tree that currently passes is a gate whose
 * failure path has never run.
 */
const FORBIDDEN_MUTATION =
  /\/order\b|\/orders\b|order\/create|order\/cancel|order\/amend|AddOrder|CancelOrder|\/trade\b|withdrawal|\/Withdraw\b|asset\/transfer|\/transfer\b/i;

/** A mutating verb, quoted. Unquoted `POST` in prose or an identifier is not a request. */
const MUTATING_METHOD = /"POST"|'POST'|`POST`|"DELETE"|'DELETE'|`DELETE`|"PUT"|'PUT'|`PUT`/;

/** The read-only predicate, over one line of comment-blanked code. */
const isMutatingRequest = (code: string): boolean =>
  FORBIDDEN_MUTATION.test(code) && MUTATING_METHOD.test(code);

describe("rule 4 — read only", () => {
  test("nothing under integrations/ places, amends or cancels an order", () => {
    // The predicate and the endpoint table live at module scope as `FORBIDDEN_MUTATION`,
    // `MUTATING_METHOD` and `isMutatingRequest`, so the self-tests below exercise the
    // same code this test does. A gate whose failure path is only ever run against a
    // tree that passes is a gate nobody has seen work.
    const offenders = walk(INTEGRATIONS).flatMap((file) => {
      const source = file.text.split(/\r?\n/);
      return (
        stripComments(file.text)
          .split(/\r?\n/)
          .map((code, index) => ({ code, number: index + 1 }))
          // `code` has every comment blanked out, so prose cannot trip this. That is what
          // lets a Kraken adapter carry a header explaining why its authenticated reads
          // are POST and listing the endpoints it deliberately does not implement.
          .filter(({ code }) => isMutatingRequest(code))
          .map(
            ({ number }) =>
              `  ${file.relative}:${number}  ${trimmedLine(source[number - 1] ?? "")}`,
          )
      );
    });

    expectNoOffenders(
      offenders,
      `A mutating request to a trading or withdrawal endpoint appears under integrations/. ` +
        `FortaFlow is read-only: it reads a trader's history and never acts on their ` +
        `account. If this is a false positive, narrow the line rather than the rule — ` +
        `and note that comments are already exempt, so an explanatory header is not ` +
        `what tripped this.`,
    );
  });
});

const trimmedLine = (line: string): string =>
  line.trim().length > 160 ? `${line.trim().slice(0, 160)}…` : line.trim();

/**
 * Tests for the checker itself.
 *
 * A gate is only as good as its two error rates, and neither is observable from a tree
 * that passes. The false positive it must not have is prose: Kraken's authenticated
 * reads are genuinely `POST`, so a compliance comment naming `AddOrder` beside a quoted
 * `"POST"` has to be allowed. The false negative it must not have is a mutating URL
 * hidden by the very comment-stripping that fixes the first — which is why the scanner
 * is quote-aware, and why the `//` inside `https://` is the case tested most carefully.
 */
describe("the read-only checker itself", () => {
  const firstLine = (source: string): string => stripComments(source).split("\n")[0] as string;

  test("a compliance comment beside a legitimate POST read is not an offender", () => {
    // The exact shape the Kraken adapter is asked to carry.
    const line = `{ method: "POST", path: "/0/private/TradesHistory" }, // never AddOrder`;
    expect(isMutatingRequest(firstLine(line))).toBe(false);
  });

  test("a whole-line comment describing a forbidden endpoint is not an offender", () => {
    const line = `//   Kraken  "POST" /0/private/AddOrder is deliberately not implemented`;
    expect(isMutatingRequest(firstLine(line))).toBe(false);
  });

  test("a block comment naming a forbidden endpoint is not an offender", () => {
    const source = `/* We do not implement "POST" /0/private/Withdraw. */`;
    expect(isMutatingRequest(firstLine(source))).toBe(false);
  });

  test("a real mutating call IS an offender", () => {
    const line = `await transport.request({ method: "POST", path: "/0/private/AddOrder" });`;
    expect(isMutatingRequest(firstLine(line))).toBe(true);
  });

  test("the // inside an https URL does not blank the rest of the line", () => {
    // The false negative that would matter most: if `//` were treated as a comment
    // inside a string, everything after `https:` disappears and a live mutating URL
    // becomes invisible to the gate.
    const line = `const url = "https://api.kraken.com/0/private/AddOrder"; const m = "POST";`;
    const code = firstLine(line);
    expect(code).toContain("AddOrder");
    expect(isMutatingRequest(code)).toBe(true);
  });

  test("an escaped quote does not end the string early", () => {
    const line = `const label = "say \\"hi\\""; // "POST" /api/v5/trade/order`;
    expect(isMutatingRequest(firstLine(line))).toBe(false);
  });

  test("stripping preserves line numbering across a block comment", () => {
    const source = ["const a = 1;", "/* two", "   three */", 'const b = "POST";'].join("\n");
    const stripped = stripComments(source).split("\n");
    expect(stripped).toHaveLength(4);
    // The offending line must still be line 4, or every reported line number is wrong.
    expect(stripped[3]).toContain('"POST"');
    expect(stripped[1]?.trim()).toBe("");
  });

  test("the diagnostic reaches the developer when a check fails", () => {
    // The defect this replaced: `expect(offenders).toEqual([])` ran before the throw
    // that carried the explanation, so the explanation was unreachable. Assert that a
    // failure now carries both the reason and the offending line.
    let message = "";
    try {
      expectNoOffenders(["  providers/kraken/orders.ts:12  bad line"], "The rule, explained.");
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    expect(message).toContain("The rule, explained.");
    expect(message).toContain("providers/kraken/orders.ts:12");
  });
});

test("tests see the same path alias as the app: Bun reads the root config, tsc reads the tests' one", () => {
  const paths = (file: string) =>
    /"paths": \{\s*("@\/\*": \["[^"]+"\])\s*\}/.exec(
      readFileSync(join(import.meta.dir, "../..", file), "utf8"),
    )?.[1];
  expect(paths("tsconfig.json")).toBe('"@/*": ["./src/*"]');
  expect(paths("tsconfig.tests.json")).toBe(paths("tsconfig.json"));
});
