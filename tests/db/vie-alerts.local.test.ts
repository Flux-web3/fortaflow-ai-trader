/**
 * FFR-070 against the REAL local stack (GoTrue, PostgREST, Postgres at migration 0026).
 * No mocks. Observations are LABELLED SYNTHETIC (synthetic = true, provider
 * "test-fixture"): this proves mechanics, not market behaviour, and is not production
 * acceptance evidence.
 *
 *   * The evaluator, through postgresStore and the 0026 functions, opens exactly one alert
 *     with full evidence, owned by the rule's owner.
 *   * CONCURRENCY: eight evaluators run at once over the same window — one event, one
 *     evaluation row, one delivery. A ninth (a retry) is a replay.
 *   * Four delivery workers at once deliver the alert exactly once.
 *   * Missing data is recorded as a suppression, never as zero.
 *   * RLS through PostgREST: the owner reads it, the other user and anon do not, and
 *     nobody but the service role can write it.
 *
 * Skipped visibly without LOCAL_SUPABASE_*; a failure when REQUIRE_LOCAL_SUPABASE=1 (CI).
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { runDelivery, runEvaluation } from "../../supabase/functions/vie-alerts/core/run.ts";
import { latestClosedWindowStart } from "../../supabase/functions/vie-alerts/core/evaluate.ts";
import { type DbClient, postgresStore } from "../../supabase/functions/vie-alerts/repo.ts";
import type { SignalPolicy } from "../../supabase/functions/vie-alerts/core/types.ts";

const URL_ = process.env["LOCAL_SUPABASE_URL"] ?? "";
const ANON = process.env["LOCAL_SUPABASE_ANON_KEY"] ?? "";
const SERVICE = process.env["LOCAL_SUPABASE_SERVICE_ROLE_KEY"] ?? "";
const configured = Boolean(URL_ && ANON && SERVICE);
const required = process.env["REQUIRE_LOCAL_SUPABASE"] === "1";
if (configured && !["127.0.0.1", "localhost", "::1", "[::1]"].includes(new URL(URL_).hostname))
  throw new Error("vie-alerts.local.test.ts refuses to run against a non-loopback Supabase URL");

const A = {
  id: "aaaaaaaa-0000-4000-8000-00000000000a",
  email: "trader.a@fortaflow.example.test",
  password: "local-only-trader-a-1",
};
const B = {
  id: "bbbbbbbb-0000-4000-8000-00000000000b",
  email: "trader.b@fortaflow.example.test",
  password: "local-only-trader-b-1",
};

const T5 = 300_000;
const DAY = 86_400_000;
/** TEST policy values (labelled). Production values are unapproved and have no default. */
const POLICY: SignalPolicy = {
  minSamples: 100,
  slotPolicy: "all_windows",
  maxLagMs: 600_000,
  alertEntitlements: [],
  allowSynthetic: true,
};

describe("local Supabase availability (vie-alerts)", () => {
  test(configured ? "local stack configured" : "SKIPPED: local Supabase not configured", () => {
    if (required) expect(configured).toBe(true);
  });
});

const d = configured ? describe : describe.skip;

d("FFR-070 alerts on the real local database", () => {
  let service: SupabaseClient;
  let asA: SupabaseClient;
  let asB: SupabaseClient;
  let anon: SupabaseClient;
  let ruleId = "";
  let missingRuleId = "";
  const nowMs = Date.now();
  const WINDOW = latestClosedWindowStart(nowMs, T5);

  const signIn = async (u: typeof A) => {
    const c = createClient(URL_, ANON, {
      auth: { persistSession: false, autoRefreshToken: false },
    });
    const { error } = await c.auth.signInWithPassword({ email: u.email, password: u.password });
    if (error) throw new Error(`sign-in failed for ${u.email}: ${error.message}`);
    return c;
  };

  const cleanup = async () => {
    await service.from("vie_watchlists").delete().in("user_id", [A.id, B.id]);
    await service.from("vie_observations").delete().eq("provider", "test-fixture");
  };

  beforeAll(async () => {
    service = createClient(URL_, SERVICE, {
      auth: { persistSession: false, autoRefreshToken: false },
    });
    anon = createClient(URL_, ANON, { auth: { persistSession: false, autoRefreshToken: false } });
    asA = await signIn(A);
    asB = await signIn(B);
    await cleanup();

    // A builds a watchlist and a rule through RLS, as the UI does.
    const wl = await asA
      .from("vie_watchlists")
      .insert({ user_id: A.id, name: "FFR-070 test" })
      .select("id")
      .single();
    expect(wl.error).toBeNull();
    const items = await asA.from("vie_watchlist_items").insert([
      {
        watchlist_id: wl.data!.id,
        user_id: A.id,
        venue: "binance",
        product_type: "spot",
        venue_symbol: "BTCUSDT",
        base_asset: "BTC",
        quote_asset: "USDT",
      },
      {
        watchlist_id: wl.data!.id,
        user_id: A.id,
        venue: "okx",
        product_type: "spot",
        venue_symbol: "BTCUSDT",
        base_asset: "BTC",
        quote_asset: "USDT",
      },
    ]);
    expect(items.error).toBeNull();
    const rule = await asA
      .from("vie_alert_rules")
      .insert({
        user_id: A.id,
        watchlist_id: wl.data!.id,
        name: "BTC 5m",
        timeframe: "5m",
        min_multiple: 3,
        min_venues: 1,
        cooldown_minutes: 60,
        expiry_minutes: 30,
      })
      .select("id")
      .single();
    expect(rule.error).toBeNull();
    ruleId = rule.data!.id;

    // A second watchlist with an instrument that has NO observations at all.
    const wl2 = await asA
      .from("vie_watchlists")
      .insert({ user_id: A.id, name: "FFR-070 empty feed" })
      .select("id")
      .single();
    await asA.from("vie_watchlist_items").insert({
      watchlist_id: wl2.data!.id,
      user_id: A.id,
      venue: "bybit",
      product_type: "linear_perpetual",
      venue_symbol: "ETHUSDT",
      base_asset: "ETH",
      quote_asset: "USDT",
    });
    const rule2 = await asA
      .from("vie_alert_rules")
      .insert({
        user_id: A.id,
        watchlist_id: wl2.data!.id,
        name: "ETH perp",
        timeframe: "5m",
        min_multiple: 3,
        cooldown_minutes: 60,
        expiry_minutes: 30,
      })
      .select("id")
      .single();
    missingRuleId = rule2.data!.id;

    // Seven days of synthetic 5m observations per venue, then the current window.
    const rows: Record<string, unknown>[] = [];
    for (const venue of ["binance", "okx"]) {
      for (let t = WINDOW - 7 * DAY; t <= WINDOW; t += T5) {
        rows.push({
          instrument_id: `${venue}:spot:BTCUSDT`,
          venue,
          product_type: "spot",
          venue_symbol: "BTCUSDT",
          base_asset: "BTC",
          quote_asset: "USDT",
          timeframe: "5m",
          window_start: new Date(t).toISOString(),
          window_end: new Date(t + T5).toISOString(),
          quote_turnover: t === WINDOW ? (venue === "binance" ? "520.5" : "130") : "100",
          quote_currency: "USDT",
          close_price: t === WINDOW ? "101.5" : "100",
          quality: "ok",
          complete: true,
          source_time: new Date(t + T5).toISOString(),
          receive_time: new Date(t + T5 + 500).toISOString(),
          provider: "test-fixture",
          entitlement_id: null,
          synthetic: true,
        });
      }
    }
    for (let i = 0; i < rows.length; i += 1000) {
      const r = await service.from("vie_observations").insert(rows.slice(i, i + 1000));
      expect(r.error).toBeNull();
    }
  }, 120_000);

  afterAll(async () => {
    if (service) await cleanup();
  });

  test("eight concurrent evaluators over one window: exactly one alert, one evaluation, one delivery", async () => {
    const reports = await Promise.all(
      Array.from({ length: 8 }, () =>
        runEvaluation(postgresStore(service as unknown as DbClient), { nowMs, policy: POLICY }),
      ),
    );
    for (const r of reports) expect(r.errors).toEqual([]);
    const events = await service.from("vie_alert_events").select("*").eq("rule_id", ruleId);
    expect(events.data).toHaveLength(1);
    const evals = await service
      .from("vie_alert_evaluations")
      .select("outcome")
      .eq("rule_id", ruleId);
    expect(evals.data).toEqual([{ outcome: "opened" }]);
    const deliveries = await service
      .from("vie_alert_deliveries")
      .select("status")
      .eq("event_id", events.data![0].id);
    expect(deliveries.data).toEqual([{ status: "pending" }]);
    const opened = reports.reduce((n, r) => n + (r.stats["outcome.opened"] ?? 0), 0);
    expect(opened).toBe(1);
  }, 60_000);

  test("the alert carries evidence: owner from the rule, venues kept apart, rule versions, windows", async () => {
    const { data } = await service
      .from("vie_alert_events")
      .select("*")
      .eq("rule_id", ruleId)
      .single();
    expect(data.user_id).toBe(A.id);
    expect(data.status).toBe("open");
    expect(data.synthetic).toBe(true);
    expect(data.title.startsWith("[Synthetic] ")).toBe(true);
    expect(data.dedupe_key).toMatch(/^vie1:[0-9a-f]{64}$/);
    expect(data.signal_rule_id).toBe("vie.rvol-7d-mean");
    expect(data.rule_version).toBe(1);
    expect(Number(data.peak_multiple)).toBeCloseTo(5.205, 9);
    const ev = data.evidence;
    expect(ev.currentWindow.startMs).toBe(WINDOW);
    expect(ev.baselineWindow).toEqual({ fromMs: WINDOW - 7 * DAY, toMs: WINDOW });
    const venues = ev.venues.map(
      (v: {
        venue: string;
        currentTurnover: string;
        baselineMean: number;
        multiple: number;
        sampleCount: number;
        state: string;
      }) => [v.venue, v.currentTurnover, v.baselineMean, v.multiple, v.sampleCount, v.state],
    );
    expect(venues).toEqual([
      ["binance", "520.5", 100, 5.205, 2016, "qualified"],
      ["okx", "130", 100, 1.3, 2016, "below_threshold"],
    ]);
    expect(data.recurrence).toEqual({ last7Days: 0, last14Days: 0, last30Days: 0, previous: [] });
  });

  test("a retry of the same window is a replay and changes nothing", async () => {
    const r = await runEvaluation(postgresStore(service as unknown as DbClient), {
      nowMs,
      policy: POLICY,
    });
    expect(r.stats["outcome.replayed"]).toBe(2); // both rules' windows were already applied
    const events = await service.from("vie_alert_events").select("id").eq("rule_id", ruleId);
    expect(events.data).toHaveLength(1);
  });

  test("an instrument with no observations is recorded as suppressed (missing), never zero", async () => {
    const { data } = await service
      .from("vie_alert_evaluations")
      .select("outcome, detail")
      .eq("rule_id", missingRuleId);
    expect(data).toHaveLength(1);
    expect(data![0]!.outcome).toBe("suppressed_missing");
    expect(data![0]!.detail.venues[0].multiple).toBeNull();
    const ev = await service.from("vie_alert_events").select("id").eq("rule_id", missingRuleId);
    expect(ev.data).toHaveLength(0);
  });

  test("four delivery workers at once deliver the in-app alert exactly once", async () => {
    const results = await Promise.all(
      Array.from({ length: 4 }, () =>
        runDelivery(postgresStore(service as unknown as DbClient), Date.now()),
      ),
    );
    const delivered = results.reduce((n, r) => n + (r.stats["delivered"] ?? 0), 0);
    expect(delivered).toBe(1);
    const { data } = await service
      .from("vie_alert_deliveries")
      .select("status, attempts, delivered_at")
      .eq("user_id", A.id);
    expect(data).toHaveLength(1);
    expect(data![0]!.status).toBe("delivered");
    expect(data![0]!.attempts).toBe(1);
  });

  test("RLS: the owner reads it; the other user and anon do not; only the service role writes", async () => {
    expect(
      (await asA.from("vie_alert_events").select("id").eq("rule_id", ruleId)).data,
    ).toHaveLength(1);
    expect((await asA.from("vie_alert_deliveries").select("id")).data).toHaveLength(1);
    expect((await asB.from("vie_alert_events").select("id")).data).toEqual([]);
    expect((await asB.from("vie_alert_rules").select("id")).data).toEqual([]);
    expect((await asB.from("vie_watchlists").select("id")).data).toEqual([]);
    const anonRead = await anon.from("vie_alert_events").select("id");
    expect(anonRead.error?.message ?? "").toMatch(/permission denied/);

    const write = await asA
      .from("vie_alert_events")
      .update({ status: "expired" })
      .eq("rule_id", ruleId);
    expect(write.error?.message ?? "").toMatch(/permission denied/);
    const rpc = await asA.rpc("vie_alert_apply", {
      p_run_id: crypto.randomUUID(),
      p_rule_id: ruleId,
      p_rule_version: 1,
      p_market_key: "spot:BTC/USDT",
      p_window_start: new Date().toISOString(),
      p_outcome: "opened",
      p_action: "none",
      p_payload: {},
    });
    expect(rpc.error?.message ?? "").toMatch(/permission denied/);
    const obs = await asA.from("vie_observations").select("id").limit(1);
    expect(obs.error?.message ?? "").toMatch(/permission denied/);
    // B cannot hang a rule off A's watchlist even with his own user_id.
    const wl = await service
      .from("vie_watchlists")
      .select("id")
      .eq("user_id", A.id)
      .limit(1)
      .single();
    const hijack = await asB.from("vie_alert_rules").insert({
      user_id: B.id,
      watchlist_id: wl.data!.id,
      name: "x",
      timeframe: "5m",
      min_multiple: 3,
      cooldown_minutes: 1,
      expiry_minutes: 1,
    });
    expect(hijack.error?.message ?? "").toMatch(/vie_alert_rules_owner_fk/);
  });

  test("the run log records each pass and its outcome counts", async () => {
    const { data } = await service
      .from("vie_alert_runs")
      .select("status, stats")
      .order("started_at", { ascending: false })
      .limit(1);
    expect(data![0]!.status).toBe("succeeded");
    expect(data![0]!.stats.rules).toBeGreaterThanOrEqual(2);
  });
});
