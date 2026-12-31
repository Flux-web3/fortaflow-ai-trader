import { Field } from "@/components/ui/form-section";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { ATTRIBUTION_PROBLEM_TEXT, attributionProblem } from "@/lib/journalAttribution/attribution";
import type { StrategyVersion } from "@/lib/types";

const NONE = "__none__";

/**
 * The exact strategy version a trade was taken under. Only versions the trader confirmed
 * at or before the entry instant can be picked; the others are listed, disabled, with the
 * reason. The database checks the same rule again on save.
 */
export function VersionPicker({
  versions,
  enteredAt,
  value,
  onChange,
  disabledReason,
}: {
  versions: StrategyVersion[];
  /** The entry's UTC instant, or null when no valid entry time is set yet. */
  enteredAt: string | null;
  value: string;
  onChange: (versionId: string) => void;
  /** Shown instead of the list, e.g. "Pick a strategy first". */
  disabledReason?: string | undefined;
}) {
  const rows = versions
    .filter((v) => v.id)
    .map((v) => ({ version: v, problem: attributionProblem(v, enteredAt) }));
  const eligible = rows.filter((r) => !r.problem).length;
  const hint = disabledReason
    ? disabledReason
    : !enteredAt
      ? ATTRIBUTION_PROBLEM_TEXT["no-entry-time"]
      : eligible === 0
        ? "No version of this strategy was confirmed before this trade's entry time."
        : "Only versions you confirmed at or before the entry time can be chosen.";
  return (
    <Field label="Strategy version" htmlFor="strategy-version" hint={hint}>
      <Select
        value={value === "" ? NONE : value}
        onValueChange={(next) => onChange(next === NONE ? "" : next)}
        disabled={Boolean(disabledReason)}
      >
        <SelectTrigger id="strategy-version" data-testid="strategy-version">
          <SelectValue placeholder="Not attributed" />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value={NONE}>Not attributed</SelectItem>
          {rows.map(({ version, problem }) => (
            <SelectItem key={version.id} value={version.id!} disabled={Boolean(problem)}>
              v{version.version}
              {version.confirmation
                ? ` · confirmed ${version.confirmation.confirmedAt.slice(0, 16).replace("T", " ")} UTC`
                : " · not confirmed"}
              {problem && problem !== "version-not-confirmed"
                ? ` · ${ATTRIBUTION_PROBLEM_TEXT[problem]}`
                : ""}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </Field>
  );
}
