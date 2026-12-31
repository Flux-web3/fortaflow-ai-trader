/**
 * What a database check cannot see: other companies the server talks to, and who may switch
 * deletion on. Both are fixed lists, so a change has to be looked at.
 */
import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "../../..");
const code = (dir: string) =>
  (readdirSync(join(ROOT, dir), { recursive: true }) as string[])
    .filter((file) => /\.tsx?$/.test(file))
    .map((file) => ({
      file: `${dir}/${file}`,
      text: readFileSync(join(ROOT, dir, file), "utf8")
        .replace(/\/\*[\s\S]*?\*\//g, "")
        .replace(/^\s*\/\/.*$/gm, ""),
    }));

test("every other company the server can send something to is in the runbook", () => {
  const hosts = new Set(
    code("supabase/functions").flatMap(({ text }) =>
      [...text.matchAll(/["'`](?:https|wss):\/\/([a-z0-9.-]+\.[a-z]+)/gi)].map((m) =>
        m[1]!.split(".").slice(-2).join("."),
      ),
    ),
  );
  hosts.delete("github.io"); // documentation
  expect([...hosts].sort()).toEqual([
    "anthropic.com",
    "binance.com",
    "binance.vision",
    "binancefuture.com",
    "bybit.com",
    "coinbase.com",
    "ctrader.com",
    "kraken.com",
    "okx.com",
    "yahoo.com",
  ]);
  const runbook = readFileSync(join(ROOT, "docs/operations/account-data-runbook.md"), "utf8");
  for (const name of [
    "Anthropic",
    "Binance",
    "Bybit",
    "Coinbase",
    "cTrader",
    "Kraken",
    "OKX",
    "Yahoo",
  ])
    expect(runbook).toContain(name);
});

test("only the function's own environment switches deletion on", () => {
  const reads = [...code("supabase/functions"), ...code("src")].filter(({ text }) =>
    /ACCOUNT_DELETION_ENABLED|DELETION_RECORD_STORES/.test(text),
  );
  expect(reads.map(({ file }) => file)).toEqual(["supabase/functions/account-data/index.ts"]);
  const text = reads[0]!.text;
  // Asked before anything about the request beyond its origin and method, and nowhere else.
  expect(text.match(/ACCOUNT_DELETION_ENABLED/g)).toHaveLength(1);
  const gate = text.indexOf('if (Deno.env.get("ACCOUNT_DELETION_ENABLED") !== "true")');
  expect(gate).toBeGreaterThan(0);
  for (const later of [
    "createClient(",
    "request.json(",
    "SERVICE_ROLE",
    "storesFrom(",
    "Authorization",
  ])
    expect(text.indexOf(later, text.indexOf("Deno.serve"))).toBeGreaterThan(gate);
});
