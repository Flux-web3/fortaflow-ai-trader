/**
 * SPR-08 (FFB-015): trade times are wall-clock values plus an explicit zone, never a
 * naive timestamp read as UTC.
 *
 * The DATABASE is authoritative: journal_entries_guard and import_journal_batch derive the
 * stored UTC instants from the wall-clock text and the zone with Postgres's own tzdata
 * (migration 0027 §3). This module runs the same method in the browser with the browser's
 * tzdata (ICU), so the trader sees a gap or a repeated hour before saving. If the two
 * tzdata releases ever disagree, the database's answer is the one stored and shown.
 *
 * THE METHOD (identical to public.journal_resolve_local_time; proves both DST cases):
 *   An instant t has local time L in zone Z iff t = L - off(t). Offsets are within ±14 h,
 *   so t lies within ±14 h of L read as UTC. In the database's tzdata (2026f, measured over
 *   1900-2100, docs/journal/attribution.md §Time method) no zone keeps an offset for less
 *   than ~7 days, so ±24 h around L contains at most one offset change and the offsets
 *   that can apply are exactly off(L - 24 h) and off(L + 24 h). Each gives one candidate,
 *   kept only if it maps back to L. Two distinct survivors: the time occurs twice
 *   (ambiguous). None: it is skipped (nonexistent). If off(L) equals neither neighbour the
 *   premise does not hold there and the time is refused ("zone-rules-unstable").
 *
 * No imports with the "@/" alias: this module is type-checked and unit-tested directly.
 */

export type TimeZoneKind = "iana" | "fixed-offset" | "utc" | "source-offset";
/** The zones a trader can DECLARE. "source-offset" comes only from a CSV cell. */
export type DeclaredZoneKind = Exclude<TimeZoneKind, "source-offset">;

export type TimeProblem =
  | "time-out-of-range"
  | "zone-invalid"
  | "offset-invalid"
  | "zone-rules-unstable"
  | "local-time-ambiguous"
  | "local-time-nonexistent"
  | "zone-kind-invalid"
  | "local-time-malformed";

export type ResolvedTime =
  | { ok: true; instant: string; offsetSeconds: number }
  | { ok: false; problem: TimeProblem };

const MAX_OFFSET_SECONDS = 14 * 3600;
const DAY_MS = 86_400_000;
const MIN_LOCAL_MS = Date.UTC(1970, 0, 1);
const MAX_LOCAL_MS = Date.UTC(2100, 0, 1);

/** Plain-language reason for each problem code, for the form and the import preview. */
export const TIME_PROBLEM_TEXT: Record<TimeProblem, string> = {
  "time-out-of-range": "is outside 1970-2099.",
  "zone-invalid": "has a time zone FortaFlow does not recognise.",
  "offset-invalid": "has a UTC offset outside ±14:00.",
  "zone-rules-unstable":
    "falls where this zone changed its offset twice within two days, so it cannot be read safely. Enter it with an explicit UTC offset.",
  "local-time-ambiguous":
    "happens twice in this zone (the clocks went back an hour), so it could be either. Enter it with an explicit UTC offset.",
  "local-time-nonexistent":
    "never happened in this zone (the clocks skipped forward an hour). Check the time or the zone.",
  "zone-kind-invalid": "has no time zone declared.",
  "local-time-malformed": "is not a date and time FortaFlow can read.",
};

/* ------------------------------------------------------------------ */
/* zones and offsets                                                  */
/* ------------------------------------------------------------------ */

const IANA_PATTERN = /^[A-Za-z]+(\/[A-Za-z0-9_+-]+)+$/;
const formatters = new Map<string, Intl.DateTimeFormat>();

function formatterFor(zone: string): Intl.DateTimeFormat {
  let formatter = formatters.get(zone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat("en-US", {
      timeZone: zone,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
    formatters.set(zone, formatter);
  }
  return formatter;
}

/**
 * Region/City IANA names only, as the database accepts them. Etc/ zones are refused
 * because their signs are inverted (Etc/GMT+3 is UTC-3); abbreviations ("EST") and POSIX
 * strings ("UTC+3") are refused by the pattern.
 */
export function isValidZone(zone: string): boolean {
  if (!IANA_PATTERN.test(zone) || zone.startsWith("Etc/")) return false;
  try {
    formatterFor(zone);
    return true;
  } catch {
    return false;
  }
}

/** '+HH:MM' / '-HH:MM' within ±14:00 -> seconds east of UTC; otherwise undefined. */
export function parseFixedOffset(text: string): number | undefined {
  const match = /^([+-])(0\d|1[0-4]):([0-5]\d)$/.exec(text);
  if (!match) return undefined;
  const minutes = Number(match[2]) * 60 + Number(match[3]);
  if (minutes > 14 * 60) return undefined;
  return (match[1] === "-" ? -1 : 1) * minutes * 60;
}

/** Seconds east of UTC in force in `zone` at `epochMs`. */
export function offsetSecondsAt(zone: string, epochMs: number): number {
  const parts = formatterFor(zone).formatToParts(new Date(epochMs));
  const value = (type: Intl.DateTimeFormatPartTypes) =>
    Number(parts.find((part) => part.type === type)?.value);
  const localAsUtc = Date.UTC(
    value("year"),
    value("month") - 1,
    value("day"),
    value("hour"),
    value("minute"),
    value("second"),
  );
  return Math.round((localAsUtc - Math.floor(epochMs / 1000) * 1000) / 1000);
}

/* ------------------------------------------------------------------ */
/* wall-clock text                                                    */
/* ------------------------------------------------------------------ */

const LOCAL_TEXT = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,6}))?)?$/;

/**
 * 'YYYY-MM-DD HH:MM[:SS[.ffffff]]' -> milliseconds of that wall-clock time read as if UTC,
 * or undefined when it is not a real calendar date and time.
 */
export function localTextToMs(text: string): number | undefined {
  const match = LOCAL_TEXT.exec(text.trim());
  if (!match) return undefined;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = match[6] === undefined ? 0 : Number(match[6]);
  const ms = match[7] === undefined ? 0 : Number(match[7].padEnd(6, "0").slice(0, 3));
  if (month < 1 || month > 12 || hour > 23 || minute > 59 || second > 59) return undefined;
  const at = Date.UTC(year, month - 1, day, hour, minute, second, ms);
  const check = new Date(at);
  if (check.getUTCMonth() !== month - 1 || check.getUTCDate() !== day) return undefined;
  return at;
}

/** Wall-clock milliseconds (read as UTC) back to 'YYYY-MM-DD HH:MM:SS'. */
export function msToLocalText(ms: number): string {
  return new Date(ms).toISOString().slice(0, 19).replace("T", " ");
}

/**
 * Resolves one wall-clock time to a UTC instant, exactly as the database does.
 * `sourceOffsetSeconds` is used only for kind "source-offset".
 */
export function resolveLocalTime(
  localText: string,
  kind: TimeZoneKind,
  zone: string | null,
  sourceOffsetSeconds?: number | null,
): ResolvedTime {
  const lu = localTextToMs(localText);
  if (lu === undefined) return { ok: false, problem: "local-time-malformed" };
  if (lu < MIN_LOCAL_MS || lu >= MAX_LOCAL_MS) return { ok: false, problem: "time-out-of-range" };
  const at = (ms: number, offsetSeconds: number): ResolvedTime => ({
    ok: true,
    instant: new Date(ms).toISOString(),
    offsetSeconds,
  });

  switch (kind) {
    case "utc":
      return zone === "UTC" ? at(lu, 0) : { ok: false, problem: "zone-invalid" };
    case "fixed-offset": {
      const seconds = zone === null ? undefined : parseFixedOffset(zone);
      return seconds === undefined
        ? { ok: false, problem: "zone-invalid" }
        : at(lu - seconds * 1000, seconds);
    }
    case "source-offset": {
      if (
        sourceOffsetSeconds === null ||
        sourceOffsetSeconds === undefined ||
        !Number.isInteger(sourceOffsetSeconds) ||
        Math.abs(sourceOffsetSeconds) > MAX_OFFSET_SECONDS
      ) {
        return { ok: false, problem: "offset-invalid" };
      }
      return at(lu - sourceOffsetSeconds * 1000, sourceOffsetSeconds);
    }
    case "iana": {
      if (zone === null || !isValidZone(zone)) return { ok: false, problem: "zone-invalid" };
      const before = offsetSecondsAt(zone, lu - DAY_MS);
      const after = offsetSecondsAt(zone, lu + DAY_MS);
      const atL = offsetSecondsAt(zone, lu);
      if (atL !== before && atL !== after) return { ok: false, problem: "zone-rules-unstable" };
      const c1 = lu - before * 1000;
      const c2 = lu - after * 1000;
      const ok1 = c1 + offsetSecondsAt(zone, c1) * 1000 === lu;
      const ok2 = c2 + offsetSecondsAt(zone, c2) * 1000 === lu;
      if (ok1 && ok2 && c1 !== c2) return { ok: false, problem: "local-time-ambiguous" };
      if (!ok1 && !ok2) return { ok: false, problem: "local-time-nonexistent" };
      return ok1 ? at(c1, before) : at(c2, after);
    }
    default:
      return { ok: false, problem: "zone-kind-invalid" };
  }
}

/** "+03:00" for 10800; "-00:44:30" keeps seconds when a historical offset had them. */
export function formatOffset(seconds: number): string {
  const sign = seconds < 0 ? "-" : "+";
  const abs = Math.abs(seconds);
  const hh = String(Math.floor(abs / 3600)).padStart(2, "0");
  const mm = String(Math.floor((abs % 3600) / 60)).padStart(2, "0");
  const ss = abs % 60;
  return `${sign}${hh}:${mm}${ss ? `:${String(ss).padStart(2, "0")}` : ""}`;
}

/** Text a trader reads for a declared zone. */
export function describeZone(kind: TimeZoneKind, zone: string | null): string {
  switch (kind) {
    case "utc":
      return "UTC";
    case "fixed-offset":
      return `UTC${zone ?? ""}`;
    case "iana":
      return zone ?? "";
    case "source-offset":
      return "offset written in the file";
  }
}

/* ------------------------------------------------------------------ */
/* CSV cells                                                          */
/* ------------------------------------------------------------------ */

export type CsvDateOrder = "dmy" | "mdy" | "year-first";

/** What a time column says about its own date order. */
export type ColumnDateOrder =
  | { kind: "year-first" }
  | { kind: "proved"; order: "dmy" | "mdy"; evidence: string }
  | { kind: "undetermined" }
  | { kind: "contradictory"; dayFirst: string; monthFirst: string };

const YEAR_FIRST = /^(\d{4})[.\-/](\d{1,2})[.\-/](\d{1,2})/;
const YEAR_LAST = /^(\d{1,2})[.\-/](\d{1,2})[.\-/](\d{2,4})/;

/**
 * Settles a time column's date order only from proof: a value above 12 in one position.
 * Without proof the trader must declare it; there is no default.
 */
export function detectColumnDateOrder(values: string[]): ColumnDateOrder {
  let dayFirst: string | undefined;
  let monthFirst: string | undefined;
  let sawYearLast = false;
  for (const raw of values) {
    const value = raw.trim();
    if (value === "" || YEAR_FIRST.test(value)) continue;
    const match = YEAR_LAST.exec(value);
    if (!match) continue;
    sawYearLast = true;
    if (Number(match[1]) > 12) dayFirst ??= value;
    if (Number(match[2]) > 12) monthFirst ??= value;
  }
  if (!sawYearLast) return { kind: "year-first" };
  if (dayFirst && monthFirst) return { kind: "contradictory", dayFirst, monthFirst };
  if (dayFirst) return { kind: "proved", order: "dmy", evidence: dayFirst };
  if (monthFirst) return { kind: "proved", order: "mdy", evidence: monthFirst };
  return { kind: "undetermined" };
}

export type WallClockCell =
  | { ok: true; local: string; offsetSeconds: number | null }
  | { ok: false; reason: string };

const CELL = new RegExp(
  "^(?:(\\d{4})[.\\-/](\\d{1,2})[.\\-/](\\d{1,2})|(\\d{1,2})[.\\-/](\\d{1,2})[.\\-/](\\d{2,4}))" +
    "(?:[T\\s]+(\\d{1,2}):(\\d{2})(?::(\\d{2})(?:[.,](\\d{1,6}))?)?)?" +
    "\\s*(Z|UTC|GMT|[+-]\\d{2}(?::?\\d{2})?)?$",
  "i",
);

/**
 * Reads one CSV time cell strictly: the whole cell must be a date with a time of day,
 * optionally followed by an explicit UTC offset. Nothing is assumed:
 *   - day/month order comes from `order` (declared or proved for the whole column);
 *   - a two-digit year is refused rather than placed in a century;
 *   - a date without a time of day is refused rather than read as midnight;
 *   - an offset in the cell is kept and overrides the declared zone for that row.
 */
export function parseWallClockCell(raw: string, order: CsvDateOrder): WallClockCell {
  const text = raw.trim();
  if (text === "") return { ok: false, reason: "empty" };
  const match = CELL.exec(text);
  if (!match) return { ok: false, reason: `"${text}" is not a date and time` };

  let year: number;
  let month: number;
  let day: number;
  if (match[1] !== undefined) {
    year = Number(match[1]);
    month = Number(match[2]);
    day = Number(match[3]);
  } else {
    if (match[6]!.length !== 4) return { ok: false, reason: `"${text}" has a two-digit year` };
    if (order === "year-first") {
      return { ok: false, reason: `"${text}" is not year-first like the rest of the column` };
    }
    const first = Number(match[4]);
    const second = Number(match[5]);
    year = Number(match[6]);
    [day, month] = order === "dmy" ? [first, second] : [second, first];
  }
  if (match[7] === undefined) return { ok: false, reason: `"${text}" has no time of day` };

  const pad = (n: number, width = 2) => String(n).padStart(width, "0");
  const fraction = match[10] === undefined ? "" : `.${match[10]}`;
  const local =
    `${pad(year, 4)}-${pad(month)}-${pad(day)} ` +
    `${pad(Number(match[7]))}:${match[8]}:${match[9] ?? "00"}${fraction}`;
  if (localTextToMs(local) === undefined) {
    return { ok: false, reason: `"${text}" is not a real date and time` };
  }

  const zoneText = match[11];
  let offsetSeconds: number | null = null;
  if (zoneText !== undefined) {
    const upper = zoneText.toUpperCase();
    if (upper === "Z" || upper === "UTC" || upper === "GMT") {
      offsetSeconds = 0;
    } else {
      const digits = zoneText.slice(1).replace(":", "");
      const hours = Number(digits.slice(0, 2));
      const minutes = digits.length > 2 ? Number(digits.slice(2, 4)) : 0;
      if (minutes > 59 || hours * 60 + minutes > 14 * 60) {
        return { ok: false, reason: `"${text}" has an offset outside ±14:00` };
      }
      offsetSeconds = (zoneText.startsWith("-") ? -1 : 1) * (hours * 3600 + minutes * 60);
    }
  }
  return { ok: true, local, offsetSeconds };
}
