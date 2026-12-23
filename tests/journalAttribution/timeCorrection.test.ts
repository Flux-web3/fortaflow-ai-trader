import { describe, expect, test } from "bun:test";
import {
  timeCorrection,
  type RecordedTimes,
} from "../../src/lib/journalAttribution/timeCorrection";

const none: RecordedTimes = {
  enteredLocal: null,
  exitedLocal: null,
  timeZoneKind: null,
  timeZone: null,
  enteredOffsetSeconds: null,
  exitedOffsetSeconds: null,
};
const london: RecordedTimes = {
  ...none,
  enteredLocal: "2024-06-03 09:30:00",
  exitedLocal: "2024-06-03 11:00:00",
  timeZoneKind: "iana",
  timeZone: "Europe/London",
  enteredOffsetSeconds: 3600,
  exitedOffsetSeconds: 3600,
};
const ownOffset: RecordedTimes = { ...london, timeZoneKind: "source-offset", timeZone: null };
const zone = { kind: "iana" as const, zone: "Europe/London" };
const typed = (r: RecordedTimes, over = {}) => ({
  entered: r.enteredLocal ?? "",
  exited: r.exitedLocal ?? "",
  zone,
  ...over,
});

describe("timeCorrection", () => {
  test("a trade with no recorded time can be corrected without entering one", () => {
    expect(timeCorrection(none, typed(none, { zone: { kind: "iana", zone: "" } }))).toEqual({
      ok: true,
      patch: {},
    });
  });

  test("a first entry time on such a trade needs a valid zone, and is written with it", () => {
    const entered = "2024-06-03 09:30:00";
    expect(timeCorrection(none, typed(none, { entered }))).toEqual({
      ok: true,
      patch: {
        enteredLocal: entered,
        exitedLocal: null,
        timeZoneKind: "iana",
        timeZone: zone.zone,
      },
    });
    expect(
      timeCorrection(none, typed(none, { entered, zone: { kind: "iana", zone: "" } })),
    ).toEqual({ ok: false, field: "entry", problem: "zone-invalid" });
    expect(timeCorrection(none, typed(none, { exited: entered }))).toEqual({
      ok: false,
      field: "entry",
      problem: "missing",
    });
  });

  test("times that carried their own offset keep it: only the wall clock is written", () => {
    const blank = { kind: "iana" as const, zone: "" };
    expect(timeCorrection(ownOffset, typed(ownOffset, { zone: blank }))).toEqual({
      ok: true,
      patch: {},
    });
    expect(
      timeCorrection(ownOffset, typed(ownOffset, { entered: "2024-06-03 09:45:00", zone: blank })),
    ).toEqual({
      ok: true,
      patch: { enteredLocal: "2024-06-03 09:45:00", exitedLocal: "2024-06-03 11:00:00" },
    });
    expect(
      timeCorrection(ownOffset, typed(ownOffset, { entered: "3rd June", zone: blank })),
    ).toEqual({ ok: false, field: "entry", problem: "local-time-malformed" });
  });

  test("an exit typed where the file gave no exit offset is refused, not guessed", () => {
    const r = { ...ownOffset, exitedLocal: null, exitedOffsetSeconds: null };
    expect(timeCorrection(r, typed(r, { exited: "2024-06-03 11:00:00" }))).toEqual({
      ok: false,
      field: "exit",
      problem: "offset-invalid",
    });
  });

  test("a DST gap in the EXIT time is caught too", () => {
    expect(timeCorrection(london, typed(london, { exited: "2024-03-31 01:30:00" }))).toEqual({
      ok: false,
      field: "exit",
      problem: "local-time-nonexistent",
    });
  });

  test("a zone change alone is a time change", () => {
    expect(
      timeCorrection(london, typed(london, { zone: { kind: "utc", zone: "" } })),
    ).toMatchObject({ ok: true, patch: { timeZoneKind: "utc", timeZone: "UTC" } });
  });

  test("a recorded entry cannot be blanked; an import without an open time stays without", () => {
    expect(timeCorrection(london, typed(london, { entered: "" }))).toEqual({
      ok: false,
      field: "entry",
      problem: "missing",
    });
    const exitOnly = { ...london, enteredLocal: null, enteredOffsetSeconds: null };
    expect(
      timeCorrection(exitOnly, typed(exitOnly, { exited: "2024-06-03 11:30:00" })),
    ).toMatchObject({
      ok: true,
      patch: { enteredLocal: null, exitedLocal: "2024-06-03 11:30:00" },
    });
  });
});
