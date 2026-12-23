/**
 * Opening a page must not hand the visitor's IP address to a font or asset host.
 *
 * The privacy notice says so. scripts/e2e/external-requests.mjs proves it in real browsers;
 * this catches the usual way back in, a pasted <link> or @import, before a browser runs.
 */
import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dir, "../..");
const files = (dir: string): string[] =>
  readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? files(path) : [path];
  });
const read = (path: string) => readFileSync(join(root, path), "utf8");

const ASSET_HOSTS =
  /fonts\.googleapis|fonts\.gstatic|use\.typekit|fonts\.bunny|cdnjs|jsdelivr|unpkg\.com|googletagmanager/i;

describe("no third-party page assets", () => {
  test("no source or public file names a font or script host", () => {
    const hits = [...files(join(root, "src")), ...files(join(root, "public"))]
      .filter((path) => /\.(tsx?|css|html|js|svg|webmanifest)$/.test(path))
      .filter((path) => ASSET_HOSTS.test(readFileSync(path, "utf8")));
    expect(hits).toEqual([]);
  });

  test("the stylesheet loads nothing from another site", () => {
    expect(read("src/styles.css")).not.toMatch(/(@import|url\()\s*["'(]?\s*(https?:)?\/\//);
  });

  test("every font the design system names is one we bundle", () => {
    const css = read("src/styles.css");
    const packages = [...css.matchAll(/@import "(@fontsource-variable\/[^"]+)"/g)].map((m) => m[1]);
    const bundled = packages.flatMap((name) => {
      const sheet = join(root, "node_modules", name ?? "", "index.css");
      expect(existsSync(sheet)).toBe(true);
      return [...readFileSync(sheet, "utf8").matchAll(/font-family: '([^']+)'/g)].map((m) => m[1]);
    });
    const named = [...css.matchAll(/--font-(?:display|sans|mono): "([^"]+)"/g)].map((m) => m[1]);
    expect(named).toHaveLength(3);
    for (const family of named) expect(bundled).toContain(family);
    expect(read("src/components/charts/chrome.ts")).toContain(named[2] ?? "missing");
  });
});
