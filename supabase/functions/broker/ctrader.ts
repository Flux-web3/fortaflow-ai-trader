/**
 * cTrader, via the official cTrader Open API.
 *
 * Unlike MetaTrader this needs no paid bridge — Spotware publish the API and it is
 * free. What it is not, though, is REST. Exactly one HTTP endpoint exists
 * (`/apps/token`, for the OAuth exchange); everything else is a message-passing
 * protocol over a persistent connection to a cTrader proxy. The transport is
 * WebSocket or raw TCP, and the payload encoding decides the port: Protobuf on
 * 5035, JSON on 5036. This file uses JSON over WebSocket on 5036, which is the
 * only combination reachable without shipping a Protobuf runtime into an Edge
 * Function.
 *
 * A consequence worth knowing before moving this code: port 5036 is not 443. A
 * runtime that only allows outbound HTTPS — Cloudflare Workers' fetch, for
 * instance — cannot make this connection at all. Supabase Edge Functions run on
 * Deno with unrestricted outbound sockets, which is the main reason the broker
 * integration lives here rather than in a TanStack Start server function.
 *
 * Scope requested is `accounts`, which the docs define as view-only: trading
 * operations are refused by the API itself, not merely avoided by this code.
 *
 * Endpoints, payload type numbers and message fields verified against
 * help.ctrader.com/open-api on 2026-08-21.
 */

import {
  type AccountSnapshot,
  BrokerError,
  type NormalisedTrade,
  requireEnv,
  toNumber,
} from "./shared.ts";

const TOKEN_ENDPOINT = "https://openapi.ctrader.com/apps/token";
const AUTHORIZE_ENDPOINT = "https://id.ctrader.com/my/settings/openapi/grantingaccess/";

const host = (isLive: boolean) => `wss://${isLive ? "live" : "demo"}.ctraderapi.com:5036`;

const APP_AUTH_REQ = 2100;
const APP_AUTH_RES = 2101;
const ACCOUNT_AUTH_REQ = 2102;
const ACCOUNT_AUTH_RES = 2103;
const ASSET_LIST_REQ = 2112;
const ASSET_LIST_RES = 2113;
const SYMBOL_BY_ID_REQ = 2116;
const SYMBOL_BY_ID_RES = 2117;
const TRADER_REQ = 2121;
const TRADER_RES = 2122;
const DEAL_LIST_REQ = 2133;
const DEAL_LIST_RES = 2134;
const OA_ERROR_RES = 2142;
const ACCOUNT_LIST_REQ = 2149;
const ACCOUNT_LIST_RES = 2150;
/** Common-layer messages, outside the ProtoOA range. */
const PROTO_ERROR_RES = 50;
const HEARTBEAT_EVENT = 51;

const app = () => ({
  clientId: requireEnv("CTRADER_CLIENT_ID"),
  clientSecret: requireEnv("CTRADER_CLIENT_SECRET"),
});

/* ------------------------------------------------------------------ */
/* OAuth — the one part that is ordinary HTTP                          */
/* ------------------------------------------------------------------ */

export interface CTraderTokens {
  accessToken: string;
  refreshToken: string;
  /** ISO timestamp, or null when the response did not say. */
  expiresAt: string | null;
}

/**
 * The consent screen to send the trader to.
 *
 * A grant covers the accounts that exist when it is given, and only those. Any
 * account the trader opens afterwards is invisible to an existing token, however
 * long it stays valid — the docs are explicit that they have to come back through
 * this same URI for the new one to be included. So "Connect cTrader" stays
 * available on /accounts after the first connection rather than disappearing once
 * one account is linked: running it again is the documented fix, and the upsert on
 * the other side makes a repeat grant harmless.
 */
export function authorizeUrl(redirectUri: string): string {
  const params = new URLSearchParams({
    client_id: app().clientId,
    redirect_uri: redirectUri,
    // View-only, and enforced by Spotware rather than by us: with this scope the
    // docs say an app "will be able to access account information and statistics"
    // but "performing trading operations will be impossible". `trading` is the
    // alternative and grants order placement, which nothing here wants.
    scope: "accounts",
    // Drops the header and footer from the consent screen, which matters on a phone.
    product: "web",
  });
  return `${AUTHORIZE_ENDPOINT}?${params.toString()}`;
}

async function token(params: Record<string, string>): Promise<CTraderTokens> {
  const { clientId, clientSecret } = app();
  const query = new URLSearchParams({
    ...params,
    client_id: clientId,
    client_secret: clientSecret,
  });

  const response = await fetch(`${TOKEN_ENDPOINT}?${query.toString()}`, { method: "POST" });
  const body = (await response.json().catch(() => null)) as {
    accessToken?: string;
    refreshToken?: string;
    expiresIn?: number;
    errorCode?: string;
    description?: string;
  } | null;

  if (!body?.accessToken || !body.refreshToken) {
    throw new BrokerError(
      body?.description ??
        body?.errorCode ??
        "cTrader would not issue an access token. The authorisation code expires after one minute — start the connection again.",
    );
  }

  return {
    accessToken: body.accessToken,
    refreshToken: body.refreshToken,
    expiresAt: body.expiresIn ? new Date(Date.now() + body.expiresIn * 1000).toISOString() : null,
  };
}

export const exchangeCode = (code: string, redirectUri: string) =>
  token({ grant_type: "authorization_code", code, redirect_uri: redirectUri });

export const refreshTokens = (refreshToken: string) =>
  token({ grant_type: "refresh_token", refresh_token: refreshToken });

/* ------------------------------------------------------------------ */
/* The message session                                                 */
/* ------------------------------------------------------------------ */

interface Envelope {
  clientMsgId?: string;
  payloadType: number;
  payload?: Record<string, unknown>;
}

const REQUEST_TIMEOUT_MS = 25_000;

/**
 * One authenticated connection to a cTrader proxy.
 *
 * Live and demo are described by Spotware as fully separated — a live connection
 * cannot service a demo account — so a trader with both needs two of these. That
 * is why `open` takes isLive rather than the session working it out.
 *
 * Requests are correlated by clientMsgId because the connection is a stream, not
 * a request/response channel: unsolicited events (spot prices, execution events,
 * heartbeats) arrive between replies, and matching on payloadType alone would
 * hand one request another's answer.
 */
interface Pending {
  expected: number;
  resolve: (payload: Record<string, unknown>) => void;
  reject: (error: Error) => void;
}

class Session {
  #socket: WebSocket;
  #pending = new Map<string, Pending>();
  #counter = 0;
  #closed: Error | null = null;

  private constructor(socket: WebSocket) {
    this.#socket = socket;

    socket.onmessage = (event) => {
      let message: Envelope;
      try {
        message = JSON.parse(String(event.data)) as Envelope;
      } catch {
        return;
      }
      if (message.payloadType === HEARTBEAT_EVENT) return;

      const id = message.clientMsgId;
      const waiting = id ? this.#pending.get(id) : undefined;
      // Unsolicited events — execution, spot, account-changed — carry no
      // clientMsgId and are simply not what this session asked for.
      if (!id || !waiting) return;
      this.#pending.delete(id);

      if (message.payloadType === OA_ERROR_RES || message.payloadType === PROTO_ERROR_RES) {
        const payload = message.payload ?? {};
        const description = payload["description"] ?? payload["errorCode"];
        waiting.reject(
          new BrokerError(
            typeof description === "string" && description
              ? description
              : "cTrader refused the request without saying why.",
          ),
        );
        return;
      }

      // Checked on the envelope, which is the only place the type appears — the
      // payload itself does not repeat it. A reply of the wrong type means the
      // protocol moved under us, and reading fields off it would invent data.
      if (message.payloadType !== waiting.expected) {
        waiting.reject(
          new BrokerError(
            `cTrader answered with message type ${message.payloadType} where ${waiting.expected} was expected.`,
          ),
        );
        return;
      }
      waiting.resolve(message.payload ?? {});
    };

    const fail = (reason: string) => {
      this.#closed = new BrokerError(reason);
      for (const waiting of this.#pending.values()) waiting.reject(this.#closed);
      this.#pending.clear();
    };
    socket.onerror = () => fail("The connection to cTrader failed.");
    socket.onclose = () => fail("cTrader closed the connection before answering.");
  }

  static async open(isLive: boolean): Promise<Session> {
    const socket = new WebSocket(host(isLive));
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new BrokerError("cTrader did not accept the connection in time.")),
        REQUEST_TIMEOUT_MS,
      );
      socket.onopen = () => {
        clearTimeout(timer);
        resolve();
      };
      socket.onerror = () => {
        clearTimeout(timer);
        reject(
          new BrokerError(
            `Could not reach ${host(isLive)}. cTrader's JSON endpoint is on port 5036, which some networks and serverless runtimes block.`,
          ),
        );
      };
    });

    const session = new Session(socket);
    const { clientId, clientSecret } = app();
    await session.request(APP_AUTH_REQ, { clientId, clientSecret }, APP_AUTH_RES);
    return session;
  }

  async request(
    payloadType: number,
    payload: Record<string, unknown>,
    expected: number,
  ): Promise<Record<string, unknown>> {
    if (this.#closed) throw this.#closed;

    this.#counter += 1;
    const clientMsgId = `f${this.#counter}`;

    const answer = new Promise<Record<string, unknown>>((resolve, reject) => {
      this.#pending.set(clientMsgId, { expected, resolve, reject });
      setTimeout(() => {
        if (!this.#pending.delete(clientMsgId)) return;
        reject(new BrokerError("cTrader did not answer in time. Try syncing again."));
      }, REQUEST_TIMEOUT_MS);
    });

    this.#socket.send(JSON.stringify({ clientMsgId, payloadType, payload }));
    return await answer;
  }

  close(): void {
    try {
      this.#socket.close();
    } catch {
      // Already gone; nothing to do.
    }
  }
}

const list = (value: unknown): Record<string, unknown>[] =>
  Array.isArray(value) ? (value as Record<string, unknown>[]) : [];

/* ------------------------------------------------------------------ */
/* Reading accounts                                                    */
/* ------------------------------------------------------------------ */

export interface CTraderAccount {
  ctidTraderAccountId: string;
  isLive: boolean;
  login: string;
  brokerTitle: string;
}

/**
 * Every account the granted token covers, live and demo together.
 *
 * The account list is the one call that answers for both environments from a
 * single connection, so it is made against demo — an arbitrary but deliberate
 * choice, since a trader with only demo accounts has no live proxy to ask.
 */
export async function listAccounts(accessToken: string): Promise<CTraderAccount[]> {
  const session = await Session.open(false);
  try {
    const result = await session.request(ACCOUNT_LIST_REQ, { accessToken }, ACCOUNT_LIST_RES);
    return list(result["ctidTraderAccount"]).map((account) => ({
      ctidTraderAccountId: String(account["ctidTraderAccountId"] ?? ""),
      isLive: account["isLive"] === true,
      login: String(account["traderLogin"] ?? ""),
      brokerTitle: String(account["brokerTitleShort"] ?? ""),
    }));
  } finally {
    session.close();
  }
}

/** 10^-moneyDigits, defaulting to the two decimal places cTrader uses when silent. */
const scaleOf = (source: Record<string, unknown>): number => {
  const digits = toNumber(source["moneyDigits"]);
  return 1 / 10 ** (digits === null ? 2 : digits);
};

const asSide = (value: unknown): "BUY" | "SELL" | null => {
  // JSON encoding sends enums as either the name or the ordinal, depending on the
  // proxy's serialiser, so both are accepted rather than assumed.
  if (value === "BUY" || value === 1) return "BUY";
  if (value === "SELL" || value === 2) return "SELL";
  return null;
};

const isoFrom = (value: unknown): string | null => {
  const ms = toNumber(value);
  return ms === null || ms <= 0 ? null : new Date(ms).toISOString();
};

interface SymbolInfo {
  name: string;
  /** In the same 0.01-unit scale as deal volumes, so lots = volume / lotSize. */
  lotSize: number | null;
}

/**
 * Names and lot sizes for the symbols that actually appear in the history.
 *
 * Both come from the full symbol entity rather than the light list, because the
 * light list has no lotSize and volume without it is meaningless: cTrader reports
 * volume in hundredths of a base unit, and one lot is a different number of units
 * for EURUSD than for XAUUSD. Dividing by lotSize — which is in the same
 * hundredths — cancels the scale and yields lots, matching what MetaTrader
 * reports, so the same column means the same thing on both platforms.
 *
 * Best-effort: if the lookup fails the trades are still recorded, with volume in
 * raw units and the full payload in `raw` to correct from later.
 */
async function symbolInfo(
  session: Session,
  ctidTraderAccountId: string,
  symbolIds: string[],
): Promise<Map<string, SymbolInfo>> {
  const info = new Map<string, SymbolInfo>();
  if (!symbolIds.length) return info;

  try {
    const result = await session.request(
      SYMBOL_BY_ID_REQ,
      { ctidTraderAccountId, symbolId: symbolIds.map((id) => Number(id)) },
      SYMBOL_BY_ID_RES,
    );
    for (const symbol of list(result["symbol"])) {
      info.set(String(symbol["symbolId"] ?? ""), {
        name: String(symbol["symbolName"] ?? ""),
        lotSize: toNumber(symbol["lotSize"]),
      });
    }
  } catch {
    return info;
  }
  return info;
}

/** The deposit currency's code, or "" if the asset list is unavailable. */
async function depositCurrency(
  session: Session,
  ctidTraderAccountId: string,
  depositAssetId: string,
): Promise<string> {
  if (!depositAssetId) return "";
  try {
    const result = await session.request(ASSET_LIST_REQ, { ctidTraderAccountId }, ASSET_LIST_RES);
    const asset = list(result["asset"]).find(
      (candidate) => String(candidate["assetId"] ?? "") === depositAssetId,
    );
    return String(asset?.["name"] ?? asset?.["displayName"] ?? "");
  } catch {
    return "";
  }
}

const MAX_SPLIT_DEPTH = 5;
const WEEK_MS = 7 * 24 * 60 * 60 * 1000;
/**
 * Two years of weekly windows. A ceiling is needed because an Edge Function has a
 * wall-clock limit: stopping at a known point beats a timeout that leaves the
 * connection stuck in 'syncing' with nothing written.
 */
const MAX_WINDOWS = 110;

/**
 * Deals in a range, one week at a time.
 *
 * Weekly rather than one big request for two reasons: the proxy truncates long
 * ranges and only says `hasMore` without a cursor, and a first sync reaching back
 * two years is a lot to ask of a single reply. Windowing makes the truncation rare
 * and the split below the exception rather than the rule.
 */
async function dealsBetween(
  session: Session,
  ctidTraderAccountId: string,
  from: number,
  to: number,
): Promise<Record<string, unknown>[]> {
  const deals: Record<string, unknown>[] = [];
  let cursor = from;

  for (let window = 0; window < MAX_WINDOWS && cursor < to; window += 1) {
    const end = Math.min(cursor + WEEK_MS, to);
    deals.push(...(await dealsInRange(session, ctidTraderAccountId, cursor, end)));
    cursor = end;
  }

  return deals;
}

/**
 * Deals in a range, splitting the window whenever the proxy says it truncated.
 *
 * `hasMore` means "there were more matching records than one chunk holds" and
 * comes with no cursor, so the only way to see the rest is to ask for a shorter
 * period. Halving is bounded so a pathological account cannot recurse forever;
 * the trades already collected are kept either way.
 */
async function dealsInRange(
  session: Session,
  ctidTraderAccountId: string,
  from: number,
  to: number,
  depth = 0,
): Promise<Record<string, unknown>[]> {
  const result = await session.request(
    DEAL_LIST_REQ,
    { ctidTraderAccountId, fromTimestamp: from, toTimestamp: to, maxRows: 1000 },
    DEAL_LIST_RES,
  );
  const deals = list(result["deal"]);

  if (result["hasMore"] !== true || depth >= MAX_SPLIT_DEPTH || to - from < 60_000) return deals;

  const middle = from + Math.floor((to - from) / 2);
  return [
    ...(await dealsInRange(session, ctidTraderAccountId, from, middle, depth + 1)),
    ...(await dealsInRange(session, ctidTraderAccountId, middle, to, depth + 1)),
  ];
}

/**
 * The account snapshot and its closed trades.
 *
 * Only deals carrying closePositionDetail become trades. A cTrader deal is a fill,
 * so a position that was scaled into and out of produces several; the closing ones
 * are the only ones with a realised result attached, and treating every fill as a
 * trade would multiply the trade count and halve the average size.
 */
export async function syncAccount(input: {
  accessToken: string;
  ctidTraderAccountId: string;
  isLive: boolean;
  from: Date;
  to: Date;
}): Promise<{ snapshot: AccountSnapshot; trades: NormalisedTrade[]; login: string }> {
  const session = await Session.open(input.isLive);
  const id = input.ctidTraderAccountId;

  try {
    await session.request(
      ACCOUNT_AUTH_REQ,
      { ctidTraderAccountId: id, accessToken: input.accessToken },
      ACCOUNT_AUTH_RES,
    );

    const traderResult = await session.request(TRADER_REQ, { ctidTraderAccountId: id }, TRADER_RES);
    const trader = (traderResult["trader"] ?? {}) as Record<string, unknown>;
    const traderScale = scaleOf(trader);
    const balance = toNumber(trader["balance"]);
    const leverage = toNumber(trader["leverageInCents"]);

    const snapshot: AccountSnapshot = {
      brokerName: String(trader["brokerName"] ?? ""),
      currency: await depositCurrency(session, id, String(trader["depositAssetId"] ?? "")),
      balance: balance === null ? null : Math.round(balance * traderScale * 100) / 100,
      // Equity needs live margin, which arrives as a stream of spot events rather
      // than as a field. Balance is the honest answer to a one-shot pull, and the
      // UI shows equity as unavailable rather than repeating the balance under a
      // second label.
      equity: null,
      leverage: leverage === null ? null : Math.round(leverage / 100),
    };

    const raw = await dealsBetween(session, id, input.from.getTime(), input.to.getTime());
    const closing = raw.filter((deal) => deal["closePositionDetail"]);

    const symbolIds = [...new Set(closing.map((deal) => String(deal["symbolId"] ?? "")))].filter(
      Boolean,
    );
    const symbols = await symbolInfo(session, id, symbolIds);

    const trades: NormalisedTrade[] = closing.map((deal) => {
      const detail = deal["closePositionDetail"] as Record<string, unknown>;
      const detailScale = scaleOf(detail);
      const dealScale = scaleOf(deal);
      const symbol = symbols.get(String(deal["symbolId"] ?? ""));

      const closedVolume = toNumber(detail["closedVolume"]) ?? toNumber(deal["filledVolume"]) ?? 0;
      const lotSize = symbol?.lotSize ?? null;

      // The closing deal's side is the opposite of the position's — a long is
      // closed by a sell — so it is inverted here, exactly as on MetaTrader.
      const closingSide = asSide(deal["tradeSide"]);

      const money = (value: unknown, scale: number) => {
        const number = toNumber(value);
        return number === null ? 0 : Math.round(number * scale * 100) / 100;
      };

      return {
        externalId: String(deal["dealId"] ?? ""),
        positionId: String(deal["positionId"] ?? ""),
        symbol: symbol?.name ?? "",
        direction: closingSide === null ? null : closingSide === "SELL" ? "long" : "short",
        volume: lotSize && lotSize > 0 ? closedVolume / lotSize : closedVolume / 100,
        entryPrice: toNumber(detail["entryPrice"]),
        exitPrice: toNumber(deal["executionPrice"]),
        openedAt: null,
        closedAt:
          isoFrom(deal["executionTimestamp"]) ??
          isoFrom(deal["createTimestamp"]) ??
          new Date().toISOString(),
        profit: money(detail["grossProfit"], detailScale),
        commission: money(deal["commission"], dealScale),
        swap: money(detail["swap"], detailScale),
        comment: String(deal["comment"] ?? deal["label"] ?? ""),
        raw: deal,
      };
    });

    return {
      snapshot,
      trades: trades.filter((trade) => trade.externalId),
      login: String(trader["traderLogin"] ?? ""),
    };
  } finally {
    session.close();
  }
}
