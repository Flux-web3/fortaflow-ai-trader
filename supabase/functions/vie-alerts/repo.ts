/**
 * AlertStore over Postgres, through a supabase-js client created with the SERVICE ROLE
 * key by index.ts (or by tests/db against the local stack).
 *
 * The client is typed structurally (DbClient) so this file imports neither supabase-js nor
 * anything Deno: bun can load it. Every write goes through the 0026 functions, which take
 * the owner from the rule row; this file never sends a user_id for a server-written row.
 */
import type {
  AlertStore,
  ApplyResult,
  ClaimedDelivery,
  RuleWithMarkets,
  RunStatus,
} from "./core/run.ts";
import type { OpenEpisode, PriorState } from "./core/lifecycle.ts";
import type { PriorEpisode } from "./core/recurrence.ts";
import {
  type AlertTimeframe,
  DATA_QUALITY,
  type DataQuality,
  isAlertTimeframe,
  type Market,
  type Observation,
  type UserRule,
} from "./core/types.ts";

type Result = { data: unknown; error: { message: string } | null };
export interface Query extends PromiseLike<Result> {
  select(columns: string): Query;
  insert(values: Record<string, unknown>): Query;
  update(values: Record<string, unknown>): Query;
  eq(column: string, value: unknown): Query;
  neq(column: string, value: unknown): Query;
  in(column: string, values: readonly unknown[]): Query;
  gte(column: string, value: unknown): Query;
  lt(column: string, value: unknown): Query;
  order(column: string, options?: { ascending?: boolean }): Query;
  limit(count: number): Query;
  range(from: number, to: number): Query;
  maybeSingle(): PromiseLike<Result>;
  single(): PromiseLike<Result>;
}
export interface DbClient {
  from(table: string): Query;
  rpc(fn: string, args: Record<string, unknown>): PromiseLike<Result>;
}

/** Columns this file reads; a mapped type, so dot access is checked against the list. */
type Column =
  | "attempt"
  | "base_asset"
  | "close_price"
  | "closed_at"
  | "complete"
  | "cooldown_minutes"
  | "delivery_id"
  | "entitlement_id"
  | "episode_start"
  | "event_id"
  | "event_status"
  | "expires_at"
  | "expiry_minutes"
  | "first_close"
  | "id"
  | "instrument_id"
  | "last_close"
  | "last_window_start"
  | "market_key"
  | "min_multiple"
  | "min_venues"
  | "peak_multiple"
  | "product_type"
  | "provider"
  | "quality"
  | "quiet_end_minute"
  | "quiet_start_minute"
  | "quote_asset"
  | "quote_currency"
  | "quote_turnover"
  | "receive_time"
  | "reference_venue"
  | "rule_enabled"
  | "source_time"
  | "status"
  | "synthetic"
  | "timeframe"
  | "user_id"
  | "venue"
  | "venue_symbol"
  | "version"
  | "watchlist_id"
  | "window_count"
  | "window_end"
  | "window_start";
type Row = Partial<Record<Column, unknown>>;
const PAGE = 1000;

async function run(q: PromiseLike<Result>, what: string): Promise<unknown> {
  const { data, error } = await q;
  // The database message names constraints and columns, never secrets; it is still cut short.
  if (error) throw new Error(`${what} failed: ${error.message.slice(0, 160)}`);
  return data;
}
const rows = (d: unknown): Row[] => (Array.isArray(d) ? (d as Row[]) : []);
const str = (v: unknown): string | null => (typeof v === "string" ? v : null);
const ms = (v: unknown): number => {
  const t = typeof v === "string" ? Date.parse(v) : NaN;
  if (!Number.isFinite(t)) throw new Error("timestamp column was not a timestamp");
  return t;
};
const num = (v: unknown): number | null =>
  typeof v === "number"
    ? v
    : typeof v === "string" && v !== "" && Number.isFinite(Number(v))
      ? Number(v)
      : null;

function toRule(r: Row): UserRule {
  const tf = String(r.timeframe);
  if (!isAlertTimeframe(tf)) throw new Error(`rule ${String(r.id)} has an unsupported timeframe`);
  return {
    id: String(r.id),
    userId: String(r.user_id),
    version: Number(r.version),
    timeframe: tf,
    minMultiple: num(r.min_multiple) ?? Infinity,
    minVenues: Number(r.min_venues),
    cooldownMinutes: Number(r.cooldown_minutes),
    expiryMinutes: Number(r.expiry_minutes),
    quietStartMinute: num(r.quiet_start_minute),
    quietEndMinute: num(r.quiet_end_minute),
  };
}

function toObservation(r: Row): Observation {
  const quality = String(r.quality);
  if (!(DATA_QUALITY as readonly string[]).includes(quality))
    throw new Error("unknown data quality in vie_observations");
  const tf = String(r.timeframe);
  if (!isAlertTimeframe(tf)) throw new Error("unknown timeframe in vie_observations");
  return {
    instrumentId: String(r.instrument_id),
    venue: String(r.venue),
    productType: String(r.product_type),
    venueSymbol: String(r.venue_symbol),
    baseAsset: String(r.base_asset),
    quoteAsset: String(r.quote_asset),
    timeframe: tf,
    windowStartMs: ms(r.window_start),
    windowEndMs: ms(r.window_end),
    quoteTurnover: str(r.quote_turnover),
    quoteCurrency: String(r.quote_currency),
    closePrice: str(r.close_price),
    quality: quality as DataQuality,
    complete: r.complete === true,
    sourceTimeMs: ms(r.source_time),
    receiveTimeMs: ms(r.receive_time),
    provider: String(r.provider),
    entitlementId: str(r.entitlement_id),
    synthetic: r.synthetic === true,
  };
}

export function postgresStore(db: DbClient): AlertStore {
  return {
    async startRun() {
      const d = await run(db.from("vie_alert_runs").insert({}).select("id").single(), "start run");
      return String((d as Row).id);
    },

    async finishRun(
      id: string,
      status: RunStatus,
      stats: Record<string, number>,
      errors: string[],
    ) {
      await run(
        db
          .from("vie_alert_runs")
          .update({ status, stats, errors, finished_at: new Date().toISOString() })
          .eq("id", id),
        "finish run",
      );
    },

    async acquireLease(runId: string, seconds: number) {
      return (
        (await run(
          db.rpc("vie_alert_acquire_lease", { p_run_id: runId, p_seconds: seconds }),
          "acquire lease",
        )) === true
      );
    },

    async renewLease(runId: string, seconds: number) {
      return (
        (await run(
          db.rpc("vie_alert_renew_lease", { p_run_id: runId, p_seconds: seconds }),
          "renew lease",
        )) === true
      );
    },

    async releaseLease(runId: string) {
      await run(db.rpc("vie_alert_release_lease", { p_run_id: runId }), "release lease");
    },

    async expireDue(runId: string) {
      return Number(await run(db.rpc("vie_alert_expire_due", { p_run_id: runId }), "expire"));
    },

    async enabledRules(limit: number): Promise<RuleWithMarkets[]> {
      const ruleRows = rows(
        await run(
          db
            .from("vie_alert_rules")
            .select(
              "id, user_id, watchlist_id, version, timeframe, min_multiple, min_venues, cooldown_minutes, expiry_minutes, quiet_start_minute, quiet_end_minute",
            )
            .eq("enabled", true)
            .order("id")
            .limit(limit),
          "read rules",
        ),
      );
      const watchlists = [...new Set(ruleRows.map((r) => String(r.watchlist_id)))];
      const items: Row[] = [];
      for (let i = 0; i < watchlists.length; i += 200) {
        items.push(
          ...rows(
            await run(
              db
                .from("vie_watchlist_items")
                .select(
                  "watchlist_id, user_id, venue, product_type, venue_symbol, base_asset, quote_asset, instrument_id, market_key",
                )
                .in("watchlist_id", watchlists.slice(i, i + 200))
                .order("instrument_id"),
              "read watchlist items",
            ),
          ),
        );
      }
      return ruleRows.map((r) => {
        const markets = new Map<string, Market>();
        for (const it of items) {
          // Same watchlist AND same owner: the FK guarantees it; checked again here.
          if (it.watchlist_id !== r.watchlist_id || it.user_id !== r.user_id) continue;
          const key = String(it.market_key);
          const m = markets.get(key) ?? {
            key,
            productType: String(it.product_type),
            baseAsset: String(it.base_asset),
            quoteAsset: String(it.quote_asset),
            instruments: [],
          };
          m.instruments.push({
            instrumentId: String(it.instrument_id),
            venue: String(it.venue),
            venueSymbol: String(it.venue_symbol),
          });
          markets.set(key, m);
        }
        return { rule: toRule(r), markets: [...markets.values()] };
      });
    },

    async observations(
      instrumentIds: string[],
      timeframe: AlertTimeframe,
      fromMs: number,
      toMs: number,
    ) {
      const out: Observation[] = [];
      for (let i = 0; i < instrumentIds.length; i += 50) {
        const ids = instrumentIds.slice(i, i + 50);
        for (let page = 0; ; page += 1) {
          const batch = rows(
            await run(
              db
                .from("vie_observations")
                .select(
                  "instrument_id, venue, product_type, venue_symbol, base_asset, quote_asset, timeframe, window_start, window_end, quote_turnover, quote_currency, close_price, quality, complete, source_time, receive_time, provider, entitlement_id, synthetic",
                )
                .in("instrument_id", ids)
                .eq("timeframe", timeframe)
                .gte("window_start", new Date(fromMs).toISOString())
                .lt("window_start", new Date(toMs).toISOString())
                .order("id")
                .range(page * PAGE, page * PAGE + PAGE - 1),
              "read observations",
            ),
          );
          out.push(...batch.map(toObservation));
          if (batch.length < PAGE) break;
        }
      }
      return out;
    },

    async priorState(ruleId: string, marketKey: string, ruleVersion: number) {
      const open = (await run(
        db
          .from("vie_alert_events")
          .select("id, episode_start, last_window_start, expires_at, reference_venue")
          .eq("rule_id", ruleId)
          .eq("market_key", marketKey)
          .eq("status", "open")
          .maybeSingle(),
        "read open event",
      )) as Row | null;
      const closed = rows(
        await run(
          db
            .from("vie_alert_events")
            .select("closed_at")
            .eq("rule_id", ruleId)
            .eq("market_key", marketKey)
            .neq("status", "open")
            .order("closed_at", { ascending: false })
            .limit(1),
          "read last closed event",
        ),
      );
      const evaluated = rows(
        await run(
          db
            .from("vie_alert_evaluations")
            .select("window_start")
            .eq("rule_id", ruleId)
            .eq("market_key", marketKey)
            // Only this version's history: an edited or re-enabled rule is not back-filled
            // over a time it had other settings or was switched off.
            .eq("rule_version", ruleVersion)
            .order("window_start", { ascending: false })
            .limit(1),
          "read last evaluated window",
        ),
      );
      const state: PriorState & {
        open: (OpenEpisode & { referenceVenue: string | null }) | null;
        lastEvaluatedWindowStartMs: number | null;
      } = {
        lastEvaluatedWindowStartMs: evaluated[0] ? ms(evaluated[0].window_start) : null,
        open: open
          ? {
              id: String(open.id),
              episodeStartMs: ms(open.episode_start),
              lastWindowStartMs: ms(open.last_window_start),
              expiresAtMs: ms(open.expires_at),
              referenceVenue: str(open.reference_venue),
            }
          : null,
        lastClosedAtMs: closed[0] ? ms(closed[0].closed_at) : null,
      };
      return state;
    },

    async priorEpisodes(
      userId: string,
      marketKey: string,
      timeframe: AlertTimeframe,
      sinceMs: number,
    ): Promise<PriorEpisode[]> {
      return rows(
        await run(
          db
            .from("vie_alert_events")
            .select(
              "id, episode_start, last_window_start, window_count, status, closed_at, peak_multiple, reference_venue, first_close, last_close, synthetic",
            )
            .eq("user_id", userId)
            .eq("market_key", marketKey)
            .eq("timeframe", timeframe)
            .gte("episode_start", new Date(sinceMs).toISOString())
            .order("episode_start", { ascending: false })
            .limit(200),
          "read prior episodes",
        ),
      ).map((e) => ({
        id: String(e.id),
        episodeStartMs: ms(e.episode_start),
        lastWindowStartMs: ms(e.last_window_start),
        windowCount: Number(e.window_count),
        status: String(e.status) as PriorEpisode["status"],
        closedAtMs: e.closed_at ? ms(e.closed_at) : null,
        peakMultiple: num(e.peak_multiple),
        referenceVenue: str(e.reference_venue),
        firstClose: str(e.first_close),
        lastClose: str(e.last_close),
        synthetic: e.synthetic === true,
      }));
    },

    async apply(
      runId: string,
      rule: UserRule,
      marketKey: string,
      windowStartMs: number,
      outcome: string,
      action,
      payload,
    ) {
      const d = (await run(
        db.rpc("vie_alert_apply", {
          p_run_id: runId,
          p_rule_id: rule.id,
          p_rule_version: rule.version,
          p_market_key: marketKey,
          p_window_start: new Date(windowStartMs).toISOString(),
          p_outcome: outcome,
          p_action: action,
          p_payload: payload,
        }),
        "apply evaluation",
      )) as Row;
      return { status: String(d.status) as ApplyResult["status"], eventId: str(d.event_id) };
    },

    async claimDeliveries(limit: number, leaseSeconds: number): Promise<ClaimedDelivery[]> {
      return rows(
        await run(
          db.rpc("vie_alert_claim_deliveries", { p_limit: limit, p_lease_seconds: leaseSeconds }),
          "claim deliveries",
        ),
      ).map((r) => ({
        deliveryId: String(r.delivery_id),
        attempt: Number(r.attempt),
        eventId: String(r.event_id),
        eventStatus: String(r.event_status) as ClaimedDelivery["eventStatus"],
        expiresAtMs: ms(r.expires_at),
        ruleEnabled: r.rule_enabled === true,
        quietStartMinute: num(r.quiet_start_minute),
        quietEndMinute: num(r.quiet_end_minute),
      }));
    },

    async finishDelivery(id, attempt, result, error, reason, retryAfterSeconds) {
      const d = await run(
        db.rpc("vie_alert_finish_delivery", {
          p_delivery_id: id,
          p_attempt: attempt,
          p_result: result,
          p_error: error,
          p_reason: reason,
          p_retry_after_seconds: retryAfterSeconds,
        }),
        "finish delivery",
      );
      return d === "stale" ? "stale" : "ok";
    },
  };
}
