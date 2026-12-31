import {
  resolveLocalTime,
  type DeclaredZoneKind,
  type TimeProblem,
  type TimeZoneKind,
} from "./localTime";

/** What a trade has on record about its times (EntryAttribution satisfies this). */
export interface RecordedTimes {
  enteredLocal: string | null;
  exitedLocal: string | null;
  timeZoneKind: TimeZoneKind | null;
  timeZone: string | null;
  enteredOffsetSeconds: number | null;
  exitedOffsetSeconds: number | null;
}

export interface TimePatch {
  enteredLocal?: string | null;
  exitedLocal?: string | null;
  timeZoneKind?: DeclaredZoneKind;
  timeZone?: string;
}

export type TimeCorrection =
  | { ok: true; patch: TimePatch }
  | { ok: false; field: "entry" | "exit"; problem: TimeProblem | "missing" };

/**
 * The time columns a correction should write, or why the typed times cannot be saved.
 *
 *  - Nothing recorded and nothing typed: no time change, so the trade's other fields can
 *    be corrected without inventing an entry time.
 *  - Times that carried their own UTC offset keep it: only the wall clock changes, and no
 *    zone is asked for.
 *  - A recorded entry time cannot be blanked. An import that only had a close time may
 *    stay without one.
 */
export function timeCorrection(
  recorded: RecordedTimes,
  typed: { entered: string; exited: string; zone: { kind: DeclaredZoneKind; zone: string } },
): TimeCorrection {
  const { entered, exited } = typed;
  const textChanged =
    entered !== (recorded.enteredLocal ?? "") || exited !== (recorded.exitedLocal ?? "");
  const own = recorded.timeZoneKind === "source-offset";
  const zone = typed.zone.kind === "utc" ? "UTC" : typed.zone.zone;
  const anyTime = entered !== "" || exited !== "";
  const zoneChanged =
    !own &&
    anyTime &&
    (typed.zone.kind !== recorded.timeZoneKind || zone !== (recorded.timeZone ?? ""));
  if (!textChanged && !zoneChanged) return { ok: true, patch: {} };

  const exitOnly = recorded.enteredLocal === null && recorded.exitedLocal !== null;
  if (entered === "" && !(exitOnly && exited !== "")) {
    return { ok: false, field: "entry", problem: "missing" };
  }
  for (const [field, text, offset] of [
    ["entry", entered, recorded.enteredOffsetSeconds],
    ["exit", exited, recorded.exitedOffsetSeconds],
  ] as const) {
    if (text === "") continue;
    const resolved = own
      ? resolveLocalTime(text, "source-offset", null, offset)
      : resolveLocalTime(text, typed.zone.kind, zone);
    if (!resolved.ok) return { ok: false, field, problem: resolved.problem };
  }
  return {
    ok: true,
    patch: {
      enteredLocal: entered === "" ? null : entered,
      exitedLocal: exited === "" ? null : exited,
      ...(own ? {} : { timeZoneKind: typed.zone.kind, timeZone: zone }),
    },
  };
}
