/**
 * The deployed behaviour of the `broker` function after the MetaApi removal (F-3).
 *
 * Runs supabase/functions/broker/index.ts itself, with the real Supabase client, a stand-in
 * for the project's REST/Auth endpoints and a stand-in for cTrader's socket. Every address the
 * function contacts is recorded, so "MetaTrader calls reach nobody" is observed rather than
 * inferred from the source. tests/security/no-metaapi.test.ts guards the source.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, mock, test } from "bun:test";
import { join } from "node:path";

const PROJECT = "http://broker-test.invalid";
const USER = "11111111-1111-4111-8111-111111111111";

type Row = Record<string, unknown>;
type Handler = (request: Request) => Promise<Response>;

let handler: Handler;
let contacted: string[] = [];
let writes: { method: string; table: string; query: string; body: unknown }[] = [];
let connection: Row | null = null;
let credentials: Row[] = [];
let env: Record<string, string> = {};

const reply = (body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    headers: { "content-type": "application/json", ...headers },
  });

const fakeFetch = async (input: string | URL | Request, init?: RequestInit) => {
  const request = new Request(input, init);
  const url = new URL(request.url);
  contacted.push(url.host);

  if (url.host === "openapi.ctrader.com") {
    return reply({ accessToken: "at-new", refreshToken: "rt-new", expiresIn: 3600 });
  }
  if (url.origin !== PROJECT) throw new Error(`unexpected address: ${url.host}`);
  if (url.pathname === "/auth/v1/user") {
    return request.headers.get("authorization") === "Bearer good"
      ? reply({ id: USER, aud: "authenticated" })
      : new Response("{}", { status: 401 });
  }

  const table = url.pathname.split("/").pop() ?? "";
  if (request.method === "GET") {
    if (table === "broker_connections") {
      const mine = url.searchParams.get("user_id") === `eq.${USER}`;
      return reply(connection && mine ? [connection] : []);
    }
    return reply(credentials);
  }
  if (request.method === "HEAD") return new Response(null, { headers: { "content-range": "*/1" } });

  const text = await request.text();
  writes.push({
    method: request.method,
    table,
    query: url.search,
    body: text ? (JSON.parse(text) as unknown) : null,
  });
  return reply(table === "broker_connections" ? { id: "c-1" } : []);
};

/** cTrader's JSON socket: the reply type is always the request type plus one. */
class FakeSocket {
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  onclose: (() => void) | null = null;
  #sentDeal = false;

  constructor(url: string) {
    contacted.push(new URL(url).host);
    queueMicrotask(() => this.onopen?.());
  }

  send(raw: string) {
    const { clientMsgId, payloadType } = JSON.parse(raw) as {
      clientMsgId: string;
      payloadType: number;
    };
    const payload = this.#payload(payloadType);
    queueMicrotask(() =>
      this.onmessage?.({
        data: JSON.stringify({ clientMsgId, payloadType: payloadType + 1, payload }),
      }),
    );
  }

  #payload(type: number): Row {
    if (type === 2149) {
      return {
        ctidTraderAccount: [
          { ctidTraderAccountId: 77, isLive: false, traderLogin: 5001, brokerTitleShort: "Demo" },
        ],
      };
    }
    if (type === 2121) return { trader: { balance: 100_000, moneyDigits: 2, depositAssetId: 1 } };
    if (type === 2112) return { asset: [{ assetId: 1, name: "USD" }] };
    if (type === 2116) return { symbol: [{ symbolId: 1, symbolName: "EURUSD", lotSize: 100 }] };
    if (type === 2133 && !this.#sentDeal) {
      this.#sentDeal = true;
      return {
        deal: [
          {
            dealId: 9,
            positionId: 8,
            symbolId: 1,
            tradeSide: "SELL",
            executionPrice: 1.2,
            executionTimestamp: 1_790_000_000_000,
            commission: -100,
            moneyDigits: 2,
            closePositionDetail: { entryPrice: 1.1, grossProfit: 1000, swap: 0, closedVolume: 100 },
          },
        ],
      };
    }
    return {};
  }

  close() {}
}

const real = {
  fetch: globalThis.fetch,
  socket: globalThis.WebSocket,
  deno: (globalThis as { Deno?: unknown }).Deno,
};

beforeAll(async () => {
  const supabaseJs = await import("@supabase/supabase-js");
  mock.module("npm:@supabase/supabase-js@2.112.3", () => supabaseJs);
  Object.assign(globalThis, {
    fetch: fakeFetch,
    WebSocket: FakeSocket,
    Deno: {
      env: { get: (name: string) => env[name] },
      serve: (fn: Handler) => {
        handler = fn;
      },
    },
  });
  // By path, so the test type-check does not pull in Deno code; check:edge covers that file.
  await import(join(import.meta.dir, "../../../supabase/functions/broker/index.ts"));
});

afterAll(() => {
  Object.assign(globalThis, { fetch: real.fetch, WebSocket: real.socket, Deno: real.deno });
});

beforeEach(() => {
  contacted = [];
  writes = [];
  connection = null;
  credentials = [];
  env = {
    SUPABASE_URL: PROJECT,
    SUPABASE_SERVICE_ROLE_KEY: "service",
    CTRADER_CLIENT_ID: "client",
    CTRADER_CLIENT_SECRET: "secret",
    // Set on purpose: a leftover token must not reopen anything.
    METAAPI_TOKEN: "leftover",
  };
});

const call = (body: Row, token = "good") =>
  handler(
    new Request("http://function.invalid/broker", {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
      body: JSON.stringify(body),
    }),
  );

const outside = () => contacted.filter((host) => host !== new URL(PROJECT).host);
const row = (platform: string): Row => ({
  id: "c-1",
  user_id: USER,
  platform,
  external_account_id: "77",
  is_live: false,
  last_synced_at: new Date().toISOString(),
});

describe("MetaTrader is closed, even with a leftover METAAPI_TOKEN", () => {
  test("providers reports MetaTrader as unavailable and cTrader as available", async () => {
    expect(await (await call({ action: "providers" })).json()).toEqual({
      mt: false,
      ctrader: true,
    });
  });

  test("connect-mt answers 410, contacts nobody, stores nothing and does not echo the password", async () => {
    const response = await call({
      action: "connect-mt",
      platform: "mt4",
      login: "123",
      password: "p4ss-investor",
      server: "Broker-Live",
    });
    expect(response.status).toBe(410);
    const text = await response.text();
    expect(text).toContain("CSV");
    expect(text).not.toContain("p4ss-investor");
    expect(outside()).toEqual([]);
    expect(writes).toEqual([]);
  });

  for (const platform of ["mt4", "mt5"]) {
    test(`syncing an old ${platform} row answers 410 and leaves the row alone`, async () => {
      connection = row(platform);
      const response = await call({ action: "sync", connectionId: "c-1" });
      expect(response.status).toBe(410);
      expect(outside()).toEqual([]);
      expect(writes).toEqual([]);
    });
  }

  test("an old MetaTrader row can still be disconnected, without a third-party call", async () => {
    connection = row("mt5");
    const response = await call({ action: "disconnect", connectionId: "c-1" });
    expect(await response.json()).toEqual({ ok: true, warning: null });
    expect(writes.map((w) => `${w.method} ${w.table}${w.query}`)).toEqual([
      "DELETE broker_connections?id=eq.c-1",
    ]);
    expect(outside()).toEqual([]);
  });
});

describe("cTrader is unchanged", () => {
  test("the sign-in address asks for view-only access", async () => {
    const { url } = (await (
      await call({ action: "ctrader-url", redirectUri: "https://app.invalid/cb" })
    ).json()) as { url: string };
    expect(new URL(url).host).toBe("id.ctrader.com");
    expect(new URL(url).searchParams.get("scope")).toBe("accounts");
  });

  test("connecting stores one connection and its tokens", async () => {
    const response = await call({
      action: "connect-ctrader",
      code: "code",
      redirectUri: "https://app.invalid/cb",
    });
    expect(await response.json()).toEqual({ connectionIds: ["c-1"], synced: false });
    expect(outside()).toEqual(["openapi.ctrader.com", "demo.ctraderapi.com:5036"]);
    expect(writes.map((w) => w.table)).toEqual(["broker_connections", "broker_credentials"]);
    expect(writes[0]?.body).toMatchObject({ platform: "ctrader", account_login: "5001" });
    expect(writes[1]?.body).toMatchObject({ secret: { accessToken: "at-new" } });
  });

  test("syncing pulls a closed trade and marks the connection connected", async () => {
    connection = row("ctrader");
    credentials = [
      {
        secret: { accessToken: "at", refreshToken: "rt" },
        expires_at: new Date(Date.now() + 3_600_000).toISOString(),
      },
    ];
    const response = await call({ action: "sync", connectionId: "c-1" });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ pulled: 1, total: 1, pending: false });
    expect(outside()).toEqual(["demo.ctraderapi.com:5036"]);
    expect(writes.map((w) => w.table)).toEqual([
      "broker_connections",
      "broker_trades",
      "broker_connections",
    ]);
    expect(writes[1]?.body).toMatchObject([
      { symbol: "EURUSD", direction: "long", volume: 1, profit: 10, commission: -1, net_pnl: 9 },
    ]);
    expect(writes[2]?.body).toMatchObject({ status: "connected", currency: "USD", balance: 1000 });
  });

  test("disconnecting deletes the row and contacts nobody", async () => {
    connection = row("ctrader");
    expect((await call({ action: "disconnect", connectionId: "c-1" })).status).toBe(200);
    expect(writes.map((w) => w.method)).toEqual(["DELETE"]);
    expect(outside()).toEqual([]);
  });
});

test("a caller who is not signed in is refused before anything else", async () => {
  const response = await call({ action: "connect-mt" }, "bad");
  expect(response.status).toBe(401);
  expect(writes).toEqual([]);
});
