/**
 * The frozen wire contract: every action the browser can send has a handler.
 *
 * WHY THIS TEST EXISTS — a real defect, not a hypothetical
 * `src/lib/services/integrationService.ts` is the only way the app talks to this function,
 * and it can send thirteen action names. For a stretch of this build `ROUTES` in
 * `supabase/functions/integrations/index.ts` had entries for *two* of them. The nine
 * missing ones were not broken in a way anything noticed: the handlers existed, were
 * exported, were fully tested, and `check:edge` was clean, because an unreferenced export
 * is not a type error. The only symptom was a 400 saying `"sync" is not something this
 * function does` — reachable solely by deploying and clicking the button.
 *
 * That is the failure this file is aimed at. Both halves compile, both halves are tested,
 * and they disagree about the one string that joins them.
 *
 * WHY IT READS SOURCE TEXT INSTEAD OF IMPORTING
 * The obvious test is `import { ROUTES } from ".../index.ts"` and check the keys. That
 * cannot run. `index.ts` imports `npm:@supabase/supabase-js` and ends in `Deno.serve(...)`,
 * neither of which bun can load — which is exactly the property
 * `tests/architecture/testability.test.ts` enforces for every *other* file. So the entry
 * point is permanently beyond the reach of a normal test, and a structural claim about it
 * has to be made the same way that file makes its claims: by reading the text.
 *
 * The cost is honest and worth stating. This checks that the names line up, not that each
 * handler behaves. Behaviour is covered by the action tests; a name is what those tests
 * cannot see, because they import the handler directly and never go through the router.
 */

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const INDEX = fileURLToPath(
  new URL("../../supabase/functions/integrations/index.ts", import.meta.url),
);
const CLIENT = fileURLToPath(
  new URL("../../src/lib/services/integrationService.ts", import.meta.url),
);

/**
 * Comments blanked out, line for line and column for column.
 *
 * A local copy rather than an import from `testability.test.ts`, which does not export it.
 * It matters here for a specific reason: the doc comments inside `ROUTES` discuss action
 * names in prose — "the sync engine registers `sync` and `worker`" sits directly above the
 * real entries. Scanning raw text would read `worker` as a registered route and pass a
 * router that does not have one, which is a false negative in the direction that hurts.
 *
 * Newlines survive so that a reported line number is the real one.
 */
function stripComments(text: string): string {
  let output = "";
  let index = 0;
  let inBlockComment = false;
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
      output += char === "\n" ? "\n" : " ";
      index += 1;
      continue;
    }

    if (quote) {
      if (char === "\\") {
        output += "  ";
        index += 2;
        continue;
      }
      if (char === quote) quote = "";
      if (char === "\n") quote = "";
      output += char;
      index += 1;
      continue;
    }

    if (char === "/" && next === "/") {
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
 * The keys of the `ROUTES` object literal, and only those.
 *
 * Brace-matched from the declaration rather than line-matched, because one entry —
 * `providers` — has an arrow-function body containing `Promise.resolve({ providers: ... })`.
 * A naive key scan counts that inner `providers` as a second route, and a scan that
 * tolerates it by anchoring to the start of a line silently stops working the first time
 * somebody reformats an entry onto one line. Tracking depth means the extractor is
 * indifferent to formatting, which is the property a gate needs if it is to survive
 * `prettier` being run over the file.
 *
 * Depth 1 is the object's own level: `{` opens it, so its keys sit at depth 1 and anything
 * nested inside a handler body is deeper and ignored.
 */
function routeKeys(source: string): string[] {
  const code = stripComments(source);
  const declaration = /export\s+const\s+ROUTES[^=]*=\s*\{/.exec(code);
  if (declaration === null) {
    throw new Error(
      "Could not find `export const ROUTES ... = {` in integrations/index.ts. If the router " +
        "was renamed or restructured, this extractor needs to follow it — do not delete the " +
        "test, because the mismatch it catches is invisible to every other gate.",
    );
  }

  const start = declaration.index + declaration[0].length;
  const keys: string[] = [];
  let depth = 1;
  let index = start;
  let quote = "";
  /** Text since the last `,` or `{` at depth 1 — a candidate `key:` or `"key":`. */
  let segment = "";

  while (index < code.length && depth > 0) {
    const char = code[index] as string;

    if (quote) {
      if (char === "\\") {
        index += 2;
        continue;
      }
      if (char === quote) quote = "";
      segment += char;
      index += 1;
      continue;
    }
    if (char === '"' || char === "'" || char === "`") {
      quote = char;
      segment += char;
      index += 1;
      continue;
    }

    if (char === "{" || char === "(" || char === "[") {
      depth += 1;
      segment += char;
      index += 1;
      continue;
    }
    if (char === "}" || char === ")" || char === "]") {
      depth -= 1;
      if (depth === 0) break;
      segment += char;
      index += 1;
      continue;
    }

    // A separator at the object's own level ends one entry and begins the next.
    if (char === "," && depth === 1) {
      segment = "";
      index += 1;
      continue;
    }

    if (char === ":" && depth === 1) {
      const key = /(?:"([A-Za-z0-9_-]+)"|'([A-Za-z0-9_-]+)'|([A-Za-z0-9_$]+))\s*$/.exec(segment);
      const name = key?.[1] ?? key?.[2] ?? key?.[3];
      if (name !== undefined) keys.push(name);
      // Everything up to the next depth-1 comma is this entry's value, not a key.
      segment = "";
      index += 1;
      // Skip the value wholesale so a `?:` or an object inside it cannot be misread.
      let valueDepth = 0;
      let valueQuote = "";
      while (index < code.length) {
        const inner = code[index] as string;
        if (valueQuote) {
          if (inner === "\\") {
            index += 2;
            continue;
          }
          if (inner === valueQuote) valueQuote = "";
          index += 1;
          continue;
        }
        if (inner === '"' || inner === "'" || inner === "`") {
          valueQuote = inner;
          index += 1;
          continue;
        }
        if (inner === "{" || inner === "(" || inner === "[") valueDepth += 1;
        if (inner === "}" || inner === ")" || inner === "]") {
          if (valueDepth === 0) break;
          valueDepth -= 1;
        }
        if (inner === "," && valueDepth === 0) break;
        index += 1;
      }
      continue;
    }

    segment += char;
    index += 1;
  }

  return keys;
}

/**
 * Every action name the frozen client is capable of sending.
 *
 * Extracted from `action: "..."` literals, which is the single shape
 * `integrationService.ts` uses to name an action — every one of its methods builds a body
 * through the same `call({ action: ... })` helper. Comments are stripped first so that a
 * note mentioning a retired action name cannot demand a route for it.
 */
function clientActions(source: string): string[] {
  const code = stripComments(source);
  const found = new Set<string>();
  for (const match of code.matchAll(/\baction:\s*"([A-Za-z0-9_-]+)"/g)) {
    found.add(match[1] as string);
  }
  return [...found].sort();
}

const index = readFileSync(INDEX, "utf8");
const client = readFileSync(CLIENT, "utf8");

describe("the frozen wire contract", () => {
  test("every action the client sends has a handler in ROUTES", () => {
    const routes = new Set(routeKeys(index));
    const missing = clientActions(client).filter((action) => !routes.has(action));

    const report =
      missing.length === 0
        ? ""
        : `\nintegrationService.ts can send these actions and integrations/index.ts has no ` +
          `ROUTES entry for them. Each one is a 400 reading '"<action>" is not something ` +
          `this function does', reachable only by deploying and clicking the button — the ` +
          `handlers may well exist and be tested, because an exported function nothing ` +
          `references is not a type error. Register them in ROUTES.\n` +
          missing.map((action) => `  ${action}`).join("\n") +
          `\n`;
    expect(report).toBe("");
  });

  test("every ROUTES entry is one the client can reach", () => {
    // The other direction, which catches a different mistake: a handler registered under a
    // misspelt name. Wiring `"sync_status"` when the client sends `"sync-status"` leaves the
    // first test passing only if the correct entry also exists, and leaves dead weight in the
    // router either way. There is no legitimate route the client cannot name — the queue
    // calls `run-jobs` through the same client — so anything unreachable here is a typo.
    const actions = new Set(clientActions(client));
    const unreachable = routeKeys(index).filter((route) => !actions.has(route));

    const report =
      unreachable.length === 0
        ? ""
        : `\nThese ROUTES entries are not sent by integrationService.ts, so nothing can ` +
          `reach them. Usually a misspelling of a real action name; if a route is genuinely ` +
          `meant for a caller outside the app, say so here and add it to this test's ` +
          `expectations rather than widening the rule.\n` +
          unreachable.map((route) => `  ${route}`).join("\n") +
          `\n`;
    expect(report).toBe("");
  });

  test("the contract is the fifteen actions both sides were built against", () => {
    // Pinned deliberately. The two tests above check the halves agree with *each other*,
    // which they would also do if a rename were applied consistently to both — and a rename
    // is a breaking change for any client already deployed in a browser. This is the third
    // party to that agreement: the count and the spelling, written down.
    //
    // It grew from eleven to thirteen when the MetaTrader connector arrived, and to fifteen
    // with the FortaFlow-managed gateway (FFB-134, `managed-connect`/`managed-revoke`) — both
    // additive, and the
    // direction of that change is the whole reason this pin is safe to edit here. Adding an
    // action is additive: a browser running the old bundle never sends `connector-pair`, so
    // it cannot break. Renaming or removing one is not, and the fix for a failure here is
    // never to reach for this list first — check which half moved, and whether the deployed
    // client can still name it.
    expect(clientActions(client)).toEqual([
      "connect",
      "connections",
      // Both connector actions are the trader's own UI talking about the machine beside
      // their terminal. Neither is reachable by the connector itself: it authenticates as a
      // device against `supabase/functions/connector/`, not as a user against this function,
      // and the two never share a route.
      "connector-pair",
      "connector-revoke",
      "disconnect",
      // FFB-134: the customer's two touch points with the FortaFlow-managed MT5 gateway.
      "managed-connect",
      "managed-revoke",
      "oauth-callback",
      "oauth-url",
      "providers",
      "reconcile",
      "run-jobs",
      "sync",
      "sync-status",
      "verify",
    ]);
  });
});

/**
 * Tests for the extractor itself.
 *
 * The same reasoning as the self-tests in `testability.test.ts`: a gate whose failure path
 * has only ever run against a tree that passes is a gate nobody has watched work. The two
 * cases that matter are the ones the real files contain — a nested object inside a handler
 * body, and an action name appearing in prose.
 */
describe("the extractor itself", () => {
  test("a nested object inside a handler body does not register a route", () => {
    const source = `export const ROUTES: Record<string, Handler> = {
      providers: () => Promise.resolve({ providers: list(), extra: { nested: 1 } }),
      connect: connectAction,
    };`;
    expect(routeKeys(source)).toEqual(["providers", "connect"]);
  });

  test("a quoted key with a hyphen is registered under its real name", () => {
    const source = `export const ROUTES: Record<string, Handler> = {
      "sync-status": syncStatusAction,
      "run-jobs": runJobsAction,
    };`;
    expect(routeKeys(source)).toEqual(["sync-status", "run-jobs"]);
  });

  test("an action named only in a comment is not a route and is not a client action", () => {
    const source = `export const ROUTES: Record<string, Handler> = {
      // The sync engine registers \`worker\` by adding an entry here.
      /* Also not: replay */
      sync: syncAction,
    };`;
    expect(routeKeys(source)).toEqual(["sync"]);
    expect(
      clientActions(`// call({ action: "worker" }) was removed\ncall({action:"sync"})`),
    ).toEqual(["sync"]);
  });

  test("a route whose value spans lines does not swallow the next key", () => {
    const source = `export const ROUTES: Record<string, Handler> = {
      providers: () =>
        Promise.resolve({ providers: publicDescriptors(isConfigured) }),
      verify: verifyAction,
      disconnect: disconnectAction,
    };`;
    expect(routeKeys(source)).toEqual(["providers", "verify", "disconnect"]);
  });

  test("a missing ROUTES declaration fails loudly rather than reporting no routes", () => {
    // The dangerous failure mode: if the extractor quietly returned `[]` when it could not
    // find the object, both directions of the contract check would pass vacuously and the
    // gate would be off with a green tick beside it.
    expect(() => routeKeys("const SOMETHING_ELSE = { a: 1 };")).toThrow(/ROUTES/);
  });
});
