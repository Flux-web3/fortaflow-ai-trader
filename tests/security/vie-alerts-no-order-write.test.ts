/**
 * FFR-070 / AC-VIE-11, 12, 17: VIE alerts are informational. No part of the alert path —
 * evaluator, delivery, migration, client service or UI — can place, amend or cancel an
 * order, or reach any broker, exchange or trading table.
 *
 * Complements tests/security/no-order-write.test.ts (which scans every tree for venue
 * order-write endpoints) with properties specific to this feature:
 *   1. the vie-alerts function makes no network call of its own and imports nothing
 *      outside its directory except the database client in index.ts;
 *   2. none of its files, the 0026 migration or the alert client code names an order,
 *      position, broker, connector or provider table, or an order-placing verb;
 *   3. the database apply function accepts exactly four lifecycle actions, and the
 *      handler accepts exactly four scheduler actions.
 * The behavioural halves (an unknown action is refused by the DB and by the handler) are
 * in tests/sql/vie_alerts.sql and tests/functions/vie-alerts/handler.test.ts.
 */
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { ACTIONS } from "../../supabase/functions/vie-alerts/core/config.ts";

const ROOT = new URL("../../", import.meta.url).pathname;
const FUNCTION_DIR = join(ROOT, "supabase/functions/vie-alerts");
const MIGRATION = join(ROOT, "supabase/migrations/0026_vie_alerts.sql");

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    return statSync(p).isDirectory() ? walk(p) : p.endsWith(".ts") || p.endsWith(".tsx") ? [p] : [];
  });
}

/** Client code of the alert feature, found by name so a new file cannot slip past. */
function clientFiles(): string[] {
  return walk(join(ROOT, "src")).filter((p) =>
    /vie-?alert|vieAlert|watchlist/i.test(relative(join(ROOT, "src"), p)),
  );
}

const TRADING_TABLES =
  /\b(provider_orders|provider_positions|provider_executions|provider_balances|broker_connections|broker_credentials|connector_devices|mt_gateway_\w+|trades)\b/;
const ORDER_VERBS =
  /\b(placeOrder|place_order|submitOrder|submit_order|createOrder|create_order|newOrder|new_order|cancelOrder|cancel_order|amendOrder|amend_order|closePosition|close_position|order_send|executeTrade|execute_trade)\b/i;
const strip = (src: string) =>
  src
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|[^:])\/\/.*$/gm, "$1")
    .replace(/^\s*--.*$/gm, "");

describe("vie-alerts function: no outbound calls, no trading reach", () => {
  const files = walk(FUNCTION_DIR);

  test("the function tree exists and is scanned", () => {
    expect(files.length).toBeGreaterThanOrEqual(9);
  });

  test.each(files.map((f) => [relative(ROOT, f), f]))("%s makes no network call", (_n, f) => {
    const src = strip(readFileSync(f, "utf8"));
    expect(src).not.toMatch(/\bfetch\s*\(|XMLHttpRequest|WebSocket|Deno\.connect|https?:\/\//);
  });

  test.each(files.map((f) => [relative(ROOT, f), f]))(
    "%s imports only its own directory",
    (_n, f) => {
      const src = readFileSync(f, "utf8");
      const imports = [...src.matchAll(/^\s*import[^"']*["']([^"']+)["']/gm)].map((m) => m[1]);
      for (const spec of imports) {
        if (f.endsWith("vie-alerts/index.ts") && spec === "npm:@supabase/supabase-js@2.112.3")
          continue;
        expect(
          spec!.startsWith("./") || (spec!.startsWith("../") && !spec!.startsWith("../../")),
        ).toBe(true);
        if (spec!.startsWith("../")) expect(f.includes("/vie-alerts/core/")).toBe(true);
      }
    },
  );

  test.each(files.map((f) => [relative(ROOT, f), f]))(
    "%s names no trading table or order verb",
    (_n, f) => {
      const src = strip(readFileSync(f, "utf8"));
      expect(src).not.toMatch(TRADING_TABLES);
      expect(src).not.toMatch(ORDER_VERBS);
    },
  );
});

describe("migration 0026: alert tables only", () => {
  const sql = strip(readFileSync(MIGRATION, "utf8"));

  test("references no trading, broker or provider table", () => {
    expect(sql).not.toMatch(TRADING_TABLES);
    expect(sql).not.toMatch(/\bpublic\.(provider|broker|connector)_/);
  });

  test("vie_alert_apply accepts exactly the four lifecycle actions", () => {
    expect(sql).toMatch(/if p_action not in \('open', 'extend', 'invalidate', 'none'\) then/);
  });

  test("in-app is the only channel the schema can hold", () => {
    expect(sql.match(/check \(channel = 'in_app'\)/g)?.length).toBe(2);
    expect(sql).not.toMatch(/\b(email|sms|telegram|web_push|webpush)\b/i);
  });
});

describe("scheduler actions", () => {
  test("exactly evaluate, deliver, tick and purge", () => {
    expect([...ACTIONS].sort()).toEqual(["deliver", "evaluate", "purge", "tick"]);
  });
});

describe("alert client code", () => {
  test.each(clientFiles().map((f) => [relative(ROOT, f), f]))(
    "%s has no order path or trade instruction",
    (_n, f) => {
      const src = strip(readFileSync(f, "utf8"));
      // Client code reaches a table only by its quoted name (.from("…")), so prose such as
      // "trades unusually" is not a reference; a quoted trading-table name is.
      expect(src).not.toMatch(new RegExp(`["'\`]${TRADING_TABLES.source}["'\`]`));
      expect(src).not.toMatch(ORDER_VERBS);
      expect(src).not.toMatch(/functions\.invoke\(\s*["'`](broker|integrations|connector)/);
      // No call-to-action to trade on an alert.
      expect(src).not.toMatch(/>\s*(Buy|Sell|Long|Short|Trade now|Enter trade|Place order)\s*</);
    },
  );
});
