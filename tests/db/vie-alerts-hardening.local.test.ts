/**
 * FFR-070 hardening against the REAL local stack (GoTrue, PostgREST, Postgres). No mocks.
 * Observations are LABELLED SYNTHETIC (provider "test-fixture-hardening").
 *
 *   * Caps under concurrency: simultaneous PostgREST inserts as a signed-in user can never
 *     exceed 20 watchlists, 50 instruments per watchlist or 25 rules (before the fix, 30
 *     parallel creates stored 22-25 watchlists).
 *   * Missed-window recovery: after a scheduler gap inside a sustained burst, the next run
 *     recovers the missed windows into ONE extended episode with ONE delivery; re-running
 *     changes nothing.
 *   * Re-decision: an extend whose episode was closed concurrently is refused by the
 *     database without recording the window and decided again ("opened" here), never
 *     mislabelled "replayed".
 *
 * Skipped visibly without LOCAL_SUPABASE_*; a failure when REQUIRE_LOCAL_SUPABASE=1 (CI).
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { runEvaluation } from "../../supabase/functions/vie-alerts/core/run.ts";
import { latestClosedWindowStart } from "../../supabase/functions/vie-alerts/core/evaluate.ts";
import { type DbClient, postgresStore } from "../../supabase/functions/vie-alerts/repo.ts";
import type { SignalPolicy } from "../../supabase/functions/vie-alerts/core/types.ts";

const URL_ = process.env["LOCAL_SUPABASE_URL"] ?? "";
const ANON = process.env["LOCAL_SUPABASE_ANON_KEY"] ?? "";
const SERVICE = process.env["LOCAL_SUPABASE_SERVICE_ROLE_KEY"] ?? "";
const configured = Boolean(URL_ && ANON && SERVICE);
const required = process.env["REQUIRE_LOCAL_SUPABASE"] === "1";
if (configured && !["127.0.0.1", "localhost", "::1", "[::1]"].includes(new URL(URL_).hostname))
  throw new Error("vie-alerts-hardening.local.test.ts refuses a non-loopback Supabase URL");

const A = {
  id: "aaaaaaaa-0000-4000-8000-00000000000a",
  email: "trader.a@fortaflow.example.test",
  password: "local-only-trader-a-1",
};
const B_ID = "bbbbbbbb-0000-4000-8000-00000000000b";
const PROVIDER = "test-fixture-hardening";
const T5 = 300_000;
const DAY = 86_400_000;
/** TEST policy values (labelled). Production values are unapproved and have no default. */
const POLICY: SignalPolicy = {
  minSamples: 100,
  slotPolicy: "all_windows",
  maxLagMs: 120_000,
  alertEntitlements: [],
  allowSynthetic: true,
};

describe("local Supabase availability (vie-alerts hardening)", () => {
  test(configured ? "local stack configured" : "SKIPPED: local Supabase not configured", () => {
    if (required) expect(configured).toBe(true);
  });
});

const d = configured ? describe : describe.skip;

d("FFR-070 hardening on the real local database", () => {
  let service: SupabaseClient;
  let asA: SupabaseClient;

  const cleanup = async () => {
    await service.from("vie_watchlists").delete().in("user_id", [A.id, B_ID]);
    await service.from("vie_observations").delete().eq("provider", PROVIDER);
  };

  beforeAll(async () => {
    service = createClient(URL_, SERVICE, {
      auth: { persistSession: false, autoRefreshToken: false },
    });
    asA = createClient(URL_, ANON, { auth: { persistSession: false, autoRefreshToken: false } });
    const { error } = await asA.auth.signInWithPassword({ email: A.email, password: A.password });
    if (error) throw new Error(`sign-in failed: ${error.message}`);
    await cleanup();
  });
  afterAll(async () => {
    if (service) await cleanup();
  });

  /* ------------------------------------------------------------ caps */

  test("30 simultaneous watchlist creates store exactly 20 (the cap), the rest refused with the reason", async () => {
    const results = await Promise.all(
      Array.from({ length: 30 }, (_, i) =>
        asA.from("vie_watchlists").insert({ user_id: A.id, name: `cap ${i}` }),
      ),
    );
    const { count } = await service
      .from("vie_watchlists")
      .select("id", { count: "exact", head: true })
      .eq("user_id", A.id);
    expect(count).toBe(20);
    const refused = results.filter((r) => r.error);
    expect(refused).toHaveLength(10);
    for (const r of refused) expect(r.error!.message).toContain("watchlist limit reached (20)");
    await service.from("vie_watchlists").delete().eq("user_id", A.id);
  });

  test("70 simultaneous instrument adds to one watchlist store exactly 50", async () => {
    const wl = await asA
      .from("vie_watchlists")
      .insert({ user_id: A.id, name: "cap items" })
      .select("id")
      .single();
    expect(wl.error).toBeNull();
    const results = await Promise.all(
      Array.from({ length: 70 }, (_, i) =>
        asA.from("vie_watchlist_items").insert({
          watchlist_id: wl.data!.id,
          user_id: A.id,
          venue: "binance",
          product_type: "spot",
          venue_symbol: `C${i}USDT`,
          base_asset: `C${i}`,
          quote_asset: "USDT",
        }),
      ),
    );
    const { count } = await service
      .from("vie_watchlist_items")
      .select("id", { count: "exact", head: true })
      .eq("watchlist_id", wl.data!.id);
    expect(count).toBe(50);
    expect(results.filter((r) => r.error)).toHaveLength(20);
    await service.from("vie_watchlists").delete().eq("user_id", A.id);
  });

  test("40 simultaneous rule creates store exactly 25", async () => {
    const wl = await asA
      .from("vie_watchlists")
      .insert({ user_id: A.id, name: "cap rules" })
      .select("id")
      .single();
    const results = await Promise.all(
      Array.from({ length: 40 }, (_, i) =>
        asA.from("vie_alert_rules").insert({
          user_id: A.id,
          watchlist_id: wl.data!.id,
          name: `cap rule ${i}`,
          timeframe: "5m",
          min_multiple: 3,
          cooldown_minutes: 60,
          expiry_minutes: 30,
        }),
      ),
    );
    const { count } = await service
      .from("vie_alert_rules")
      .select("id", { count: "exact", head: true })
      .eq("user_id", A.id);
    expect(count).toBe(25);
    expect(results.filter((r) => r.error)).toHaveLength(15);
    await service.from("vie_watchlists").delete().eq("user_id", A.id);
  });

  /* ------------------------------------------------------------ recovery */

  async function ruleFor(symbol: string, cooldownMinutes: number) {
    const wl = await service
      .from("vie_watchlists")
      .insert({ user_id: B_ID, name: `hardening ${symbol}` })
      .select("id")
      .single();
    if (wl.error) throw new Error(wl.error.message);
    const item = await service.from("vie_watchlist_items").insert({
      watchlist_id: wl.data.id,
      user_id: B_ID,
      venue: "bybit",
      product_type: "linear_perpetual",
      venue_symbol: symbol,
      base_asset: symbol.replace(/USDT$/, ""),
      quote_asset: "USDT",
    });
    if (item.error) throw new Error(item.error.message);
    const rule = await service
      .from("vie_alert_rules")
      .insert({
        user_id: B_ID,
        watchlist_id: wl.data.id,
        name: `hardening ${symbol}`,
        timeframe: "5m",
        min_multiple: 3,
        cooldown_minutes: cooldownMinutes,
        expiry_minutes: 60,
      })
      .select("id")
      .single();
    if (rule.error) throw new Error(rule.error.message);
    return rule.data.id as string;
  }

  /** Seven days at 100, then `burst` windows at 500 ending at `latest`. Received on time. */
  async function seed(symbol: string, latest: number, burst: number) {
    const id = `bybit:linear_perpetual:${symbol}`;
    const first = latest - (burst - 1) * T5;
    const rows: Record<string, unknown>[] = [];
    for (let t = first - 7 * DAY; t <= latest; t += T5) {
      rows.push({
        instrument_id: id,
        venue: "bybit",
        product_type: "linear_perpetual",
        venue_symbol: symbol,
        base_asset: symbol.replace(/USDT$/, ""),
        quote_asset: "USDT",
        timeframe: "5m",
        window_start: new Date(t).toISOString(),
        window_end: new Date(t + T5).toISOString(),
        quote_turnover: t >= first ? "500" : "100",
        quote_currency: "USDT",
        close_price: "100",
        quality: "ok",
        complete: true,
        source_time: new Date(t + T5).toISOString(),
        receive_time: new Date(t + T5 + 1000).toISOString(),
        provider: PROVIDER,
        entitlement_id: null,
        synthetic: true,
      });
    }
    for (let i = 0; i < rows.length; i += 1000) {
      const { error } = await service.from("vie_observations").insert(rows.slice(i, i + 1000));
      if (error) throw new Error(error.message);
    }
    return first;
  }

  /** The store, limited to one rule so other suites' rules do not interfere. */
  const storeFor = (ruleId: string) => {
    const base = postgresStore(service as unknown as DbClient);
    return {
      ...base,
      enabledRules: async (limit: number) =>
        (await base.enabledRules(limit)).filter((r) => r.rule.id === ruleId),
    };
  };

  test("a scheduler gap inside a sustained burst is recovered into ONE extended episode", async () => {
    const ruleId = await ruleFor("SOLUSDT", 60);
    const now = Date.now();
    const latest = latestClosedWindowStart(now, T5);
    const first = await seed("SOLUSDT", latest, 6);
    const store = storeFor(ruleId);

    // On time for the burst's first window, then four runs are missed.
    const r1 = await runEvaluation(store, { nowMs: first + T5 + 30_000, policy: POLICY });
    expect(r1.stats["outcome.opened"]).toBe(1);
    const r2 = await runEvaluation(store, { nowMs: now, policy: POLICY });
    expect(r2.status).toBe("succeeded");
    expect(r2.stats["windows_recovered"]).toBe(4);
    expect(r2.stats["outcome.continued"]).toBe(5);

    const ev = await service
      .from("vie_alert_events")
      .select("id, status, window_count, episode_start, last_window_start")
      .eq("rule_id", ruleId);
    expect(ev.data).toHaveLength(1);
    expect(ev.data![0]!.window_count).toBe(6);
    expect(Date.parse(ev.data![0]!.last_window_start)).toBe(latest);
    const dl = await service
      .from("vie_alert_deliveries")
      .select("id")
      .eq("event_id", ev.data![0]!.id);
    expect(dl.data).toHaveLength(1);
    const evals = await service
      .from("vie_alert_evaluations")
      .select("window_start, outcome, detail")
      .eq("rule_id", ruleId)
      .order("window_start");
    expect(evals.data!.map((e) => e.outcome)).toEqual([
      "opened",
      "continued",
      "continued",
      "continued",
      "continued",
      "continued",
    ]);
    expect(evals.data!.filter((e) => (e.detail as { recovered?: boolean }).recovered)).toHaveLength(
      4,
    );

    // Re-running is idempotent: nothing new is written.
    const r3 = await runEvaluation(store, { nowMs: now + 1000, policy: POLICY });
    expect(r3.stats["outcome.replayed"]).toBe(1);
    const after = await service.from("vie_alert_evaluations").select("id").eq("rule_id", ruleId);
    expect(after.data).toHaveLength(6);
  });

  test("an extend whose episode was closed concurrently is decided again, not mislabelled 'replayed'", async () => {
    const ruleId = await ruleFor("ADAUSDT", 0);
    const now = Date.now();
    const latest = latestClosedWindowStart(now, T5);
    await seed("ADAUSDT", latest, 2);
    const base = storeFor(ruleId);
    const r1 = await runEvaluation(base, { nowMs: latest + 30_000, policy: POLICY });
    expect(r1.stats["outcome.opened"]).toBe(1);

    let interfered = false;
    const store = {
      ...base,
      apply: async (...args: Parameters<typeof base.apply>) => {
        if (args[4] === "extend" && !interfered) {
          interfered = true;
          // A concurrent evaluator invalidates the episode between decision and apply.
          const { error } = await service
            .from("vie_alert_events")
            .update({
              status: "invalidated",
              closed_at: new Date(latest).toISOString(),
              status_reason: "closed concurrently (test)",
            })
            .eq("rule_id", ruleId)
            .eq("status", "open");
          if (error) throw new Error(error.message);
        }
        return base.apply(...args);
      },
    };
    const r2 = await runEvaluation(store, { nowMs: now, policy: POLICY });
    expect(interfered).toBe(true);
    expect(r2.stats["redecided"]).toBe(1);
    expect(r2.stats["outcome.replayed"]).toBeUndefined();
    expect(r2.stats["outcome.opened"]).toBe(1);

    const evals = await service
      .from("vie_alert_evaluations")
      .select("window_start, outcome")
      .eq("rule_id", ruleId)
      .order("window_start");
    expect(evals.data!.map((e) => e.outcome)).toEqual(["opened", "opened"]);
    const events = await service
      .from("vie_alert_events")
      .select("status, episode_start")
      .eq("rule_id", ruleId)
      .order("episode_start");
    expect(events.data!.map((e) => e.status)).toEqual(["invalidated", "open"]);
    expect(Date.parse(events.data![1]!.episode_start)).toBe(latest);
  });
});
