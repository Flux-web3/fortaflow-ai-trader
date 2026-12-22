/**
 * SPR-08 (FFB-015): wall-clock times and zones. The same method as the database's
 * journal_resolve_local_time (migration 0027 §3), so both DST cases are PROVED, not sampled:
 * these cases mirror tests/sql/journal_attribution.sql A1-A6 and E13.
 */
import { describe, expect, test } from "bun:test";
import {
  detectColumnDateOrder,
  formatOffset,
  isValidZone,
  offsetSecondsAt,
  parseFixedOffset,
  parseWallClockCell,
  resolveLocalTime,
} from "../../src/lib/journalAttribution/localTime";

const problem = (local: string, zone: string) => {
  const r = resolveLocalTime(local, "iana", zone);
  return r.ok ? r.instant : r.problem;
};

describe("resolveLocalTime: DST gaps and repeats are refused, never resolved silently", () => {
  test("Europe/London spring-forward gap (01:00-02:00 on 2024-03-31) does not exist", () => {
    expect(problem("2024-03-31 01:30", "Europe/London")).toBe("local-time-nonexistent");
    expect(problem("2024-03-31 01:00", "Europe/London")).toBe("local-time-nonexistent");
  });
  test("Europe/London fall-back hour (01:00-02:00 on 2024-10-27) is ambiguous", () => {
    expect(problem("2024-10-27 01:30", "Europe/London")).toBe("local-time-ambiguous");
    expect(problem("2024-10-27 01:00", "Europe/London")).toBe("local-time-ambiguous");
  });
  test("the instants either side of each transition resolve to one answer", () => {
    expect(problem("2024-03-31 00:59:59", "Europe/London")).toBe("2024-03-31T00:59:59.000Z");
    expect(problem("2024-03-31 02:00", "Europe/London")).toBe("2024-03-31T01:00:00.000Z");
    expect(problem("2024-10-27 00:59:59", "Europe/London")).toBe("2024-10-26T23:59:59.000Z");
    expect(problem("2024-10-27 02:00", "Europe/London")).toBe("2024-10-27T02:00:00.000Z");
  });
  test("New York, half-hour Lord Howe DST and a skipped calendar day (Apia)", () => {
    expect(problem("2024-03-10 02:30", "America/New_York")).toBe("local-time-nonexistent");
    expect(problem("2024-11-03 01:30", "America/New_York")).toBe("local-time-ambiguous");
    expect(problem("2024-10-06 02:15", "Australia/Lord_Howe")).toBe("local-time-nonexistent");
    expect(problem("2024-04-07 01:45", "Australia/Lord_Howe")).toBe("local-time-ambiguous");
    expect(problem("2011-12-30 10:00", "Pacific/Apia")).toBe("local-time-nonexistent");
  });
  test("a broker server zone in winter and summer", () => {
    expect(problem("2024-02-01 10:00", "Europe/Athens")).toBe("2024-02-01T08:00:00.000Z");
    expect(problem("2024-06-03 10:00", "Europe/Athens")).toBe("2024-06-03T07:00:00.000Z");
    expect(problem("2024-06-01 12:00", "Asia/Kolkata")).toBe("2024-06-01T06:30:00.000Z");
  });
  test("every hour of a DST year in Europe/London: exactly one gap hour and one repeated hour", () => {
    const counts = { ok: 0, gap: 0, repeat: 0 };
    for (let t = Date.UTC(2024, 0, 1); t < Date.UTC(2025, 0, 1); t += 3_600_000) {
      const local = new Date(t).toISOString().slice(0, 16).replace("T", " ");
      const r = resolveLocalTime(local, "iana", "Europe/London");
      if (r.ok) counts.ok += 1;
      else if (r.problem === "local-time-nonexistent") counts.gap += 1;
      else if (r.problem === "local-time-ambiguous") counts.repeat += 1;
      // A resolved instant always maps back to the same wall clock.
      if (r.ok) {
        const back =
          Date.parse(r.instant) + offsetSecondsAt("Europe/London", Date.parse(r.instant)) * 1000;
        expect(back).toBe(t);
      }
    }
    expect(counts).toEqual({ ok: 8784 - 2, gap: 1, repeat: 1 });
  });
});

describe("zones and offsets", () => {
  test("only Region/City IANA names; Etc/, abbreviations and POSIX strings are refused", () => {
    expect(isValidZone("Europe/London")).toBe(true);
    expect(isValidZone("America/Argentina/Buenos_Aires")).toBe(true);
    for (const bad of ["Etc/GMT+3", "EST", "UTC+3", "GMT", "Mars/Base", ""])
      expect(isValidZone(bad)).toBe(false);
    expect(problem("2024-06-01 12:00", "Etc/GMT+3")).toBe("zone-invalid");
  });
  test("fixed offsets keep their sign and stay within ±14:00", () => {
    expect(parseFixedOffset("+03:00")).toBe(10800);
    expect(parseFixedOffset("-14:00")).toBe(-50400);
    expect(parseFixedOffset("+14:01")).toBeUndefined();
    expect(parseFixedOffset("UTC+3")).toBeUndefined();
    expect(parseFixedOffset("+3:00")).toBeUndefined();
    const r = resolveLocalTime("2024-06-03 12:00", "fixed-offset", "+03:00");
    expect(r.ok && r.instant).toBe("2024-06-03T09:00:00.000Z");
  });
  test("utc requires the zone text UTC; source-offset requires a bounded offset", () => {
    expect(resolveLocalTime("2024-06-03 12:00", "utc", "UTC").ok).toBe(true);
    expect(resolveLocalTime("2024-06-03 12:00", "utc", "GMT").ok).toBe(false);
    const r = resolveLocalTime("2024-06-03 12:00", "source-offset", null, -18000);
    expect(r.ok && r.instant).toBe("2024-06-03T17:00:00.000Z");
    expect(resolveLocalTime("2024-06-03 12:00", "source-offset", null, 60000).ok).toBe(false);
    expect(resolveLocalTime("2024-06-03 12:00", "source-offset", null, null).ok).toBe(false);
  });
  test("out-of-range and malformed wall clocks", () => {
    expect(resolveLocalTime("1969-12-31 23:00", "utc", "UTC")).toEqual({
      ok: false,
      problem: "time-out-of-range",
    });
    expect(resolveLocalTime("2024-02-30 10:00", "utc", "UTC")).toEqual({
      ok: false,
      problem: "local-time-malformed",
    });
  });
  test("formatOffset", () => {
    expect(formatOffset(10800)).toBe("+03:00");
    expect(formatOffset(-2670)).toBe("-00:44:30");
  });
});

describe("CSV cells: nothing assumed", () => {
  test("date order is taken only from proof in the column", () => {
    expect(detectColumnDateOrder(["2024.03.01 10:00", "2024-03-02 11:00"])).toEqual({
      kind: "year-first",
    });
    expect(detectColumnDateOrder(["01/02/2024 10:00", "13/02/2024 10:00"])).toEqual({
      kind: "proved",
      order: "dmy",
      evidence: "13/02/2024 10:00",
    });
    expect(detectColumnDateOrder(["02/13/2024 10:00"])).toEqual({
      kind: "proved",
      order: "mdy",
      evidence: "02/13/2024 10:00",
    });
    expect(detectColumnDateOrder(["01/02/2024 10:00", "03/04/2024 10:00"])).toEqual({
      kind: "undetermined",
    });
    expect(detectColumnDateOrder(["13/02/2024 10:00", "02/13/2024 10:00"]).kind).toBe(
      "contradictory",
    );
  });
  test("declared order is applied strictly", () => {
    expect(parseWallClockCell("01.03.2024 10:05:07", "dmy")).toEqual({
      ok: true,
      local: "2024-03-01 10:05:07",
      offsetSeconds: null,
    });
    expect(parseWallClockCell("01.03.2024 10:05", "mdy")).toEqual({
      ok: true,
      local: "2024-01-03 10:05:00",
      offsetSeconds: null,
    });
    expect(parseWallClockCell("13/02/2024 10:00", "mdy").ok).toBe(false);
    expect(parseWallClockCell("01/02/2024 10:00", "year-first").ok).toBe(false);
  });
  test("two-digit years and date-only cells are refused, not guessed", () => {
    expect(parseWallClockCell("01.03.24 10:00", "dmy")).toEqual({
      ok: false,
      reason: '"01.03.24 10:00" has a two-digit year',
    });
    expect(parseWallClockCell("2024-03-01", "year-first")).toEqual({
      ok: false,
      reason: '"2024-03-01" has no time of day',
    });
  });
  test("an offset written in the cell is kept", () => {
    expect(parseWallClockCell("2024-03-01T10:00:00Z", "year-first")).toEqual({
      ok: true,
      local: "2024-03-01 10:00:00",
      offsetSeconds: 0,
    });
    expect(parseWallClockCell("2024-03-01 10:00 +02:00", "year-first")).toEqual({
      ok: true,
      local: "2024-03-01 10:00:00",
      offsetSeconds: 7200,
    });
    expect(parseWallClockCell("2024-03-01T10:00:00.123-0530", "year-first")).toEqual({
      ok: true,
      local: "2024-03-01 10:00:00.123",
      offsetSeconds: -19800,
    });
    expect(parseWallClockCell("2024-03-01 10:00 +15:00", "year-first").ok).toBe(false);
  });
  test("trailing text is not silently dropped", () => {
    expect(parseWallClockCell("2024-03-01 10:00 server", "year-first").ok).toBe(false);
  });
});
