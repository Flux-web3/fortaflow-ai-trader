/**
 * The privacy notice matches the code, for every part a test can check.
 *
 * It cannot prove the notice is legally sufficient. It fails when someone adds a cookie, an
 * outside company or a delete control, or removes one, and leaves the notice behind.
 */
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dir, "../..");
const read = (path: string) => readFileSync(join(root, path), "utf8");
const files = (dir: string): string[] =>
  readdirSync(join(root, dir)).flatMap((name) => {
    const path = join(dir, name);
    return statSync(join(root, path)).isDirectory() ? files(path) : [path];
  });
/** Text as a reader sees it, near enough: markup out, whitespace collapsed. */
const prose = (path: string) =>
  read(path)
    .replace(/^\/\*\*[\s\S]*?\*\/$/gm, "")
    .replace(/<[^>]+>|\{" "\}/g, " ")
    .replace(/&rsquo;/g, "'")
    .replace(/\s+/g, " ");
const notice = prose("src/routes/privacy.tsx");
const code = (dirs: string[]) =>
  dirs
    .flatMap(files)
    .filter((path) => /\.(ts|tsx)$/.test(path))
    .map((path) => ({ path, text: read(path) }));

describe("privacy notice", () => {
  test("names every company the server functions contact", () => {
    // Host → the name a reader will find. A new host fails until it is added and disclosed.
    const companies: [RegExp, string][] = [
      [/(^|\.)anthropic\.com$/, "Anthropic"],
      [/(^|\.)yahoo\.com$/, "Yahoo Finance"],
      [/(^|\.)binance(future)?\.(com|vision)$/, "Binance"],
      [/(^|\.)bybit\.com$/, "Bybit"],
      [/(^|\.)coinbase\.com$/, "Coinbase"],
      [/(^|\.)kraken\.com$/, "Kraken"],
      [/(^|\.)okx\.com$/, "OKX"],
      [/(^|\.)(ctrader|ctraderapi|spotware)\.com$/, "Spotware"],
      // MetaApi is retired (F-3): nothing reaches it, and it is not a company we use.
      [/(^|\.)agiliumtrade\.ai$/, "MetaTrader"],
    ];
    const hosts = new Set<string>();
    for (const { text } of code(["supabase/functions"])) {
      const live = text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
      for (const [, host] of live.matchAll(/(?:https|wss):\/\/([a-z0-9.-]+\.[a-z]{2,})/gi))
        if (host) hosts.add(host.toLowerCase());
    }
    expect(hosts.size).toBeGreaterThan(8);
    const undisclosed = [...hosts].filter((host) => {
      const company = companies.find(([pattern]) => pattern.test(host));
      return !company || !notice.includes(company[1]);
    });
    expect(undisclosed).toEqual([]);
  });

  test("names the hosting companies and Google sign-in", () => {
    for (const name of ["Supabase", "Vercel", "Continue with Google"])
      expect(notice).toContain(name);
    expect(read("src/lib/services/authService.ts")).toContain('OAuthProvider = "google"');
    // Supabase Auth keeps Google's `picture` and `sub` with the account.
    expect(notice).toContain("a link to its profile photo");
    expect(notice).not.toMatch(/do not store a profile photo/i);
  });

  test("counts the cookies the app sets", () => {
    const writers = code(["src"]).filter(({ text }) => /document\.cookie\s*=/.test(text));
    expect(writers.map((w) => w.path).sort()).toEqual([
      "src/components/ui/sidebar.tsx",
      "src/hooks/use-stored-view.ts",
      "src/lib/theme/ThemeProvider.tsx",
    ]);
    const views = code(["src"]).filter(({ text }) => /= useStoredView[<(]/.test(text));
    expect(views.map((v) => v.path)).toEqual(["src/routes/strategies.index.tsx"]);
    expect(notice).toContain("Three functional cookies");
  });

  test("describes all three AI features, and only features that call the AI provider", () => {
    const callers = code(["supabase/functions"]).filter(({ text }) =>
      text.includes("api.anthropic.com"),
    );
    expect([...new Set(callers.map((c) => c.path.split("/")[2]))].sort()).toEqual([
      "chart-vision",
      "coach",
      "strategy-interpret",
    ]);
    for (const part of ["The AI coach.", "Reading a chart.", "Reading a strategy description."])
      expect(notice).toContain(part);
    expect(notice).not.toMatch(/only place where content/i);
    expect(notice).not.toMatch(/leave the AI out/i);
  });

  test("promises no email or contact route that does not exist", () => {
    // There is no password reset in the app. If one is added, say so in the notice.
    expect(code(["src"]).filter(({ text }) => /resetPasswordForEmail/.test(text))).toHaveLength(0);
    expect(notice).not.toMatch(/password reset/i);
    expect(notice).not.toMatch(/works today|handled by hand|handled by a person/i);
    expect(notice).toContain("[contact email to be added]");
  });

  test("makes no claim about a MetaTrader password being passed on", () => {
    expect(notice).toContain("does not ask for your MetaTrader password");
    expect(notice).not.toMatch(/investor password|bridging provider/i);
  });

  test("the Pine import still keeps the script in the browser, as the notice says", () => {
    expect(notice).toContain("not the script");
    const service = read("src/lib/services/strategyDraftService.ts");
    const columns = /\.from\("strategy_imports"\)\s*\.insert\(\{([\s\S]*?)\}\)/.exec(service)?.[1];
    expect(columns).toBeDefined();
    expect([...(columns ?? "").matchAll(/^\s+(\w+):/gm)].map((m) => m[1]).sort()).toEqual([
      "draft_id",
      "pine_version",
      "report",
      "rights_confirmed_at",
      "script_type",
      "source_bytes",
      "source_fingerprint",
      "status",
    ]);
  });
});
