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
  async function seed(
    symbol: string,
    latest: number,
    burst: number,
    opts: { burstValue?: string; receiveLagMs?: (windowStart: number) => number } = {},
  ) {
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
        quote_turnover: t >= first ? (opts.burstValue ?? "500") : "100",
        quote_currency: "USDT",
        close_price: "100",
        quality: "ok",
        complete: true,
        source_time: new Date(t + T5).toISOString(),
        receive_time: new Date(t + T5 + (opts.receiveLagMs?.(t) ?? 1000)).toISOString(),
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
    // The catch-up run is on time for the latest window (30 s after it closed), so only the
    // four missed windows are judged at their past deadlines. A fixed instant, not the wall
    // clock: a run later than the freshness limit would rightly flag the latest one as well.
    const onTime = latest + T5 + 30_000;
    const r2 = await runEvaluation(store, { nowMs: onTime, policy: POLICY });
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
    const flagged = evals.data!.map(
      (e) => (e.detail as { recovered?: boolean }).recovered === true,
    );
    expect(flagged).toEqual([false, true, true, true, true, false]);

    // Re-running is idempotent: nothing new is written.
    const r3 = await runEvaluation(store, { nowMs: onTime + 1000, policy: POLICY });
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
        if (args[5] === "extend" && !interfered) {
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
  /* ------------------------------------------------------------ coordination */

  test("four simultaneous catch-up runs: one evaluates, the rest are refused or replay; one episode", async () => {
    const ruleId = await ruleFor("DOTUSDT", 0); // no cooldown: a split would show as 2+ alerts
    const now = Date.now();
    const latest = latestClosedWindowStart(now, T5);
    // A 14-window burst; the scheduler then misses 13 windows (65 min, longer than the
    // 60-minute expiry). Four catch-up runs start at once.
    const first = await seed("DOTUSDT", latest, 14);
    // Run 1 is simulated at its own (past) time. Its wall-clock expiry sweep would use the
    // database's real now(), 70 minutes later, and expire the episode before the outage
    // even "happened"; at its real time it would have expired nothing.
    const r1 = await runEvaluation(
      { ...storeFor(ruleId), expireDue: async () => 0 },
      { nowMs: first + T5 + 30_000, policy: POLICY },
    );
    expect(r1.stats["outcome.opened"]).toBe(1);

    const reports = await Promise.all(
      Array.from({ length: 4 }, () =>
        runEvaluation(storeFor(ruleId), { nowMs: now, policy: POLICY }),
      ),
    );
    for (const r of reports) expect(["succeeded", "refused"]).toContain(r.status);
    expect(reports.filter((r) => r.status === "succeeded").length).toBeGreaterThanOrEqual(1);

    const ev = await service
      .from("vie_alert_events")
      .select("status, window_count")
      .eq("rule_id", ruleId);
    expect(ev.data).toHaveLength(1);
    // 1 opened + 12 recovered/latest windows (the horizon); window 2 is beyond it.
    expect(ev.data![0]!.window_count).toBe(13);
    const evals = await service
      .from("vie_alert_evaluations")
      .select("outcome")
      .eq("rule_id", ruleId);
    expect(evals.data).toHaveLength(13);
    expect(evals.data!.filter((e) => e.outcome === "opened")).toHaveLength(1);
  }, 60_000);

  test("a slow catch-up run and a later run that jumps past the horizon cannot split the episode", async () => {
    // The split this guards against: run X is recovering windows slowly; the next scheduled
    // run Y sees a newer latest window, plans only the last 12, data-time-expires the episode
    // X is still extending, and opens a second alert for the same sustained burst.
    const ruleId = await ruleFor("AVAXUSDT", 0);
    const now = Date.now();
    const latest = latestClosedWindowStart(now, T5);
    const first = await seed("AVAXUSDT", latest, 27); // bursts from first to latest
    expect(first).toBe(latest - 26 * T5);
    const noSweep = { ...storeFor(ruleId), expireDue: async () => 0 }; // past-time runs
    await runEvaluation(noSweep, { nowMs: first + T5 + 30_000, policy: POLICY });

    let releaseX!: () => void;
    const gate = new Promise<void>((r) => (releaseX = r));
    let reachedGate!: () => void;
    const atGate = new Promise<void>((r) => (reachedGate = r));
    let calls = 0;
    const slowX = {
      ...noSweep,
      apply: async (...args: Parameters<typeof noSweep.apply>) => {
        if (++calls === 2) {
          reachedGate();
          await gate; // X stalls mid-recovery
        }
        return noSweep.apply(...args);
      },
    };
    const x = runEvaluation(slowX, { nowMs: first + 12 * T5 + T5 + 30_000, policy: POLICY });
    await atGate;
    const y = await runEvaluation(storeFor(ruleId), { nowMs: now, policy: POLICY });
    releaseX();
    const xr = await x;
    expect(y.status).toBe("refused");
    expect(xr.status).toBe("succeeded");
    expect(xr.stats["windows"]).toBe(12);

    // The next run continues from where X stopped.
    const z = await runEvaluation(storeFor(ruleId), { nowMs: now, policy: POLICY });
    expect(z.status).toBe("succeeded");
    expect(z.stats["windows_beyond_horizon"]).toBe(2);
    const ev = await service
      .from("vie_alert_events")
      .select("status, window_count")
      .eq("rule_id", ruleId);
    expect(ev.data).toEqual([{ status: "open", window_count: 25 }]);
  }, 60_000);

  test("fencing: a run whose lease was taken over cannot write another window", async () => {
    const ruleId = await ruleFor("LINKUSDT", 60);
    const now = Date.now();
    const latest = latestClosedWindowStart(now, T5);
    const first = await seed("LINKUSDT", latest, 5);
    const base = storeFor(ruleId);
    await runEvaluation(base, { nowMs: first + T5 + 30_000, policy: POLICY });

    let applies = 0;
    const victim = {
      ...base,
      apply: async (...args: Parameters<typeof base.apply>) => {
        applies += 1;
        if (applies === 2) {
          // The victim stalls past its lease; another run takes the lease over.
          await service
            .from("vie_alert_run_lease")
            .update({ expires_at: new Date(Date.now() - 1000).toISOString() })
            .eq("id", true);
          const { data, error } = await service.rpc("vie_alert_acquire_lease", {
            p_run_id: "dddddddd-0070-4000-8000-00000000000d",
            p_seconds: 60,
          });
          if (error || data !== true) throw new Error("takeover failed");
        }
        return base.apply(...args);
      },
    };
    const r = await runEvaluation(victim, { nowMs: now, policy: POLICY });
    expect(r.status).toBe("partial");
    expect(r.stats["lease_lost"]).toBe(1);
    const evals = await service
      .from("vie_alert_evaluations")
      .select("outcome")
      .eq("rule_id", ruleId);
    expect(evals.data).toHaveLength(2); // the opening window + the one applied before takeover
    await service.rpc("vie_alert_release_lease", {
      p_run_id: "dddddddd-0070-4000-8000-00000000000d",
    });
  });

  /* ------------------------------------------------------------ horizon and timeliness */

  test("an 18-window gap evaluates 12 windows and counts 6 beyond the horizon (real database)", async () => {
    const ruleId = await ruleFor("XRPUSDT", 60);
    const now = Date.now();
    const latest = latestClosedWindowStart(now, T5);
    const first = await seed("XRPUSDT", latest, 19, { burstValue: "100" });
    const store = storeFor(ruleId);
    await runEvaluation(store, { nowMs: first + T5 + 30_000, policy: POLICY });
    const r = await runEvaluation(store, { nowMs: now, policy: POLICY });
    expect(r.stats["windows"]).toBe(12);
    expect(r.stats["windows_recovered"]).toBe(11);
    expect(r.stats["windows_beyond_horizon"]).toBe(6);
    const evals = await service
      .from("vie_alert_evaluations")
      .select("window_start, outcome")
      .eq("rule_id", ruleId)
      .order("window_start");
    expect(evals.data).toHaveLength(13);
    expect(Date.parse(evals.data![1]!.window_start)).toBe(latest - 11 * T5);
    expect(evals.data!.every((e) => e.outcome === "not_qualified")).toBe(true);
    const run = await service.from("vie_alert_runs").select("stats").eq("id", r.runId).single();
    expect(run.data!.stats["windows_beyond_horizon"]).toBe(6);
  });

  test("a recovered window whose data arrived after its deadline is suppressed, not alerted (real database)", async () => {
    const ruleId = await ruleFor("BNBUSDT", 60);
    const now = Date.now();
    const latest = latestClosedWindowStart(now, T5);
    const late = latest - T5;
    // The burst window `late` was received 30 minutes after it ended: a timely run could not
    // have seen it. Every other window is on time.
    const first = await seed("BNBUSDT", latest, 3, {
      receiveLagMs: (t) => (t === late ? 30 * 60_000 : 1000),
    });
    const store = storeFor(ruleId);
    await runEvaluation(store, { nowMs: first + T5 + 30_000, policy: POLICY }); // opens at `first`
    const r = await runEvaluation(store, { nowMs: now, policy: POLICY });
    expect(r.status).toBe("succeeded");
    const row = await service
      .from("vie_alert_evaluations")
      .select("outcome, detail")
      .eq("rule_id", ruleId)
      .eq("window_start", new Date(late).toISOString())
      .single();
    expect(row.data!.outcome).toMatch(/^suppressed_(missing|stale)$/);
    expect((row.data!.detail as { recovered: boolean }).recovered).toBe(true);
  });
  test("a rule switched off and back on is not back-filled over the time it was off", async () => {
    const ruleId = await ruleFor("TRXUSDT", 60);
    const now = Date.now();
    const latest = latestClosedWindowStart(now, T5);
    const first = await seed("TRXUSDT", latest, 6); // a burst during the time it was off
    const noSweep = { ...storeFor(ruleId), expireDue: async () => 0 };
    // Evaluated once, before the burst...
    await runEvaluation(noSweep, { nowMs: first - T5 + T5 + 30_000, policy: POLICY });
    // ...then switched off for the burst, and back on now.
    for (const enabled of [false, true]) {
      const { error } = await service.from("vie_alert_rules").update({ enabled }).eq("id", ruleId);
      if (error) throw new Error(error.message);
    }
    const rule = await service.from("vie_alert_rules").select("version").eq("id", ruleId).single();
    expect(rule.data!.version).toBe(2);
    const r = await runEvaluation(storeFor(ruleId), { nowMs: now, policy: POLICY });
    expect(r.stats["windows"]).toBe(1); // only the latest window, under the new version
    expect(r.stats["windows_recovered"] ?? 0).toBe(0);
    const evals = await service
      .from("vie_alert_evaluations")
      .select("rule_version, window_start")
      .eq("rule_id", ruleId)
      .order("window_start");
    expect(evals.data!.map((e) => [e.rule_version, Date.parse(e.window_start)])).toEqual([
      [1, first - T5],
      [2, latest],
    ]);
  });
});
