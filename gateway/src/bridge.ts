/**
 * The FortaFlow MT5 bridge protocol (`fortaflow-mt5-bridge/1`).
 *
 * The first-party MQL5 bridge (`gateway/mql5/FortaFlowBridge.mq5`) runs inside the
 * FortaFlow-managed terminal and writes one JSON snapshot per request. It emits RAW MQL5
 * values: integers, doubles, enum integers, epoch seconds in BROKER SERVER TIME, tickets as
 * decimal strings. Everything semantic happens here, in one tested place:
 *
 *  - tickets: "0" → null, non-integral or non-decimal → row refused;
 *  - price levels (sl, tp, price_stoplimit): 0 → null ("not set", not "a stop at zero");
 *  - enums: integers widened to MetaQuotes names, exactly as the existing local connector
 *    did, so `supabase/functions/integrations/providers/metatrader/map/*` is reused unchanged;
 *  - TIME: MT5 reports trade times in the broker's server clock. The bridge measures
 *    `serverUtcOffsetSec = TimeTradeServer() − TimeGMT()`; we convert to true UTC here.
 *    (The superseded local connector treated those values as UTC — corrected here.) One
 *    offset per snapshot means records from across a DST change can be off by that change;
 *    that limitation is carried in the notes rather than hidden.
 *  - completeness: each section says whether the terminal read it completely. An incomplete
 *    section is NEVER sent as a complete empty result; in particular `positions` is omitted
 *    from the ingest payload unless complete, because ingest prunes positions against it.
 *  - personal data: the account holder's name is dropped (not needed; minimisation).
 *
 * The output is exactly the existing `connector` ingest wire format.
 */

export const BRIDGE_PROTOCOL = "fortaflow-mt5-bridge/1";

export class SnapshotError extends Error {
  override name = "SnapshotError";
}

type Raw = Record<string, unknown>;

const POSITION_TYPE: Record<number, string> = { 0: "POSITION_TYPE_BUY", 1: "POSITION_TYPE_SELL" };
const ORDER_TYPE: Record<number, string> = {
  0: "ORDER_TYPE_BUY",
  1: "ORDER_TYPE_SELL",
  2: "ORDER_TYPE_BUY_LIMIT",
  3: "ORDER_TYPE_SELL_LIMIT",
  4: "ORDER_TYPE_BUY_STOP",
  5: "ORDER_TYPE_SELL_STOP",
  6: "ORDER_TYPE_BUY_STOP_LIMIT",
  7: "ORDER_TYPE_SELL_STOP_LIMIT",
  8: "ORDER_TYPE_CLOSE_BY",
};
const ORDER_STATE: Record<number, string> = {
  0: "ORDER_STATE_STARTED",
  1: "ORDER_STATE_PLACED",
  2: "ORDER_STATE_CANCELED",
  3: "ORDER_STATE_PARTIAL",
  4: "ORDER_STATE_FILLED",
  5: "ORDER_STATE_REJECTED",
  6: "ORDER_STATE_EXPIRED",
  7: "ORDER_STATE_REQUEST_ADD",
  8: "ORDER_STATE_REQUEST_MODIFY",
  9: "ORDER_STATE_REQUEST_CANCEL",
};
const DEAL_TYPE: Record<number, string> = {
  0: "DEAL_TYPE_BUY",
  1: "DEAL_TYPE_SELL",
  2: "DEAL_TYPE_BALANCE",
  3: "DEAL_TYPE_CREDIT",
  4: "DEAL_TYPE_CHARGE",
  5: "DEAL_TYPE_CORRECTION",
  6: "DEAL_TYPE_BONUS",
  7: "DEAL_TYPE_COMMISSION",
  8: "DEAL_TYPE_COMMISSION_DAILY",
  9: "DEAL_TYPE_COMMISSION_MONTHLY",
  10: "DEAL_TYPE_COMMISSION_AGENT_DAILY",
  11: "DEAL_TYPE_COMMISSION_AGENT_MONTHLY",
  12: "DEAL_TYPE_INTEREST",
  13: "DEAL_TYPE_BUY_CANCELED",
  14: "DEAL_TYPE_SELL_CANCELED",
  15: "DEAL_DIVIDEND",
  16: "DEAL_DIVIDEND_FRANKED",
  17: "DEAL_TAX",
};
const DEAL_ENTRY: Record<number, string> = {
  0: "DEAL_ENTRY_IN",
  1: "DEAL_ENTRY_OUT",
  2: "DEAL_ENTRY_INOUT",
  3: "DEAL_ENTRY_OUT_BY",
};

export interface Section {
  complete: boolean;
  rows: Raw[];
  /** For history sections: the server-time window the bridge actually selected. */
  from?: number;
  to?: number;
}

export interface BridgeSnapshot {
  protocol: typeof BRIDGE_PROTOCOL;
  requestId: string;
  /** Epoch seconds, server clock and GMT, at snapshot time. */
  serverTime: number;
  gmtTime: number;
  terminal: { connected: boolean; build: number | null; company: string | null };
  account: Raw;
  positions: Section;
  orders: Section;
  historyOrders: Section;
  deals: Section;
  errors: Array<{ section: string; code: number; message: string }>;
}

const isObj = (v: unknown): v is Raw => typeof v === "object" && v !== null && !Array.isArray(v);
const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
const text = (v: unknown): string | null => (typeof v === "string" && v !== "" ? v : null);

function section(v: unknown, name: string): Section {
  if (!isObj(v) || typeof v["complete"] !== "boolean" || !Array.isArray(v["rows"])) {
    throw new SnapshotError(`section ${name} is malformed`);
  }
  const rows = (v["rows"] as unknown[]).filter(isObj);
  if (rows.length !== (v["rows"] as unknown[]).length) {
    throw new SnapshotError(`section ${name} contains a non-object row`);
  }
  const out: Section = { complete: v["complete"], rows };
  const from = num(v["from"]);
  const to = num(v["to"]);
  if (from !== null) out.from = from;
  if (to !== null) out.to = to;
  return out;
}

/** Strict parse of what the bridge wrote. Anything unexpected is an error, not a guess. */
export function parseSnapshot(input: unknown, expectedRequestId: string): BridgeSnapshot {
  if (!isObj(input)) throw new SnapshotError("snapshot is not an object");
  if (input["protocol"] !== BRIDGE_PROTOCOL) throw new SnapshotError("unknown bridge protocol");
  if (input["requestId"] !== expectedRequestId) {
    throw new SnapshotError("snapshot answers a different request (stale or replayed)");
  }
  const serverTime = num(input["serverTime"]);
  const gmtTime = num(input["gmtTime"]);
  if (serverTime === null || gmtTime === null) throw new SnapshotError("snapshot has no clock");
  const terminal = isObj(input["terminal"]) ? input["terminal"] : {};
  if (!isObj(input["account"])) throw new SnapshotError("snapshot has no account block");
  const errors = Array.isArray(input["errors"])
    ? (input["errors"] as unknown[]).filter(isObj).map((e) => ({
        section: text(e["section"]) ?? "unknown",
        code: num(e["code"]) ?? -1,
        message: text(e["message"]) ?? "",
      }))
    : [];
  return {
    protocol: BRIDGE_PROTOCOL,
    requestId: expectedRequestId,
    serverTime,
    gmtTime,
    terminal: {
      connected: terminal["connected"] === true,
      build: num(terminal["build"]),
      company: text(terminal["company"]),
    },
    account: input["account"],
    positions: section(input["positions"], "positions"),
    orders: section(input["orders"], "orders"),
    historyOrders: section(input["historyOrders"], "historyOrders"),
    deals: section(input["deals"], "deals"),
    errors,
  };
}

/** Server − UTC offset, rounded to the nearest quarter hour (real offsets are multiples). */
export function serverOffsetSec(s: Pick<BridgeSnapshot, "serverTime" | "gmtTime">): number {
  return Math.round((s.serverTime - s.gmtTime) / 900) * 900;
}

const iso = (ms: number): string => new Date(ms).toISOString().replace(".000Z", "Z");

function ticket(v: unknown): string | null | undefined {
  // undefined = refuse the row; null = "none".
  if (typeof v !== "string" || !/^\d{1,20}$/.test(v)) return undefined;
  return /^0+$/.test(v) ? null : v.replace(/^0+/, "");
}

function makeTime(offsetSec: number) {
  return {
    sec(v: unknown): string | null {
      const n = num(v);
      if (n === null || n === 0) return null;
      return iso((Math.trunc(n) - offsetSec) * 1000);
    },
    msc(v: unknown): string | null {
      const n = num(v);
      if (n === null || n === 0) return null;
      return new Date(Math.trunc(n) - offsetSec * 1000).toISOString();
    },
  };
}

const level = (v: unknown): number | null => {
  const n = num(v);
  return n === null || n === 0 ? null : n;
};
const int = (v: unknown): number | null => {
  const n = num(v);
  return n === null ? null : Math.trunc(n);
};
const enumName = (table: Record<number, string>, v: unknown): string | null => {
  const n = int(v);
  return n === null ? null : (table[n] ?? null);
};

function mapRow(
  r: Raw,
  spec: {
    tickets: string[];
    sec?: string[];
    msc?: string[];
    ints?: string[];
    nums?: string[];
    levels?: string[];
    texts?: string[];
    enums?: Array<[string, Record<number, string>]>;
  },
  time: ReturnType<typeof makeTime>,
): Raw | null {
  const out: Raw = {};
  for (const k of spec.tickets) {
    const t = ticket(r[k]);
    if (t === undefined) {
      if (k === spec.tickets[0]) return null;
      out[k] = null;
    } else out[k] = t;
  }
  if (out[spec.tickets[0] as string] === null) return null;
  for (const k of spec.sec ?? []) out[k] = time.sec(r[k]);
  for (const k of spec.msc ?? []) out[k] = time.msc(r[k]);
  for (const k of spec.ints ?? []) out[k] = int(r[k]);
  for (const k of spec.nums ?? []) out[k] = num(r[k]);
  for (const k of spec.levels ?? []) out[k] = level(r[k]);
  for (const k of spec.texts ?? []) out[k] = text(r[k]);
  for (const [k, table] of spec.enums ?? []) out[k] = enumName(table, r[k]);
  return out;
}

const POSITION = {
  tickets: ["ticket", "identifier"],
  sec: ["time", "timeUpdate"],
  msc: ["timeMsc", "timeUpdateMsc"],
  ints: ["magic", "reason"],
  nums: ["volume", "priceOpen", "priceCurrent", "swap", "profit"],
  levels: ["sl", "tp"],
  texts: ["symbol", "comment", "externalId"],
  enums: [["type", POSITION_TYPE]] as Array<[string, Record<number, string>]>,
};
const ORDER = {
  tickets: ["ticket", "positionId", "positionById"],
  sec: ["timeSetup", "timeDone", "timeExpiration"],
  msc: ["timeSetupMsc", "timeDoneMsc"],
  ints: ["magic", "reason", "typeTime", "typeFilling"],
  nums: ["volumeInitial", "volumeCurrent", "priceOpen", "priceCurrent"],
  levels: ["sl", "tp", "priceStoplimit"],
  texts: ["symbol", "comment", "externalId"],
  enums: [
    ["type", ORDER_TYPE],
    ["state", ORDER_STATE],
  ] as Array<[string, Record<number, string>]>,
};
const DEAL = {
  tickets: ["ticket", "order", "positionId"],
  sec: ["time"],
  msc: ["timeMsc"],
  ints: ["magic", "reason"],
  nums: ["volume", "price", "commission", "swap", "profit", "fee"],
  texts: ["symbol", "comment", "externalId"],
  enums: [
    ["type", DEAL_TYPE],
    ["entry", DEAL_ENTRY],
  ] as Array<[string, Record<number, string>]>,
};

const ACCOUNT_INTS = [
  "login",
  "tradeMode",
  "leverage",
  "limitOrders",
  "marginSoMode",
  "marginMode",
  "currencyDigits",
];
const ACCOUNT_BOOLS = ["tradeAllowed", "tradeExpert", "fifoClose"];
const ACCOUNT_NUMS = [
  "balance",
  "credit",
  "profit",
  "equity",
  "margin",
  "marginFree",
  "marginLevel",
  "marginSoCall",
  "marginSoSo",
  "marginInitial",
  "marginMaintenance",
  "assets",
  "liabilities",
  "commissionBlocked",
];
/** `name` (the account holder) is intentionally absent: not needed, so not collected. */
const ACCOUNT_TEXTS = ["server", "currency", "company"];

export interface IngestPayload {
  account: Raw;
  /** Present ONLY when the open-position read was complete (ingest prunes against it). */
  positions?: Raw[];
  orders: Raw[];
  deals: Raw[];
}

export interface MappedSnapshot {
  payload: IngestPayload;
  identity: { login: string | null; server: string | null; tradeAllowed: boolean | null };
  complete: { positions: boolean; orders: boolean; historyOrders: boolean; deals: boolean };
  /** Rows the bridge sent that could not be mapped (refused, not silently dropped). */
  refused: { positions: number; orders: number; deals: number };
  serverOffsetSec: number;
  notes: string[];
}

export function mapSnapshot(s: BridgeSnapshot): MappedSnapshot {
  const offset = serverOffsetSec(s);
  const time = makeTime(offset);
  const a = s.account;
  const account: Raw = { platform: "mt5" };
  for (const k of ACCOUNT_INTS) account[k] = int(a[k]);
  for (const k of ACCOUNT_BOOLS) account[k] = typeof a[k] === "boolean" ? a[k] : null;
  for (const k of ACCOUNT_NUMS) account[k] = num(a[k]);
  for (const k of ACCOUNT_TEXTS) account[k] = text(a[k]);
  if (account["login"] !== null) account["login"] = String(account["login"]);
  account["label"] = account["login"];
  account["observedAt"] = iso(s.gmtTime * 1000);

  const mapAll = (rows: Raw[], spec: Parameters<typeof mapRow>[1]) => {
    const mapped = rows.map((r) => mapRow(r, spec, time));
    return {
      rows: mapped.filter((r): r is Raw => r !== null),
      refused: mapped.filter((r) => r === null).length,
    };
  };
  const positions = mapAll(s.positions.rows, POSITION);
  const orders = mapAll([...s.orders.rows, ...s.historyOrders.rows], ORDER);
  const deals = mapAll(s.deals.rows, DEAL);

  const notes = [
    `Times converted from broker server time using offset ${offset}s measured at sync; records from across a DST change may be off by that change.`,
  ];
  if (!s.positions.complete) notes.push("Open positions were not read completely; not pruned.");
  if (!s.deals.complete || !s.historyOrders.complete) {
    notes.push("History was not read completely for the requested window; cursor not advanced.");
  }
  for (const e of s.errors) notes.push(`Terminal reported ${e.section} error ${e.code}.`);

  const payload: IngestPayload = { account, orders: orders.rows, deals: deals.rows };
  if (s.positions.complete) payload.positions = positions.rows;
  return {
    payload,
    identity: {
      login: (account["login"] as string | null) ?? null,
      server: (account["server"] as string | null) ?? null,
      tradeAllowed: (account["tradeAllowed"] as boolean | null) ?? null,
    },
    complete: {
      positions: s.positions.complete,
      orders: s.orders.complete,
      historyOrders: s.historyOrders.complete,
      deals: s.deals.complete,
    },
    refused: { positions: positions.refused, orders: orders.refused, deals: deals.refused },
    serverOffsetSec: offset,
    notes,
  };
}
