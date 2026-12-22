/**
 * FFR-070 client model: the shapes the alert screens read, parsed defensively from rows,
 * and every piece of user-facing wording about an outcome, a suppression or a gate.
 *
 * Kept in one pure module so the wording is unit-tested (tests/vieAlerts/model.test.ts):
 * an alert is an anomaly to investigate. Nothing here states or implies a probability,
 * an expected return, a direction or a trade.
 *
 * The evidence JSON is written by supabase/functions/vie-alerts/core/lifecycle.ts
 * (schema "fortaflow.vie-alert-evidence/1"). The Edge Function cannot share code with
 * src/, so this file reads it field by field and tolerates absence rather than trusting a
 * cast: a missing field renders as "not recorded", never as zero.
 */

export const VENUE_OPTIONS = [
  { value: "binance", label: "Binance" },
  { value: "bybit", label: "Bybit" },
  { value: "okx", label: "OKX" },
] as const;
export type AlertVenue = (typeof VENUE_OPTIONS)[number]["value"];

export const PRODUCT_OPTIONS = [
  { value: "spot", label: "Spot" },
  { value: "linear_perpetual", label: "Linear perpetual" },
] as const;
export type AlertProduct = (typeof PRODUCT_OPTIONS)[number]["value"];

export const TIMEFRAME_OPTIONS = ["1m", "5m", "15m", "1h"] as const;
export type AlertTimeframe = (typeof TIMEFRAME_OPTIONS)[number];

/** The spelling each venue publishes, shown as a hint. Symbols are typed, never guessed. */
export const SYMBOL_HINTS: Record<AlertVenue, Record<AlertProduct, string>> = {
  binance: { spot: "BTCUSDT", linear_perpetual: "BTCUSDT" },
  bybit: { spot: "BTCUSDT", linear_perpetual: "BTCUSDT" },
  okx: { spot: "BTC-USDT", linear_perpetual: "BTC-USDT-SWAP" },
};
export const SYMBOL_PATTERN = /^[A-Z0-9]+(-[A-Z0-9]+){0,3}$/;
export const ASSET_PATTERN = /^[A-Z0-9]{1,15}$/;

export const venueLabel = (v: string) => VENUE_OPTIONS.find((o) => o.value === v)?.label ?? v;
export const productLabel = (p: string) => PRODUCT_OPTIONS.find((o) => o.value === p)?.label ?? p;

export interface Watchlist {
  id: string;
  name: string;
  createdAt: string;
  items: WatchlistItem[];
}
export interface WatchlistItem {
  id: string;
  watchlistId: string;
  venue: string;
  productType: string;
  venueSymbol: string;
  baseAsset: string;
  quoteAsset: string;
  instrumentId: string;
  marketKey: string;
}
export interface AlertRule {
  id: string;
  watchlistId: string;
  name: string;
  timeframe: AlertTimeframe;
  minMultiple: number;
  minVenues: number;
  cooldownMinutes: number;
  expiryMinutes: number;
  quietStartMinute: number | null;
  quietEndMinute: number | null;
  enabled: boolean;
  version: number;
  updatedAt: string;
}

export interface GateView {
  gate: string;
  passed: boolean;
  detail: string;
}
export interface VenueView {
  venue: string;
  productType: string;
  venueSymbol: string;
  quoteCurrency: string | null;
  currentTurnover: string | null;
  baselineMean: number | null;
  multiple: number | null;
  sampleCount: number | null;
  expectedCount: number | null;
  excluded: Record<string, number>;
  quality: string;
  sourceTimeMs: number | null;
  provider: string | null;
  entitlementId: string | null;
  synthetic: boolean;
  state: string;
  gates: GateView[];
}
export interface EvidenceView {
  signalRuleId: string | null;
  signalRuleVersion: number | null;
  statistic: string | null;
  lookbackDays: number | null;
  slotPolicy: string | null;
  minSamples: number | null;
  maxLagMs: number | null;
  userRuleVersion: number | null;
  minMultiple: number | null;
  minVenues: number | null;
  cooldownMinutes: number | null;
  expiryMinutes: number | null;
  timeframe: string | null;
  currentWindow: { startMs: number; endMs: number } | null;
  baselineWindow: { fromMs: number; toMs: number } | null;
  qualifyingVenues: number | null;
  blockedVenues: number | null;
  venues: VenueView[];
  invalidation: string[];
  disclaimer: string | null;
  engineVersion: string | null;
  evaluatedAtMs: number | null;
  /** The point in time the window was judged at (only data received by then was used). */
  asOfMs: number | null;
  /** True when the window was evaluated late by missed-window recovery. */
  recovered: boolean;
  synthetic: boolean;
}
export interface RecurrenceView {
  last7Days: number | null;
  last14Days: number | null;
  last30Days: number | null;
  previous: {
    id: string;
    episodeStartMs: number;
    windowCount: number;
    status: string;
    peakMultiple: number | null;
    priceChangePct: number | null;
    referenceVenue: string | null;
    synthetic: boolean;
  }[];
}
export type EventStatus = "open" | "expired" | "invalidated";
export interface AlertEvent {
  id: string;
  ruleId: string;
  ruleVersion: number;
  marketKey: string;
  productType: string;
  baseAsset: string;
  quoteAsset: string;
  timeframe: string;
  dedupeKey: string;
  episodeStart: string;
  lastWindowStart: string;
  windowCount: number;
  status: EventStatus;
  statusReason: string;
  expiresAt: string;
  closedAt: string | null;
  peakMultiple: number | null;
  severity: string;
  synthetic: boolean;
  title: string;
  body: string;
  evidence: EvidenceView;
  lastEvidence: EvidenceView | null;
  recurrence: RecurrenceView;
  createdAt: string;
}
export interface Delivery {
  id: string;
  eventId: string;
  channel: string;
  status: "pending" | "delivered" | "failed" | "suppressed";
  attempts: number;
  lastError: string;
  suppressionReason: string | null;
  deliveredAt: string | null;
  nextAttemptAt: string;
}
export interface Evaluation {
  id: number;
  ruleId: string;
  ruleVersion: number;
  marketKey: string;
  windowStart: string;
  outcome: string;
  eventId: string | null;
  evaluatedAt: string;
  /** Evaluated late by missed-window recovery, on data received by the window's deadline. */
  recovered: boolean;
  venues: { venue: string; state: string; multiple: number | null; failedGate: GateView | null }[];
}

/** Why a window was evaluated late, in plain words (shown wherever `recovered` is true). */
export const RECOVERED_TEXT =
  "Evaluated late: a scheduled run was missed, so this window was checked afterwards using only the data that had arrived by its deadline.";

/* ------------------------------------------------------------------ */
/* Defensive readers                                                   */
/* ------------------------------------------------------------------ */

type Obj = { readonly [k: string]: unknown };
const obj = (v: unknown): Obj =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as Obj) : {};
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const s = (v: unknown): string | null => (typeof v === "string" ? v : null);
const n = (v: unknown): number | null =>
  typeof v === "number" && Number.isFinite(v)
    ? v
    : typeof v === "string" && v.trim() !== "" && Number.isFinite(Number(v))
      ? Number(v)
      : null;
const get = (o: Obj, k: string): unknown => o[k];

export function parseGate(v: unknown): GateView {
  const o = obj(v);
  return {
    gate: s(get(o, "gate")) ?? "unknown",
    passed: get(o, "passed") === true,
    detail: s(get(o, "detail")) ?? "",
  };
}

export function parseEvidence(v: unknown): EvidenceView {
  const o = obj(v);
  const rule = obj(get(o, "signalRule"));
  const user = obj(get(o, "userRule"));
  const cw = obj(get(o, "currentWindow"));
  const bw = obj(get(o, "baselineWindow"));
  const cwStart = n(get(cw, "startMs"));
  const cwEnd = n(get(cw, "endMs"));
  const bwFrom = n(get(bw, "fromMs"));
  const bwTo = n(get(bw, "toMs"));
  return {
    signalRuleId: s(get(rule, "id")),
    signalRuleVersion: n(get(rule, "version")),
    statistic: s(get(rule, "statistic")),
    lookbackDays: n(get(rule, "lookbackDays")),
    slotPolicy: s(get(rule, "slotPolicy")),
    minSamples: n(get(rule, "minSamples")),
    maxLagMs: n(get(rule, "maxLagMs")),
    userRuleVersion: n(get(user, "version")),
    minMultiple: n(get(user, "minMultiple")),
    minVenues: n(get(user, "minVenues")),
    cooldownMinutes: n(get(user, "cooldownMinutes")),
    expiryMinutes: n(get(user, "expiryMinutes")),
    timeframe: s(get(o, "timeframe")),
    currentWindow: cwStart !== null && cwEnd !== null ? { startMs: cwStart, endMs: cwEnd } : null,
    baselineWindow: bwFrom !== null && bwTo !== null ? { fromMs: bwFrom, toMs: bwTo } : null,
    qualifyingVenues: n(get(o, "qualifyingVenues")),
    blockedVenues: n(get(o, "blockedVenues")),
    venues: arr(get(o, "venues")).map((x) => {
      const vo = obj(x);
      const excluded: Record<string, number> = {};
      for (const [k, val] of Object.entries(obj(get(vo, "excluded")))) {
        const c = n(val);
        if (c !== null) excluded[k] = c;
      }
      return {
        venue: s(get(vo, "venue")) ?? "unknown",
        productType: s(get(vo, "productType")) ?? "unknown",
        venueSymbol: s(get(vo, "venueSymbol")) ?? "",
        quoteCurrency: s(get(vo, "quoteCurrency")),
        currentTurnover: s(get(vo, "currentTurnover")),
        baselineMean: n(get(vo, "baselineMean")),
        multiple: n(get(vo, "multiple")),
        sampleCount: n(get(vo, "sampleCount")),
        expectedCount: n(get(vo, "expectedCount")),
        excluded,
        quality: s(get(vo, "quality")) ?? "unknown",
        sourceTimeMs: n(get(vo, "sourceTimeMs")),
        provider: s(get(vo, "provider")),
        entitlementId: s(get(vo, "entitlementId")),
        synthetic: get(vo, "synthetic") === true,
        state: s(get(vo, "state")) ?? "unknown",
        gates: arr(get(vo, "gates")).map(parseGate),
      };
    }),
    invalidation: arr(get(o, "invalidation")).filter((x): x is string => typeof x === "string"),
    disclaimer: s(get(o, "disclaimer")),
    engineVersion: s(get(obj(get(o, "engine")), "version")),
    evaluatedAtMs: n(get(o, "evaluatedAtMs")),
    asOfMs: n(get(o, "asOfMs")),
    recovered: get(o, "recovered") === true,
    synthetic: get(o, "synthetic") === true,
  };
}

export function parseRecurrence(v: unknown): RecurrenceView {
  const o = obj(v);
  return {
    last7Days: n(get(o, "last7Days")),
    last14Days: n(get(o, "last14Days")),
    last30Days: n(get(o, "last30Days")),
    previous: arr(get(o, "previous")).map((x) => {
      const p = obj(x);
      return {
        id: s(get(p, "id")) ?? "",
        episodeStartMs: n(get(p, "episodeStartMs")) ?? 0,
        windowCount: n(get(p, "windowCount")) ?? 0,
        status: s(get(p, "status")) ?? "unknown",
        peakMultiple: n(get(p, "peakMultiple")),
        priceChangePct: n(get(p, "priceChangePct")),
        referenceVenue: s(get(p, "referenceVenue")),
        synthetic: get(p, "synthetic") === true,
      };
    }),
  };
}

/* ------------------------------------------------------------------ */
/* Wording                                                             */
/* ------------------------------------------------------------------ */

/** Each evaluation outcome, in one line a trader can act on (by investigating, not trading). */
export const OUTCOME_TEXT: Record<
  string,
  { label: string; explain: string; tone: "info" | "ok" | "muted" | "warning" }
> = {
  opened: {
    label: "Alert raised",
    explain: "Enough venues reached your multiple on usable data; a new alert was raised.",
    tone: "ok",
  },
  continued: {
    label: "Still unusual",
    explain: "The next window qualified too; the same alert was extended, no new alert was raised.",
    tone: "info",
  },
  replayed: {
    label: "Already evaluated",
    explain: "This window had already been applied; the repeat changed nothing.",
    tone: "muted",
  },
  deduplicated: {
    label: "Duplicate ignored",
    explain: "Another evaluation had already raised this alert; the duplicate was dropped.",
    tone: "muted",
  },
  invalidated: {
    label: "Invalidated",
    explain: "A later window, on usable data, no longer met your rule; the alert was closed.",
    tone: "info",
  },
  not_qualified: {
    label: "Not unusual",
    explain: "Turnover was below your multiple on fewer than the venues your rule needs.",
    tone: "muted",
  },
  suppressed_cooldown: {
    label: "Suppressed: cooldown",
    explain:
      "It qualified, but an alert for this market closed within your cooldown, so none was raised.",
    tone: "warning",
  },
  suppressed_stale: {
    label: "Suppressed: stale data",
    explain:
      "The data for this window arrived too late or the feed is behind, so nothing was concluded.",
    tone: "warning",
  },
  suppressed_missing: {
    label: "Suppressed: missing data",
    explain: "There was no turnover value for this window. Missing is never treated as zero.",
    tone: "warning",
  },
  suppressed_incomplete: {
    label: "Suppressed: incomplete window",
    explain: "The window was not final at the source, so it was not used.",
    tone: "warning",
  },
  suppressed_invalid: {
    label: "Suppressed: invalid data",
    explain: "The data failed a quality check (gap, duplicate, out of order or malformed).",
    tone: "warning",
  },
  suppressed_insufficient_baseline: {
    label: "Suppressed: too little history",
    explain:
      "Fewer eligible windows than the approved minimum in the last seven days; no average was substituted.",
    tone: "warning",
  },
  suppressed_unlicensed: {
    label: "Suppressed: data not licensed for alerts",
    explain: "The data's licence does not cover alerts in this environment.",
    tone: "warning",
  },
  suppressed_unsupported: {
    label: "Suppressed: unsupported instrument",
    explain: "This venue or product is not supported for volume alerts.",
    tone: "warning",
  },
};
export const outcomeText = (o: string) =>
  OUTCOME_TEXT[o] ?? {
    label: o.replace(/_/g, " "),
    explain: "Outcome recorded by the evaluator.",
    tone: "muted" as const,
  };

export const GATE_LABEL: Record<string, string> = {
  instrument_supported: "Supported instrument",
  current_present: "Window observed",
  licensed: "Licensed for alerts",
  current_complete: "Window final at source",
  current_valid: "Data quality usable",
  fresh: "Fresh",
  turnover_known: "Turnover value present",
  baseline_sufficient: "Enough history",
  baseline_positive: "Average above zero",
  threshold: "Reached your multiple",
};
export const gateLabel = (g: string) => GATE_LABEL[g] ?? g.replace(/_/g, " ");

export const VENUE_STATE_LABEL: Record<string, string> = {
  qualified: "Qualified",
  below_threshold: "Below your multiple",
  stale: "Stale",
  missing: "Missing",
  incomplete: "Incomplete",
  invalid: "Invalid",
  insufficient_baseline: "Too little history",
  unlicensed: "Not licensed",
  unsupported: "Unsupported",
};
export const venueStateLabel = (st: string) => VENUE_STATE_LABEL[st] ?? st.replace(/_/g, " ");

export const STATUS_TEXT: Record<EventStatus, { label: string; explain: string }> = {
  open: { label: "Open", explain: "Still unusual as of the last window evaluated." },
  expired: { label: "Expired", explain: "No qualifying window arrived before the alert's expiry." },
  invalidated: {
    label: "Invalidated",
    explain: "A later window, on usable data, no longer met the rule.",
  },
};

export const DELIVERY_TEXT: Record<Delivery["status"], string> = {
  pending: "Waiting to be delivered to your inbox",
  delivered: "Delivered to your in-app inbox",
  failed: "Delivery failed after the maximum number of attempts",
  suppressed: "Not delivered",
};
export const SUPPRESSION_TEXT: Record<string, string> = {
  quiet_window: "it arrived during your quiet hours",
  expired: "it had expired before it could be delivered",
  rule_disabled: "the rule was turned off",
  event_closed: "it was already closed when delivery ran",
};

export const DISCLAIMER =
  "An anomaly to investigate, not a buy or sell signal. Unusual turnover says nothing about direction or returns.";

export function formatMultiple(m: number | null): string {
  return m === null ? "—" : `${m >= 100 ? m.toFixed(0) : m.toFixed(2)}×`;
}

/** A decimal string shown exactly as recorded, grouped for reading; never re-rounded. */
export function formatTurnover(value: string | null, currency: string | null): string {
  if (value === null) return "Missing";
  const [int, frac] = value.split(".");
  const grouped = (int ?? "").replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return `${grouped}${frac ? `.${frac}` : ""}${currency ? ` ${currency}` : ""}`;
}

export function formatAverage(mean: number | null, currency: string | null): string {
  if (mean === null) return "Not available";
  return `${mean.toLocaleString("en-US", { maximumFractionDigits: 2 })}${currency ? ` ${currency}` : ""}`;
}

export function formatChange(pct: number | null): string {
  if (pct === null) return "Not recorded";
  const sign = pct > 0 ? "+" : "";
  return `${sign}${pct.toFixed(2)}%`;
}

export const minutesLabel = (m: number) =>
  m === 0 ? "none" : m % 1440 === 0 ? `${m / 1440} d` : m % 60 === 0 ? `${m / 60} h` : `${m} min`;

export const minuteOfDay = (m: number | null) =>
  m === null
    ? ""
    : `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
export const parseMinuteOfDay = (v: string): number | null => {
  const m = /^(\d{2}):(\d{2})$/.exec(v.trim());
  if (!m) return null;
  const h = Number(m[1]);
  const mi = Number(m[2]);
  return h < 24 && mi < 60 ? h * 60 + mi : null;
};

/**
 * How current the evaluator is for this user, from their own evaluation log. Honest by
 * construction: no evaluations at all means "never evaluated here", not "all quiet".
 */
export function evaluatorFreshness(
  lastEvaluatedAt: string | null,
  rules: Pick<AlertRule, "timeframe" | "enabled">[],
  nowMs: number,
): { state: "no_rules" | "never" | "current" | "behind"; lastMs: number | null } {
  const enabled = rules.filter((r) => r.enabled);
  if (!enabled.length) return { state: "no_rules", lastMs: null };
  if (!lastEvaluatedAt) return { state: "never", lastMs: null };
  const last = Date.parse(lastEvaluatedAt);
  const tfMs = { "1m": 60_000, "5m": 300_000, "15m": 900_000, "1h": 3_600_000 } as const;
  const shortest = Math.min(...enabled.map((r) => tfMs[r.timeframe]));
  return { state: nowMs - last > 3 * shortest ? "behind" : "current", lastMs: last };
}

/** Client-side form validation, mirroring the database checks (which remain the authority). */
export function validateRule(input: {
  name: string;
  watchlistId: string;
  minMultiple: number;
  minVenues: number;
  cooldownMinutes: number;
  expiryMinutes: number;
  quietStart: string;
  quietEnd: string;
}): string[] {
  const problems: string[] = [];
  if (!input.name.trim() || input.name.trim().length > 80)
    problems.push("Give the rule a name (up to 80 characters).");
  if (!input.watchlistId) problems.push("Choose a watchlist.");
  if (!(input.minMultiple > 1 && input.minMultiple <= 1000))
    problems.push("The multiple must be above 1 and at most 1000.");
  if (!(Number.isInteger(input.minVenues) && input.minVenues >= 1 && input.minVenues <= 3))
    problems.push("Venues must be 1, 2 or 3.");
  if (!(
    Number.isInteger(input.cooldownMinutes) &&
    input.cooldownMinutes >= 0 &&
    input.cooldownMinutes <= 10080
  ))
    problems.push("Cooldown must be 0 to 10080 minutes.");
  if (!(
    Number.isInteger(input.expiryMinutes) &&
    input.expiryMinutes >= 1 &&
    input.expiryMinutes <= 10080
  ))
    problems.push("Expiry must be 1 to 10080 minutes.");
  const qs = input.quietStart.trim();
  const qe = input.quietEnd.trim();
  if (Boolean(qs) !== Boolean(qe)) problems.push("Set both ends of the quiet hours, or neither.");
  else if (qs && (parseMinuteOfDay(qs) === null || parseMinuteOfDay(qe) === null))
    problems.push("Quiet hours use HH:MM in UTC.");
  return problems;
}

export function validateItem(input: {
  venue: string;
  productType: string;
  venueSymbol: string;
  baseAsset: string;
  quoteAsset: string;
}): string[] {
  const problems: string[] = [];
  if (!VENUE_OPTIONS.some((o) => o.value === input.venue))
    problems.push("Choose Binance, Bybit or OKX.");
  if (!PRODUCT_OPTIONS.some((o) => o.value === input.productType))
    problems.push("Choose spot or linear perpetual.");
  if (
    !SYMBOL_PATTERN.test(input.venueSymbol) ||
    input.venueSymbol.length < 2 ||
    input.venueSymbol.length > 40
  )
    problems.push("Enter the symbol exactly as the venue publishes it, in capitals.");
  if (!ASSET_PATTERN.test(input.baseAsset)) problems.push("Base asset: capitals and digits only.");
  if (!ASSET_PATTERN.test(input.quoteAsset))
    problems.push("Quote asset: capitals and digits only.");
  return problems;
}
