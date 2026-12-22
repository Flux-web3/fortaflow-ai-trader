import type { PostgrestError } from "@supabase/supabase-js";
import { getSupabase, requireUserId } from "@/lib/supabase/client";
import { assertVieAlertsUiEnabled } from "@/lib/vieAlerts/flag";
import {
  type AlertEvent,
  type AlertRule,
  type AlertTimeframe,
  type Delivery,
  type Evaluation,
  type EventStatus,
  parseEvidence,
  parseGate,
  parseRecurrence,
  type Watchlist,
  type WatchlistItem,
} from "@/lib/vieAlerts/model";

/**
 * VIE volume alerts (FFR-070), backed by Supabase.
 *
 * Watchlists and alert rules are the user's own rows (RLS "own rows"). Alert events,
 * evaluations and deliveries are written only by the vie-alerts evaluator under the
 * service role; this client can only READ its own (RLS "own rows (read)", no write grant).
 * Reads never filter by user_id: RLS is what isolates them, and repeating the filter would
 * suggest otherwise.
 *
 * There is no method here that acts on a market. An alert is something to investigate.
 */

/** A permission error from Postgres or PostgREST, so screens can say so rather than "failed". */
export class PermissionDenied extends Error {
  constructor(action: string) {
    super(`You do not have permission to ${action}.`);
    this.name = "PermissionDenied";
  }
}

function fail(action: string, error: PostgrestError): never {
  if (error.code === "42501" || /permission denied|row-level security/i.test(error.message)) {
    throw new PermissionDenied(action);
  }
  if (error.code === "P0001") throw new Error(error.message); // caps, written for people
  if (error.code === "23505")
    throw new Error(`That already exists, so it could not ${action.replace(/^\w+ /, "be ")}.`);
  throw new Error(`Could not ${action}: ${error.message}`);
}

type Row = { readonly [k: string]: unknown };
const str = (r: Row, k: string) => String(r[k] ?? "");
const num = (r: Row, k: string): number | null => {
  const v = r[k];
  const n = typeof v === "number" ? v : typeof v === "string" && v !== "" ? Number(v) : NaN;
  return Number.isFinite(n) ? n : null;
};

const ITEM_COLUMNS =
  "id, watchlist_id, venue, product_type, venue_symbol, base_asset, quote_asset, instrument_id, market_key";
const RULE_COLUMNS =
  "id, watchlist_id, name, timeframe, min_multiple, min_venues, cooldown_minutes, expiry_minutes, quiet_start_minute, quiet_end_minute, enabled, version, updated_at";
const EVENT_COLUMNS =
  "id, rule_id, rule_version, market_key, product_type, base_asset, quote_asset, timeframe, dedupe_key, episode_start, last_window_start, window_count, status, status_reason, expires_at, closed_at, peak_multiple, severity, synthetic, title, body, evidence, last_evidence, recurrence, created_at";
const DELIVERY_COLUMNS =
  "id, event_id, channel, status, attempts, last_error, suppression_reason, delivered_at, next_attempt_at";

const toItem = (r: Row): WatchlistItem => ({
  id: str(r, "id"),
  watchlistId: str(r, "watchlist_id"),
  venue: str(r, "venue"),
  productType: str(r, "product_type"),
  venueSymbol: str(r, "venue_symbol"),
  baseAsset: str(r, "base_asset"),
  quoteAsset: str(r, "quote_asset"),
  instrumentId: str(r, "instrument_id"),
  marketKey: str(r, "market_key"),
});

const toRule = (r: Row): AlertRule => ({
  id: str(r, "id"),
  watchlistId: str(r, "watchlist_id"),
  name: str(r, "name"),
  timeframe: str(r, "timeframe") as AlertTimeframe,
  minMultiple: num(r, "min_multiple") ?? 0,
  minVenues: num(r, "min_venues") ?? 1,
  cooldownMinutes: num(r, "cooldown_minutes") ?? 0,
  expiryMinutes: num(r, "expiry_minutes") ?? 0,
  quietStartMinute: num(r, "quiet_start_minute"),
  quietEndMinute: num(r, "quiet_end_minute"),
  enabled: r["enabled"] === true,
  version: num(r, "version") ?? 1,
  updatedAt: str(r, "updated_at"),
});

const toEvent = (r: Row): AlertEvent => ({
  id: str(r, "id"),
  ruleId: str(r, "rule_id"),
  ruleVersion: num(r, "rule_version") ?? 0,
  marketKey: str(r, "market_key"),
  productType: str(r, "product_type"),
  baseAsset: str(r, "base_asset"),
  quoteAsset: str(r, "quote_asset"),
  timeframe: str(r, "timeframe"),
  dedupeKey: str(r, "dedupe_key"),
  episodeStart: str(r, "episode_start"),
  lastWindowStart: str(r, "last_window_start"),
  windowCount: num(r, "window_count") ?? 1,
  status: str(r, "status") as EventStatus,
  statusReason: str(r, "status_reason"),
  expiresAt: str(r, "expires_at"),
  closedAt: (r["closed_at"] as string | null) ?? null,
  peakMultiple: num(r, "peak_multiple"),
  severity: str(r, "severity"),
  synthetic: r["synthetic"] === true,
  title: str(r, "title"),
  body: str(r, "body"),
  evidence: parseEvidence(r["evidence"]),
  lastEvidence: r["last_evidence"] ? parseEvidence(r["last_evidence"]) : null,
  recurrence: parseRecurrence(r["recurrence"]),
  createdAt: str(r, "created_at"),
});

const toDelivery = (r: Row): Delivery => ({
  id: str(r, "id"),
  eventId: str(r, "event_id"),
  channel: str(r, "channel"),
  status: str(r, "status") as Delivery["status"],
  attempts: num(r, "attempts") ?? 0,
  lastError: str(r, "last_error"),
  suppressionReason: (r["suppression_reason"] as string | null) ?? null,
  deliveredAt: (r["delivered_at"] as string | null) ?? null,
  nextAttemptAt: str(r, "next_attempt_at"),
});

const toEvaluation = (r: Row): Evaluation => {
  const detail = (r["detail"] ?? {}) as Row;
  const venues = Array.isArray(detail["venues"]) ? (detail["venues"] as Row[]) : [];
  return {
    id: num(r, "id") ?? 0,
    ruleId: str(r, "rule_id"),
    ruleVersion: num(r, "rule_version") ?? 0,
    marketKey: str(r, "market_key"),
    windowStart: str(r, "window_start"),
    outcome: str(r, "outcome"),
    eventId: (r["event_id"] as string | null) ?? null,
    evaluatedAt: str(r, "evaluated_at"),
    recovered: detail["recovered"] === true,
    venues: venues.map((v) => ({
      venue: str(v, "venue"),
      state: str(v, "state"),
      multiple: num(v, "multiple"),
      failedGate: v["failedGate"] ? parseGate(v["failedGate"]) : null,
    })),
  };
};

const service = {
  /* Watchlists ------------------------------------------------------- */
  async listWatchlists(): Promise<Watchlist[]> {
    const db = getSupabase();
    const [lists, items] = await Promise.all([
      db
        .from("vie_watchlists")
        .select("id, name, created_at")
        .order("created_at", { ascending: true }),
      db.from("vie_watchlist_items").select(ITEM_COLUMNS).order("created_at", { ascending: true }),
    ]);
    if (lists.error) fail("load your watchlists", lists.error);
    if (items.error) fail("load your watchlist instruments", items.error);
    const byList = new Map<string, WatchlistItem[]>();
    for (const r of (items.data ?? []) as Row[]) {
      const it = toItem(r);
      byList.set(it.watchlistId, [...(byList.get(it.watchlistId) ?? []), it]);
    }
    return ((lists.data ?? []) as Row[]).map((r) => ({
      id: str(r, "id"),
      name: str(r, "name"),
      createdAt: str(r, "created_at"),
      items: byList.get(str(r, "id")) ?? [],
    }));
  },

  async createWatchlist(name: string): Promise<string> {
    const userId = await requireUserId();
    const { data, error } = await getSupabase()
      .from("vie_watchlists")
      .insert({ user_id: userId, name: name.trim() })
      .select("id")
      .single();
    if (error) fail("create the watchlist", error);
    return str(data as Row, "id");
  },

  async renameWatchlist(id: string, name: string): Promise<void> {
    const { error } = await getSupabase()
      .from("vie_watchlists")
      .update({ name: name.trim() })
      .eq("id", id);
    if (error) fail("rename the watchlist", error);
  },

  /** Deleting a watchlist deletes its instruments, the rules on it and their alert history. */
  async deleteWatchlist(id: string): Promise<void> {
    const { error } = await getSupabase().from("vie_watchlists").delete().eq("id", id);
    if (error) fail("delete the watchlist", error);
  },

  async addItem(
    watchlistId: string,
    item: {
      venue: string;
      productType: string;
      venueSymbol: string;
      baseAsset: string;
      quoteAsset: string;
    },
  ): Promise<void> {
    const userId = await requireUserId();
    const { error } = await getSupabase().from("vie_watchlist_items").insert({
      watchlist_id: watchlistId,
      user_id: userId,
      venue: item.venue,
      product_type: item.productType,
      venue_symbol: item.venueSymbol,
      base_asset: item.baseAsset,
      quote_asset: item.quoteAsset,
    });
    if (error) fail("add the instrument", error);
  },

  async removeItem(id: string): Promise<void> {
    const { error } = await getSupabase().from("vie_watchlist_items").delete().eq("id", id);
    if (error) fail("remove the instrument", error);
  },

  /* Rules ------------------------------------------------------------ */
  async listRules(): Promise<AlertRule[]> {
    const { data, error } = await getSupabase()
      .from("vie_alert_rules")
      .select(RULE_COLUMNS)
      .order("created_at", { ascending: true });
    if (error) fail("load your alert rules", error);
    return ((data ?? []) as Row[]).map(toRule);
  },

  async saveRule(
    input: Omit<AlertRule, "id" | "version" | "updatedAt" | "enabled"> & {
      id?: string | undefined;
      enabled?: boolean | undefined;
    },
  ): Promise<void> {
    const values = {
      watchlist_id: input.watchlistId,
      name: input.name.trim(),
      timeframe: input.timeframe,
      min_multiple: input.minMultiple,
      min_venues: input.minVenues,
      cooldown_minutes: input.cooldownMinutes,
      expiry_minutes: input.expiryMinutes,
      quiet_start_minute: input.quietStartMinute,
      quiet_end_minute: input.quietEndMinute,
      ...(input.enabled === undefined ? {} : { enabled: input.enabled }),
    };
    if (input.id) {
      const { error } = await getSupabase()
        .from("vie_alert_rules")
        .update(values)
        .eq("id", input.id);
      if (error) fail("save the rule", error);
    } else {
      const userId = await requireUserId();
      const { error } = await getSupabase()
        .from("vie_alert_rules")
        .insert({ ...values, user_id: userId });
      if (error) fail("create the rule", error);
    }
  },

  async setRuleEnabled(id: string, enabled: boolean): Promise<void> {
    const { error } = await getSupabase().from("vie_alert_rules").update({ enabled }).eq("id", id);
    if (error) fail(enabled ? "turn the rule on" : "turn the rule off", error);
  },

  async deleteRule(id: string): Promise<void> {
    const { error } = await getSupabase().from("vie_alert_rules").delete().eq("id", id);
    if (error) fail("delete the rule", error);
  },

  /* Alerts (read only) ---------------------------------------------- */
  async listEvents(status: EventStatus | "all" = "all", limit = 100): Promise<AlertEvent[]> {
    let q = getSupabase()
      .from("vie_alert_events")
      .select(EVENT_COLUMNS)
      .order("episode_start", { ascending: false })
      .limit(limit);
    if (status !== "all") q = q.eq("status", status);
    const { data, error } = await q;
    if (error) fail("load your volume alerts", error);
    return ((data ?? []) as Row[]).map(toEvent);
  },

  /** null (not undefined: React Query refuses undefined data) when it does not exist or is not the caller's. */
  async getEvent(
    id: string,
  ): Promise<{ event: AlertEvent; delivery: Delivery | null; evaluations: Evaluation[] } | null> {
    const db = getSupabase();
    const { data, error } = await db
      .from("vie_alert_events")
      .select(EVENT_COLUMNS)
      .eq("id", id)
      .maybeSingle();
    if (error) fail("load that alert", error);
    if (!data) return null;
    const [d, e] = await Promise.all([
      db.from("vie_alert_deliveries").select(DELIVERY_COLUMNS).eq("event_id", id).maybeSingle(),
      db
        .from("vie_alert_evaluations")
        .select(
          "id, rule_id, rule_version, market_key, window_start, outcome, event_id, detail, evaluated_at",
        )
        .eq("event_id", id)
        .order("window_start", { ascending: true }),
    ]);
    if (d.error) fail("load the alert's delivery", d.error);
    if (e.error) fail("load the alert's history", e.error);
    return {
      event: toEvent(data as Row),
      delivery: d.data ? toDelivery(d.data as Row) : null,
      evaluations: ((e.data ?? []) as Row[]).map(toEvaluation),
    };
  },

  async listDeliveries(limit = 200): Promise<Delivery[]> {
    const { data, error } = await getSupabase()
      .from("vie_alert_deliveries")
      .select(DELIVERY_COLUMNS)
      .order("created_at", { ascending: false })
      .limit(limit);
    if (error) fail("load your alert deliveries", error);
    return ((data ?? []) as Row[]).map(toDelivery);
  },

  /** The evaluation log: every window evaluated for the user's rules, including why nothing was raised. */
  async listEvaluations(limit = 200): Promise<Evaluation[]> {
    const { data, error } = await getSupabase()
      .from("vie_alert_evaluations")
      .select(
        "id, rule_id, rule_version, market_key, window_start, outcome, event_id, detail, evaluated_at",
      )
      .order("evaluated_at", { ascending: false })
      .limit(limit);
    if (error) fail("load the evaluation log", error);
    return ((data ?? []) as Row[]).map(toEvaluation);
  },
};

/**
 * Every method refuses first, before validating input or touching Supabase, while the
 * volume-alerts UI is switched off (src/lib/vieAlerts/flag.ts): no alert table is queried
 * in an environment that may not have them yet. The routes are gated too; this is the
 * second line. Neither is an access control: RLS is.
 */
function gated<S extends Record<string, (...args: never[]) => Promise<unknown>>>(svc: S): S {
  const out: Record<string, unknown> = {};
  for (const [name, fn] of Object.entries(svc)) {
    out[name] = async (...args: never[]) => {
      assertVieAlertsUiEnabled();
      return fn(...args);
    };
  }
  return out as S;
}

export const vieAlertService = gated(service);
