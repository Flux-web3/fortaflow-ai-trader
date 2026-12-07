/**
 * MVP release gate (R-64): no live order-write path exists.
 *
 * FortaFlow may READ a trader's orders, fills and positions. It must never place, amend,
 * cancel or close one. That is a property of the shipped code, not of the UI, so this
 * scans every server and client source tree for the venue APIs that write orders:
 * each pattern names a real order-write endpoint or message of a venue FortaFlow
 * integrates (or MT5's `order_send`). Reads of the same venues (`/allOrders`,
 * `/openOrders`, `orders-history`, `history-deals`…) are deliberately not matched.
 *
 * Account LIFECYCLE calls (MetaApi provision/deploy/delete of a read-only connection) are
 * not order writes and are not matched either.
 */
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

const ROOT = new URL("../../", import.meta.url).pathname;
const TREES = ["src", "supabase/functions", "connector/fortaflow_connector", "gateway"];

const FORBIDDEN: { venue: string; pattern: RegExp; sample: string }[] = [
  { venue: "MT5 (python)", pattern: /\border_send\s*\(/, sample: "mt5.order_send(request)" },
  {
    venue: "MT5 (python)",
    pattern: /getattr\([^)]*["']order_send["']/,
    sample: 'getattr(mt5, "order_send")',
  },
  // FFB-134: the FortaFlow-managed MT5 gateway and its MQL5 bridge. MQL5 trade functions and
  // the standard-library trade class; MQL4 equivalents so a future MT4 bridge is covered too.
  {
    venue: "MQL5",
    pattern: /\b(OrderSend|OrderSendAsync|OrderCheck)\s*\(/,
    sample: "OrderSend(request, result);",
  },
  {
    venue: "MQL5",
    pattern: /#include\s*<Trade\\|\bCTrade\b|\bCPositionInfo\b.*\.(Close|Modify)\(/,
    sample: "#include <Trade\\Trade.mqh>",
  },
  {
    venue: "MQL4",
    pattern: /\b(OrderClose|OrderCloseBy|OrderModify|OrderDelete)\s*\(/,
    sample: "OrderClose(ticket, lots, Bid, 3);",
  },
  {
    venue: "MetaApi",
    pattern: /\/accounts\/[^"'`\s]*\/trade["'`?]/,
    sample: "`/users/current/accounts/${id}/trade`",
  },
  {
    venue: "cTrader",
    pattern:
      /ProtoOA(NewOrderReq|AmendOrderReq|CancelOrderReq|ClosePositionReq|AmendPositionSLTPReq)/,
    sample: "ProtoOANewOrderReq",
  },
  {
    venue: "Binance",
    pattern:
      /["'`]\/(api\/v3|fapi\/v1|dapi\/v1|sapi\/v1\/margin)\/(order(\/oco|\/test|\/cancelReplace)?|batchOrders|allOpenOrders)["'`?]/,
    sample: '"/fapi/v1/order"',
  },
  {
    venue: "Bybit",
    pattern:
      /\/v5\/(order\/(create|amend|cancel|cancel-all|create-batch|amend-batch|cancel-batch)|position\/trading-stop)/,
    sample: '"/v5/order/create"',
  },
  {
    venue: "OKX",
    pattern:
      /\/api\/v5\/trade\/(order|batch-orders|cancel-order|cancel-batch-orders|amend-order|amend-batch-orders|close-position|order-algo|cancel-algos)["'`?]/,
    sample: '"/api/v5/trade/order"',
  },
  {
    venue: "Coinbase",
    pattern: /\/api\/v3\/brokerage\/orders(\/(batch_cancel|edit|close_position|preview))?["'`?]/,
    sample: '"/api/v3/brokerage/orders"',
  },
  {
    venue: "Kraken",
    pattern:
      /\/0\/private\/(AddOrder|AddOrderBatch|AmendOrder|EditOrder|CancelOrder|CancelAll|CancelAllOrdersAfter|Withdraw|WalletTransfer)["'`]/,
    sample: '"/0/private/AddOrder"',
  },
];

function files(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name.startsWith(".")) continue;
    const path = join(dir, name);
    if (statSync(path).isDirectory()) out.push(...files(path));
    // "/"-separated on every platform, so the coverage checks below hold on Windows too.
    else if (/\.(ts|tsx|js|mjs|py|mq5|mq4|mqh)$/.test(name)) out.push(path.replace(/\\/g, "/"));
  }
  return out;
}

/** Source with comments removed, so a sentence ABOUT a forbidden call is not a call. */
function code(path: string): string {
  const text = readFileSync(path, "utf8");
  if (path.endsWith(".py")) {
    return text
      .replace(/("""|''')[\s\S]*?\1/g, "")
      .split("\n")
      .map((l) => l.replace(/(^|\s)#.*$/, ""))
      .join("\n");
  }
  return text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");
}

describe("no live order-write path (R-64)", () => {
  test("each pattern really detects its venue's order-write call (no vacuous scan)", () => {
    for (const { venue, pattern, sample } of FORBIDDEN) {
      expect({ venue, hit: pattern.test(sample) }).toEqual({ venue, hit: true });
    }
  });

  test("the scan covers the client, every Edge Function and the MT5 connector", () => {
    const all = TREES.flatMap((t) => files(join(ROOT, t)));
    expect(all.some((f) => f.includes("/supabase/functions/broker/"))).toBe(true);
    expect(all.some((f) => f.includes("/supabase/functions/integrations/providers/"))).toBe(true);
    expect(all.some((f) => f.endsWith("mt5_readonly.py"))).toBe(true);
    // FFB-134: the managed gateway and its first-party MQL5 bridge are scanned too.
    expect(all.some((f) => f.endsWith("gateway/mql5/FortaFlowBridge.mq5"))).toBe(true);
    expect(all.some((f) => f.endsWith("gateway/src/worker.ts"))).toBe(true);
    expect(all.length).toBeGreaterThan(100);
  });

  test("no source file contains an order-write endpoint, message or call", () => {
    const hits: string[] = [];
    for (const file of TREES.flatMap((t) => files(join(ROOT, t)))) {
      const body = code(file);
      for (const { venue, pattern } of FORBIDDEN) {
        if (pattern.test(body)) hits.push(`${venue}: ${file.slice(ROOT.length)}`);
      }
    }
    expect(hits).toEqual([]);
  });

  test("the reads FortaFlow does make are not mistaken for writes", () => {
    for (const read of [
      '"/api/v3/allOrders"',
      '"/fapi/v1/openOrders"',
      '"/v5/order/history"',
      '"/api/v5/trade/orders-history-archive"',
      '"/0/private/ClosedOrders"',
      '"/api/v3/brokerage/orders/historical/batch"',
      // MQL5 reads the bridge uses must not trip the MQL patterns.
      "HistoryOrderGetTicket(i)",
      "OrderGetTicket(i)",
      "OrdersTotal()",
      "HistorySelect(from, to)",
      "PositionGetTicket(i)",
    ]) {
      expect(FORBIDDEN.filter(({ pattern }) => pattern.test(read)).map((f) => f.venue)).toEqual([]);
    }
  });
});
