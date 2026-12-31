import {
  isValidZone,
  resolveLocalTime,
  type DeclaredZoneKind,
  type ResolvedTime,
} from "@/lib/journalAttribution/localTime";

/** The zone the trader's own device is set to, if it is a Region/City name. */
export function browserZone(): string {
  try {
    const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    return isValidZone(zone) ? zone : "";
  } catch {
    return "";
  }
}

/** Region/City zones this browser knows, for the picker's suggestions. */
export function knownZones(): string[] {
  const intl = Intl as unknown as { supportedValuesOf?: (key: string) => string[] };
  try {
    return (intl.supportedValuesOf?.("timeZone") ?? []).filter(isValidZone);
  } catch {
    return [];
  }
}

export interface ZoneDeclaration {
  kind: DeclaredZoneKind;
  /** IANA name, a ±HH:MM offset, or "UTC". */
  zone: string;
}

/** The `<input type="datetime-local">` value (2024-06-03T09:30[:15]) as the stored text. */
export function inputToLocal(value: string): string {
  if (value === "") return "";
  const text = value.replace("T", " ");
  return text.length === 16 ? `${text}:00` : text;
}

export function localToInput(value: string | null): string {
  return value ? value.replace(" ", "T").slice(0, 19) : "";
}

export function resolveDeclared(local: string, zone: ZoneDeclaration): ResolvedTime | undefined {
  if (local === "") return undefined;
  return resolveLocalTime(local, zone.kind, zone.kind === "utc" ? "UTC" : zone.zone);
}
