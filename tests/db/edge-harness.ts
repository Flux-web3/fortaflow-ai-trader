/**
 * The real `connector` and `integrations` functions over HTTP, with a proxy between them and
 * everything they call (the local Supabase API, and a stub in place of the exchange).
 *
 * The proxy is what makes "in flight" exact instead of likely: `hold` parks the next request
 * that matches, tells the test it has arrived, and forwards it when the test says so.
 */
import { join } from "node:path";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";

export const URL_ = process.env["LOCAL_SUPABASE_URL"] ?? "";
export const ANON = process.env["LOCAL_SUPABASE_ANON_KEY"] ?? "";
export const SERVICE = process.env["LOCAL_SUPABASE_SERVICE_ROLE_KEY"] ?? "";
export const configured = Boolean(URL_ && ANON && SERVICE);
if (configured && !["127.0.0.1", "localhost"].includes(new URL(URL_).hostname))
  throw new Error("edge-harness.ts refuses a non-loopback Supabase URL");

type Match = (method: string, path: string) => boolean;
type Rule = (forward: () => Promise<Response>) => Promise<Response>;

export interface Held {
  /** Resolves when the matching request has arrived and is parked. */
  arrived: Promise<void>;
  release: () => void;
}
export interface Reply {
  status: number;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  body: any;
}
export interface TestUser {
  id: string;
  jwt: string;
  client: SupabaseClient;
}

const anonymous = { auth: { persistSession: false, autoRefreshToken: false } };

export async function startEdge() {
  const service = createClient(URL_, SERVICE, anonymous);
  const rules: { match: Match; rule: Rule }[] = [];
  const seen: string[] = [];
  let exchangeUp = true;

  const proxy = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 60,
    async fetch(request) {
      const { pathname, search } = new URL(request.url);
      seen.push(`${request.method} ${pathname}${search}`);
      const body =
        request.method === "GET" || request.method === "HEAD" ? null : await request.arrayBuffer();
      const forward = (): Promise<Response> | Response => {
        if (pathname.startsWith("/api.bybit.com/")) return bybit(pathname, exchangeUp);
        const headers = new Headers(request.headers);
        headers.delete("host");
        headers.delete("accept-encoding");
        return fetch(`${URL_}${pathname}${search}`, { method: request.method, headers, body });
      };
      const index = rules.findIndex(({ match }) => match(request.method, pathname + search));
      if (index === -1) return forward();
      const [found] = rules.splice(index, 1);
      return found!.rule(async () => forward());
    },
  });
  const upstream = `http://127.0.0.1:${proxy.port}`;

  const processes: ReturnType<typeof Bun.spawn>[] = [];
  const start = async (name: string, more: Record<string, string> = {}): Promise<string> => {
    const free = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
    const port = free.port;
    await free.stop(true);
    const child = Bun.spawn(
      [
        "bun",
        join(import.meta.dir, "../../scripts/e2e/serve-edge-function.ts"),
        name,
        String(port),
      ],
      {
        env: {
          PATH: process.env["PATH"] ?? "",
          HOME: process.env["HOME"] ?? "",
          SUPABASE_URL: upstream,
          SUPABASE_ANON_KEY: ANON,
          SUPABASE_SERVICE_ROLE_KEY: SERVICE,
          EXTERNAL_STUB_URL: upstream,
          INTEGRATIONS_ENCRYPTION_KEY: btoa("local-test-key-32-bytes-long-..."),
          // One attempt per exchange call: the job-level retry is what these tests look at.
          INTEGRATIONS_MAX_ATTEMPTS: "1",
          ...more,
        },
        stdout: "pipe",
        stderr: "ignore",
      },
    );
    processes.push(child);
    const reader = child.stdout.getReader();
    for (let text = ""; !text.includes("ready");) {
      const { done, value } = await reader.read();
      if (done) throw new Error(`${name} did not start: ${text}`);
      text += new TextDecoder().decode(value);
    }
    void (async () => {
      while (!(await reader.read()).done);
    })().catch(() => undefined);
    return `http://127.0.0.1:${port}`;
  };
  const [connectorUrl, integrationsUrl] = await Promise.all([
    start("connector"),
    start("integrations"),
  ]);

  const post = async (url: string, token: string | null, body: unknown): Promise<Reply> => {
    const response = await fetch(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(token === null ? {} : { authorization: `Bearer ${token}` }),
      },
      body: JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() };
  };

  return {
    service,
    /** One more function on the same proxy; its address. */
    start,
    integrationsUrl,
    /** Everything the functions asked for since the last call. */
    requests: () => seen.splice(0),
    exchange: (up: boolean) => {
      exchangeUp = up;
    },
    connector: (token: string | null, body: unknown) => post(connectorUrl, token, body),
    api: (user: TestUser, body: unknown) => post(integrationsUrl, user.jwt, body),

    hold(match: Match): Held {
      const arrived = Promise.withResolvers<void>();
      const released = Promise.withResolvers<void>();
      rules.push({
        match,
        rule: async (forward) => {
          arrived.resolve();
          await released.promise;
          return forward();
        },
      });
      return { arrived: arrived.promise, release: released.resolve };
    },
    /** Answer the next match without the database seeing it. */
    refuse(match: Match, status: number, body: unknown = { message: "unavailable" }) {
      rules.push({ match, rule: async () => Response.json(body, { status }) });
    },
    /** Let the next match take effect, then lose its answer. */
    loseReply(match: Match) {
      rules.push({
        match,
        rule: async (forward) => {
          await (await forward()).arrayBuffer();
          return Response.json({ message: "bad gateway" }, { status: 502 });
        },
      });
    },
    pendingRules: () => rules.length,

    async user(): Promise<TestUser> {
      const email = `disc-${crypto.randomUUID()}@fortaflow.example.test`;
      const password = `local-only-${crypto.randomUUID()}`;
      const made = await service.auth.admin.createUser({ email, password, email_confirm: true });
      if (made.error) throw made.error;
      const client = createClient(URL_, ANON, anonymous);
      const signed = await client.auth.signInWithPassword({ email, password });
      if (signed.error) throw signed.error;
      return { id: made.data.user.id, jwt: signed.data.session.access_token, client };
    },
    stop() {
      for (const child of processes) child.kill();
      void proxy.stop(true);
    },
  };
}

/** Enough of Bybit for a connection to verify and a sync to have something to store. */
function bybit(path: string, up: boolean): Response {
  if (!up) return new Response("unavailable", { status: 503 });
  const now = Date.now();
  const result: Record<string, unknown> = {
    "/v5/market/time": { timeSecond: String(Math.floor(now / 1000)), timeNano: `${now}000000` },
    "/v5/user/query-api": { note: "test", readOnly: 1, uta: 1, permissions: {} },
    "/v5/account/wallet-balance": {
      list: [
        {
          accountType: "UNIFIED",
          totalEquity: "100",
          coin: [
            { coin: "USDT", equity: "100", walletBalance: "100", locked: "0", usdValue: "100" },
          ],
        },
      ],
    },
  };
  return Response.json({
    retCode: 0,
    retMsg: "OK",
    result: result[path.slice(path.indexOf("/v5"))] ?? { list: [], nextPageCursor: "" },
    time: now,
  });
}
