import { useMemo } from "react";
import { Field } from "@/components/ui/form-section";
import { Input } from "@/components/ui/input";
import { Segmented } from "@/components/ui/segmented";
import {
  TIME_PROBLEM_TEXT,
  formatOffset,
  isValidZone,
  type DeclaredZoneKind,
  type ResolvedTime,
} from "@/lib/journalAttribution/localTime";
import {
  browserZone,
  inputToLocal,
  knownZones,
  localToInput,
  resolveDeclared,
  type ZoneDeclaration,
} from "./timeInput";

/** One line under a time field: the UTC instant it resolves to, or why it does not. */
export function ResolvedLine({
  resolved,
  testId,
}: {
  resolved: ResolvedTime | undefined;
  testId: string;
}) {
  if (!resolved) return null;
  return resolved.ok ? (
    <span data-testid={testId} className="data-mono type-meta text-on-surface-variant">
      = {resolved.instant.slice(0, 19).replace("T", " ")} UTC (UTC
      {formatOffset(resolved.offsetSeconds)})
    </span>
  ) : (
    <span data-testid={testId} role="alert" className="type-meta text-destructive">
      This time {TIME_PROBLEM_TEXT[resolved.problem]}
    </span>
  );
}

/** Zone kind + zone. Nothing is assumed: an IANA zone is pre-filled only from this device. */
export function ZoneFields({
  value,
  onChange,
  idPrefix,
}: {
  value: ZoneDeclaration;
  onChange: (next: ZoneDeclaration) => void;
  idPrefix: string;
}) {
  const zones = useMemo(knownZones, []);
  const zoneError =
    value.kind === "iana" && value.zone !== "" && !isValidZone(value.zone)
      ? "Use a Region/City zone name, such as Europe/London. Abbreviations (EST) and Etc/ zones are not accepted."
      : value.kind === "fixed-offset" &&
          value.zone !== "" &&
          !/^[+-](0\d|1[0-4]):[0-5]\d$/.test(value.zone)
        ? "Write the offset as +HH:MM or -HH:MM, for example +03:00."
        : undefined;
  return (
    <div className="grid gap-5 md:grid-cols-2">
      <Field label="Times are in" labelId={`${idPrefix}-zone-kind`}>
        <Segmented
          labelledBy={`${idPrefix}-zone-kind`}
          fullWidth
          value={value.kind}
          onChange={(kind: DeclaredZoneKind) =>
            onChange({ kind, zone: kind === "utc" ? "UTC" : kind === "iana" ? browserZone() : "" })
          }
          options={[
            { value: "iana", label: "A time zone" },
            { value: "fixed-offset", label: "Fixed offset" },
            { value: "utc", label: "UTC" },
          ]}
        />
      </Field>
      {value.kind === "utc" ? null : (
        <Field
          label={value.kind === "iana" ? "Time zone" : "UTC offset"}
          htmlFor={`${idPrefix}-zone`}
          required
          hint={
            zoneError ??
            (value.kind === "iana"
              ? "Daylight saving is applied from the zone's rules. A broker's server time is often Europe/Athens or Europe/Helsinki; check yours."
              : "The same offset all year, with no daylight saving.")
          }
        >
          <Input
            id={`${idPrefix}-zone`}
            list={value.kind === "iana" ? `${idPrefix}-zone-list` : undefined}
            value={value.zone}
            aria-invalid={zoneError ? true : undefined}
            placeholder={value.kind === "iana" ? "Europe/London" : "+03:00"}
            onChange={(e) => onChange({ ...value, zone: e.target.value.trim() })}
            className="data-mono"
          />
          {value.kind === "iana" ? (
            <datalist id={`${idPrefix}-zone-list`}>
              {zones.map((z) => (
                <option key={z} value={z} />
              ))}
            </datalist>
          ) : null}
        </Field>
      )}
    </div>
  );
}

/** Entry and exit wall-clock times, each with its resolved UTC instant shown live. */
export function TradeTimeFields({
  entered,
  exited,
  zone,
  onEntered,
  onExited,
  onZone,
}: {
  entered: string;
  exited: string;
  zone: ZoneDeclaration;
  onEntered: (local: string) => void;
  onExited: (local: string) => void;
  onZone: (zone: ZoneDeclaration) => void;
}) {
  const enteredResolved = resolveDeclared(entered, zone);
  const exitedResolved = resolveDeclared(exited, zone);
  const order =
    enteredResolved?.ok &&
    exitedResolved?.ok &&
    Date.parse(exitedResolved.instant) < Date.parse(enteredResolved.instant)
      ? "The exit is before the entry."
      : undefined;
  return (
    <div className="grid gap-5">
      <div className="grid gap-5 md:grid-cols-2">
        <Field
          label="Entry time"
          htmlFor="entered-local"
          required
          hint={<ResolvedLine resolved={enteredResolved} testId="entered-resolved" />}
        >
          <Input
            id="entered-local"
            type="datetime-local"
            step={1}
            value={localToInput(entered)}
            aria-required
            onChange={(e) => onEntered(inputToLocal(e.target.value))}
            className="data-mono"
          />
        </Field>
        <Field
          label="Exit time"
          htmlFor="exited-local"
          hint={
            order ? (
              <span role="alert" className="type-meta text-destructive">
                {order}
              </span>
            ) : (
              <ResolvedLine resolved={exitedResolved} testId="exited-resolved" />
            )
          }
        >
          <Input
            id="exited-local"
            type="datetime-local"
            step={1}
            value={localToInput(exited)}
            onChange={(e) => onExited(inputToLocal(e.target.value))}
            className="data-mono"
          />
        </Field>
      </div>
      <ZoneFields value={zone} onChange={onZone} idPrefix="trade" />
    </div>
  );
}
