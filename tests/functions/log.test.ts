/** FFB-046: one line per request, with no way to put customer data or a secret in it. */
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { logOutcome, safeDetail } from "../../supabase/functions/_shared/log.ts";

describe("edge log", () => {
  test("drops any field that is not on the list", () => {
    const lines: string[] = [];
    const extra = { userId: "u", body: { note: "private" } };
    logOutcome({ fn: "coach", outcome: "ok", requestId: "r", ms: 5, ...extra }, (l) =>
      lines.push(l),
    );
    expect(Object.keys(JSON.parse(lines[0]!)).sort()).toEqual([
      "at",
      "fn",
      "ms",
      "outcome",
      "requestId",
    ]);
  });

  test("redacts tokens and addresses from an unexpected error, and cuts it short", () => {
    const jwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9P";
    const text = safeDetail(new Error(`Bearer ${jwt} for someone@example.test ${"x".repeat(900)}`));
    expect(text).not.toContain(jwt);
    expect(text).not.toContain("someone@example.test");
    expect(text.length).toBeLessThanOrEqual(300);
    const id = "3132f7ec-55f2-4a93-b661-ad257d9ab59c";
    expect(safeDetail(new Error(`no row for ${id} in ${id.toUpperCase()}/a.png`))).toBe(
      "Error: no row for <id> in <id>/a.png",
    );
    expect(safeDetail({ secret: "s" })).toBe("a non-error was thrown");
  });

  test("no function prints a raw error, and none returns an unexpected one", () => {
    for (const fn of [
      "account-data",
      "broker",
      "chart-vision",
      "coach",
      "market-data",
      "strategy-interpret",
    ]) {
      const source = readFileSync(`supabase/functions/${fn}/index.ts`, "utf8");
      expect(source).toContain("requestLog(");
      expect(source).not.toMatch(/console\.\w+\([^)]*\berror\b/);
    }
    expect(readdirSync("supabase/functions/_shared").sort()).toEqual(["caller.ts", "log.ts"]);
  });
});
