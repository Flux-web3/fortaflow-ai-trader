/**
 * FFB-134 — bridge snapshot parsing and mapping onto the EXISTING connector ingest contract,
 * checked against the real server mappers.
 */
import { describe, expect, test } from "bun:test";

import {
  BRIDGE_PROTOCOL,
  mapSnapshot,
  parseSnapshot,
  serverOffsetSec,
  SnapshotError,
} from "../../gateway/src/bridge";
import { account, accountRow, dealRow, NOW, OFFSET, orderRow, positionRow, srv } from "./helpers";

const RID = "00000000-0000-4000-8000-000000000001";

function snapshot(over: Record<string, unknown> = {}) {
  const a = account("5551234");
  return {
    protocol: BRIDGE_PROTOCOL,
    requestId: RID,
    serverTime: srv(NOW),
    gmtTime: Math.floor(NOW / 1000),
    terminal: { connected: true, build: 5000, company: "Sim" },
    account: {
      login: 5551234,
      server: a.server,
      currency: "USD",
      company: "Sim",
      name: "Jane Holder",
      tradeAllowed: false,
      balance: 10000,
      equity: 10150,
      margin: 0,
      marginFree: 10150,
      profit: 150,
      leverage: 100,
      tradeMode: 0,
    },
    positions: { complete: true, rows: a.positions },
    orders: { complete: true, rows: a.openOrders },
    historyOrders: { complete: true, from: 0, to: srv(NOW), rows: a.historyOrders },
    deals: { complete: true, from: 0, to: srv(NOW), rows: a.deals },
    errors: [],
    ...over,
  };
}

describe("parse", () => {
  test("strict: wrong protocol, missing clock, malformed sections and replayed request ids are refused", () => {
    expect(() => parseSnapshot({ ...snapshot(), protocol: "x" }, RID)).toThrow(SnapshotError);
    expect(() => parseSnapshot({ ...snapshot(), serverTime: "now" }, RID)).toThrow(/clock/);
    expect(() => parseSnapshot({ ...snapshot(), deals: { rows: [] } }, RID)).toThrow(/deals/);
    expect(() =>
      parseSnapshot({ ...snapshot(), deals: { complete: true, rows: [1] } }, RID),
    ).toThrow(/non-object/);
    expect(() => parseSnapshot(snapshot(), "00000000-0000-4000-8000-000000000002")).toThrow(
      /stale or replayed/,
    );
    expect(() => parseSnapshot({ ...snapshot(), account: null }, RID)).toThrow(/account/);
  });
  test("server offset is rounded to the quarter hour", () => {
    expect(serverOffsetSec({ serverTime: 1000 + 7199, gmtTime: 1000 })).toBe(7200);
    expect(serverOffsetSec({ serverTime: 1000 + 19800 + 3, gmtTime: 1000 })).toBe(19800);
  });
});

describe("map", () => {
  const m = mapSnapshot(parseSnapshot(snapshot(), RID));

  test("times: broker server time is converted to UTC", () => {
    expect(m.serverOffsetSec).toBe(OFFSET);
    const deal = m.payload.deals.find((d) => d["ticket"] === "5002")!;
    expect(deal["time"]).toBe(new Date(NOW - 10 * 86_400_000).toISOString().replace(".000Z", "Z"));
  });

  test("tickets stay strings; 0 means none; unset levels are null, not zero", () => {
    const p1 = m.payload.positions!.find((p) => p["ticket"] === "9001")!;
    expect(p1["sl"]).toBeNull();
    expect(p1["tp"]).toBe(1.1);
    expect(p1["type"]).toBe("POSITION_TYPE_BUY");
    const o = m.payload.orders.find((x) => x["ticket"] === "7001")!;
    expect(o["positionId"]).toBeNull();
    expect(o["type"]).toBe("ORDER_TYPE_BUY_LIMIT");
    expect(o["state"]).toBe("ORDER_STATE_PLACED");
  });

  test("missing stays missing; numeric zero stays zero", () => {
    const dep = m.payload.deals.find((d) => d["ticket"] === "5000")!;
    expect(dep["volume"]).toBe(0);
    expect(dep["symbol"]).toBeNull();
    expect(m.payload.account["credit"]).toBeNull(); // not sent → null, never 0
    expect(m.payload.account["margin"]).toBe(0);
  });

  test("the account holder's name is not collected", () => {
    expect(JSON.stringify(m.payload)).not.toContain("Jane Holder");
    expect(m.payload.account["name"]).toBeUndefined();
    expect(m.payload.account["label"]).toBe("5551234");
  });

  test("open and history orders are both sent; refusals are counted, not hidden", () => {
    const bad = snapshot({
      deals: { complete: true, rows: [{ ticket: "12.5" }, { ticket: "0" }, ...account("1").deals] },
    });
    const mm = mapSnapshot(parseSnapshot(bad, RID));
    expect(mm.refused.deals).toBe(2);
    expect(mm.payload.orders.map((o) => o["ticket"]).sort()).toEqual(["6001", "7001"]);
  });

  test("an incomplete positions read is never sent as 'no positions' (ingest would prune)", () => {
    const mm = mapSnapshot(
      parseSnapshot(snapshot({ positions: { complete: false, rows: [] } }), RID),
    );
    expect("positions" in mm.payload).toBe(false);
    expect(mm.complete.positions).toBe(false);
    expect(mm.notes.join()).toContain("not pruned");
  });

  test("an incomplete history read is flagged", () => {
    const mm = mapSnapshot(
      parseSnapshot(
        snapshot({
          deals: { complete: false, rows: [] },
          errors: [{ section: "deals", code: 4401, message: "" }],
        }),
        RID,
      ),
    );
    expect(mm.complete.deals).toBe(false);
    expect(mm.notes.join()).toContain("cursor not advanced");
    expect(mm.notes.join()).toContain("4401");
  });

  test("CONTRACT: every mapped row is accepted by the real connector ingest mappers", () => {
    const now = new Date(NOW).toISOString();
    const acc = accountRow(m.payload.account, now)!;
    expect(acc["external_id"]).toBe("5551234");
    expect(acc["server"]).toBe("FortaSim-Demo");
    expect(acc["balance"]).toBe(10000);
    for (const p of m.payload.positions!) expect(positionRow(p, now)).not.toBeNull();
    for (const o of m.payload.orders) expect(orderRow(o, now)).not.toBeNull();
    const trades = m.payload.deals.filter(
      (d) => d["type"] === "DEAL_TYPE_BUY" || d["type"] === "DEAL_TYPE_SELL",
    );
    for (const d of trades) expect(dealRow(d, now)).not.toBeNull();
    // Hedging: two positions on one symbol, opposite sides, both mapped.
    const sides = m.payload.positions!.map((p) => positionRow(p, now)!["side"]);
    expect(new Set(sides).size).toBe(2);
  });
});
