/**
 * E2E helper (LOCAL ONLY): seeds LABELLED SYNTHETIC observations for the given instruments
 * and runs the real vie-alerts evaluation and delivery passes against the local stack,
 * exactly as the Edge Function would, with TEST policy values.
 *
 *   bun scripts/e2e/vie-evaluate.ts seed <instrumentId>=<currentTurnover>[,...]
 *   bun scripts/e2e/vie-evaluate.ts run
 *   bun scripts/e2e/vie-evaluate.ts clean
 *
 * Refuses any non-loopback Supabase URL. Prints one JSON line.
 */
import { createClient } from "@supabase/supabase-js";
import { latestClosedWindowStart } from "../../supabase/functions/vie-alerts/core/evaluate.ts";
import { runDelivery, runEvaluation } from "../../supabase/functions/vie-alerts/core/run.ts";
import { type DbClient, postgresStore } from "../../supabase/functions/vie-alerts/repo.ts";

const URL_ = process.env["LOCAL_SUPABASE_URL"] ?? "";
const SERVICE = process.env["LOCAL_SUPABASE_SERVICE_ROLE_KEY"] ?? "";
if (!/^http:\/\/(127\.0\.0\.1|localhost):\d+$/.test(URL_) || !SERVICE) {
  console.error("LOCAL_SUPABASE_URL (loopback) and LOCAL_SUPABASE_SERVICE_ROLE_KEY are required");
  process.exit(2);
}
const db = createClient(URL_, SERVICE, {
  auth: { persistSession: false, autoRefreshToken: false },
});
const T5 = 300_000;
const DAY = 86_400_000;
const PROVIDER = "e2e-fixture";

const [cmd, arg] = process.argv.slice(2);

if (cmd === "clean") {
  await db.from("vie_observations").delete().eq("provider", PROVIDER);
  console.log(JSON.stringify({ cleaned: true }));
} else if (cmd === "seed") {
  const now = Date.now();
  const window = latestClosedWindowStart(now, T5);
  const rows: Record<string, unknown>[] = [];
  for (const spec of (arg ?? "").split(",").filter(Boolean)) {
    const [id, current] = spec.split("=");
    const [venue, productType, symbol] = (id ?? "").split(":");
    const base = symbol!.replace(/-.*$/, "").replace(/USDT$/, "");
    for (let t = window - 7 * DAY; t <= window; t += T5) {
      rows.push({
        instrument_id: id,
        venue,
        product_type: productType,
        venue_symbol: symbol,
        base_asset: base,
        quote_asset: "USDT",
        timeframe: "5m",
        window_start: new Date(t).toISOString(),
        window_end: new Date(t + T5).toISOString(),
        quote_turnover: t === window ? current : "100",
        quote_currency: "USDT",
        close_price: t === window ? "101.5" : "100",
        quality: "ok",
        complete: true,
        source_time: new Date(t + T5).toISOString(),
        receive_time: new Date(t + T5 + 500).toISOString(),
        provider: PROVIDER,
        entitlement_id: null,
        synthetic: true,
      });
    }
  }
  for (let i = 0; i < rows.length; i += 1000) {
    const { error } = await db.from("vie_observations").insert(rows.slice(i, i + 1000));
    if (error) throw new Error(error.message);
  }
  console.log(JSON.stringify({ seeded: rows.length, window }));
} else if (cmd === "run") {
  const store = postgresStore(db as unknown as DbClient);
  // TEST policy values (labelled): production values are unapproved and have no default.
  const evaluation = await runEvaluation(store, {
    nowMs: Date.now(),
    policy: {
      minSamples: 100,
      slotPolicy: "all_windows",
      maxLagMs: 600_000,
      alertEntitlements: [],
      allowSynthetic: true,
    },
  });
  const delivery = await runDelivery(store, Date.now());
  console.log(JSON.stringify({ evaluation, delivery }));
} else {
  console.error("usage: seed <id=value,...> | run | clean");
  process.exit(2);
}
