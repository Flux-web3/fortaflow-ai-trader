/**
 * FFB-023 end to end through the REAL local Auth, PostgREST and Postgres: backtestService.run
 * with its attempt record on. Only the price provider is replaced, with synthetic bars, and
 * where a test says so one HTTP answer is lost on the way back.
 *
 * Skipped visibly without LOCAL_SUPABASE_*; a failure when REQUIRE_LOCAL_SUPABASE=1 (CI).
 */
import { afterAll, beforeAll, beforeEach, describe, expect, mock, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";

const URL_ = process.env["LOCAL_SUPABASE_URL"] ?? "";
const ANON = process.env["LOCAL_SUPABASE_ANON_KEY"] ?? "";
const configured = Boolean(URL_ && ANON);
const required = process.env["REQUIRE_LOCAL_SUPABASE"] === "1";
if (configured && !["127.0.0.1", "localhost", "::1", "[::1]"].includes(new URL(URL_).hostname))
  throw new Error("backtest-run.local.test.ts refuses a non-loopback Supabase URL");

test("local Supabase is configured when required", () => {
  if (required) expect(configured).toBe(true);
});

const USER = "aaaaaaaa-0000-4000-8000-00000000000a";
const STRATEGY = "aaaaaaaa-5555-4000-8000-00000000000a";
const VERSION = "aaaaaaaa-6666-4000-8000-00000000000a";
const FLAGS = join(import.meta.dir, "../../src/lib/operations/flags.ts");
const HOUR = 3_600_000;
const START = Date.UTC(2025, 2, 3);

interface Options {
  runId: string;
  signal?: AbortSignal;
  onStage?: (stage: string) => void;
}
type Run = (config: object, options: Options) => Promise<{ id: string; trades: unknown[] }>;

/** Weekday EUR/USD hourly bars from a fixed seed. */
function bars(): number[][] {
  const out: number[][] = [];
  let price = 1.124; // the seeded rule enters above 1.125
  let s = 11;
  const rand = () => (s = (s * 16807) % 2147483647) / 2147483647;
  for (let t = START; t < START + 60 * 24 * HOUR; t += HOUR) {
    const day = new Date(t).getUTCDay();
    if (day === 0 || day === 6) continue;
    const open = price;
    price *= 1 + (rand() - 0.5) * 0.003 + 0.00004 * Math.sin(t / (HOUR * 30));
    out.push([t, open, Math.max(open, price) * 1.0006, Math.min(open, price) * 0.9994, price, 0]);
  }
  return out;
}

(configured ? describe : describe.skip)("backtestService.run against the real API", () => {
  let db: SupabaseClient;
  let run: Run;
  let flags: object = {};
  let prices: () => Promise<{ data: unknown; error: unknown }>;
  /** Return true to deliver the request but lose its answer. */
  let loseAnswer: (method: string, path: string) => boolean = () => false;
  let day = 0;

  beforeAll(async () => {
    flags = { ...((await import(FLAGS)) as object) };
    mock.module("@/lib/operations/flags", () => ({ ...flags, BACKTEST_ATTEMPTS_ENABLED: true }));
    db = createClient(URL_, ANON, {
      auth: { persistSession: false, autoRefreshToken: false },
      global: {
        fetch: (async (input: string | URL | Request, init?: RequestInit) => {
          const answer = await fetch(input, init);
          if (loseAnswer(init?.method ?? "GET", new URL(String(input)).pathname)) {
            throw new TypeError("Failed to fetch");
          }
          return answer;
        }) as typeof fetch,
      },
    });
    const signIn = await db.auth.signInWithPassword({
      email: "trader.a@fortaflow.example.test",
      password: "local-only-trader-a-1",
    });
    if (signIn.error) throw signIn.error;
    const version = await db
      .from("strategy_versions")
      .select("definition")
      .eq("id", VERSION)
      .single();
    const confirmed = await db.rpc("confirm_strategy_version", {
      p_version_id: VERSION,
      p_reviewed_definition: version.data?.definition,
      p_dispositions: [],
    });
    if (confirmed.error) throw new Error(confirmed.error.message);

    const functions = { invoke: () => prices() };
    const client = new Proxy(db, {
      get(target, key) {
        if (key === "functions") return functions;
        const value = Reflect.get(target, key) as unknown;
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    mock.module("@/lib/supabase/client", () => ({
      isSupabaseConfigured: true,
      getSupabase: () => client,
      requireUserId: async () => USER,
    }));
    // Loaded by path: the service uses the app's own config (aliases, import.meta.env types).
    const path = join(import.meta.dir, "../../src/lib/services/backtestService.ts");
    run = ((await import(path)) as { backtestService: { run: Run } }).backtestService.run;
  });
  beforeEach(() => {
    loseAnswer = () => false;
    day += 1; // a new window each time, so the price cache never answers for the provider
    prices = async () => ({
      data: {
        candles: bars(),
        provider: "yahoo",
        providerSymbol: "TEST",
        sourceLabel: "Synthetic (test)",
        clampedFrom: null,
      },
      error: null,
    });
  });
  afterAll(() => {
    if (configured) mock.module("@/lib/operations/flags", () => flags);
  });

  const config = (over = {}) => ({
    strategyId: STRATEGY,
    instrument: "EUR/USD",
    timeframe: "H1" as const,
    periodStart: "2025-03-03",
    periodEnd: `2025-04-${String(day + 10).padStart(2, "0")}`,
    initialCapital: 10_000,
    riskPerTradePct: 1,
    ...over,
  });
  const start = (options: Options, over = {}) => run(config(over), options);
  const stored = async (id: string) =>
    (await db.from("backtests").select("status, backtest_trades(id)").eq("id", id)).data as {
      status: string;
      backtest_trades: unknown[];
    }[];
  /** The newest attempt, once its final report has arrived. */
  async function attempt() {
    for (let i = 0; i < 100; i += 1) {
      const { data } = await db
        .from("backtest_attempts")
        .select("state, stage, reason_code, provider, bars, backtest_id")
        .order("accepted_at", { ascending: false })
        .limit(1);
      const row = data?.[0];
      if (row && !["accepted", "running"].includes(row.state as string)) return row;
      await Bun.sleep(20);
    }
    throw new Error("the attempt never finished");
  }

  test("a run is stored under the id it was given, and its attempt succeeded", async () => {
    const runId = randomUUID();
    const stages: string[] = [];
    const result = await start({ runId, onStage: (s) => void stages.push(s) });
    expect(result.id).toBe(runId);
    expect(stages).toEqual(["data", "replay", "save"]);
    expect((await stored(runId))[0]?.status).toBe("complete");
    expect(result.trades.length).toBeGreaterThan(0);
    expect(await attempt()).toEqual({
      state: "succeeded",
      stage: "save",
      reason_code: null,
      provider: "yahoo",
      bars: bars().length,
      backtest_id: runId,
    });
  });

  test("a lost answer to each write is recovered by the same id, never stored twice", async () => {
    for (const [method, table] of [
      ["POST", "backtests"],
      ["POST", "backtest_trades"],
      ["PATCH", "backtests"],
    ] as const) {
      day += 1;
      const runId = randomUUID();
      let lost = false;
      loseAnswer = (m, path) => {
        if (lost || m !== method || !path.endsWith(`/${table}`)) return false;
        return (lost = true);
      };
      const failure = await start({ runId }).catch((e: unknown) => e);
      expect(failure).toMatchObject({
        reason: "save_failed",
        partlySaved: true,
        resumable: table === "backtests",
      });
      // Losing the trades' answer marks the run failed; a failed run is never continued.
      const recoverable = table === "backtests";
      const again = await start({ runId }).catch((e: unknown) => e);
      const rows = await stored(runId);
      expect(rows).toHaveLength(1);
      if (recoverable) {
        const trades = (again as { trades: unknown[] }).trades.length;
        expect(rows[0]?.status).toBe("complete");
        expect(rows[0]?.backtest_trades).toHaveLength(trades);
      } else {
        expect(again).toMatchObject({ reason: "save_failed", resumable: false });
        expect(rows[0]?.status).toBe("failed");
      }
    }
  });

  test("cancelling while prices load stores nothing and is recorded as cancelled", async () => {
    prices = () => new Promise(() => {});
    const runId = randomUUID();
    const controller = new AbortController();
    const running = start({ runId, signal: controller.signal });
    setTimeout(() => controller.abort(), 30);
    expect(await running.catch((e: unknown) => e)).toMatchObject({
      reason: "cancelled_by_user",
      partlySaved: false,
    });
    expect(await stored(runId)).toEqual([]);
    expect(await attempt()).toMatchObject({ state: "cancelled", reason_code: "cancelled_by_user" });
  });

  test("a provider failure stores nothing and is counted as the provider's", async () => {
    prices = async () => ({ data: { error: "The provider is unavailable." }, error: null });
    const runId = randomUUID();
    await expect(start({ runId })).rejects.toThrow("unavailable");
    expect(await stored(runId)).toEqual([]);
    expect(await attempt()).toMatchObject({ state: "failed", reason_code: "provider_error" });
  });

  test("a window past the provider's ceiling is refused before any price is asked for", async () => {
    let asked = 0;
    prices = async () => ((asked += 1), { data: null, error: null });
    const tooLong = { instrument: "BTC/USD", timeframe: "M1", periodStart: "2024-01-01" };
    const failure = await start({ runId: randomUUID() }, tooLong).catch((e: unknown) => e);
    expect(failure).toMatchObject({ reason: "window_too_large" });
    expect(asked).toBe(0);
  });
});
