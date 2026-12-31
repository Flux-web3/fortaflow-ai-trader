/**
 * F-3 guard (owner-approved removal, 19 Dec 2026): MetaApi is gone from the server.
 *
 * MetaApi held traders' MetaTrader passwords under one account-wide, trade-capable vendor
 * token, and the `broker` function never enforced the investor (read-only) password. These
 * checks fail the build if a MetaApi client, endpoint or token read comes back into any
 * Edge Function, and pin the broker's closed MetaTrader answers.
 */
import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dir, "..", "..");
const functionsDir = join(root, "supabase", "functions");

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return sourceFiles(path);
    return /\.(ts|js|mjs)$/.test(name) ? [path] : [];
  });
}

/** Source with comments removed, so the history notes that explain the removal are allowed. */
function code(path: string): string {
  return readFileSync(path, "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|[^:"'`])\/\/.*$/gm, "$1");
}

describe("no MetaApi in Edge Functions (F-3)", () => {
  const files = sourceFiles(functionsDir);

  test("the scan sees the broker function", () => {
    expect(files.some((f) => f.endsWith(join("broker", "index.ts")))).toBe(true);
  });

  test("the MetaApi client module is deleted", () => {
    expect(existsSync(join(functionsDir, "broker", "metaapi.ts"))).toBe(false);
  });

  for (const pattern of [/agiliumtrade/i, /METAAPI_(TOKEN|REGION)/, /from\s+["'][^"']*metaapi/i]) {
    test(`no executable code matches ${pattern}`, () => {
      const hits = files.filter((f) => pattern.test(code(f)));
      expect(hits).toEqual([]);
    });
  }
});

describe("broker: MetaTrader is closed, cTrader is untouched", () => {
  const broker = code(join(functionsDir, "broker", "index.ts"));

  test("connect-mt answers 410 without doing anything else", () => {
    expect(broker).toMatch(
      /action === "connect-mt"\) return json\(\{ error: METATRADER_CLOSED \}, 410\)/,
    );
  });

  test("providers never advertises MetaTrader", () => {
    expect(broker).toMatch(/mt: false/);
  });

  test("a MetaTrader row is refused before it can be marked syncing", () => {
    const refuse = broker.indexOf('if (connection.platform !== "ctrader") return json(');
    const sync = broker.indexOf("await syncConnection(db, connection)");
    expect(refuse).toBeGreaterThan(-1);
    expect(sync).toBeGreaterThan(refuse);
  });

  test("the cTrader actions are still routed", () => {
    for (const action of ['"ctrader-url"', '"connect-ctrader"', '"sync"', '"disconnect"']) {
      expect(broker).toContain(`action === ${action}`);
    }
  });
});
