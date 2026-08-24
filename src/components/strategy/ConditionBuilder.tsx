import { useId } from "react";
import { ChevronDown, ChevronUp, Plus, Trash2 } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectLabel,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import {
  buildCondition,
  defaultSelection,
  findIndicator,
  findValue,
  indicatorGroups,
  operatorsFor,
  OPERATOR_LABELS,
  parseSelection,
  reconcileSelection,
  SHAPE_HINTS,
  valuesFor,
  type BuilderField,
  type BuilderIndicator,
  type BuilderSelection,
  type BuilderValue,
} from "@/lib/strategy/builderVocabulary";
import { cn } from "@/lib/utils";
import type { ConditionOperator, StrategyCondition } from "@/lib/types";

/**
 * `src/components/strategy/ConditionBuilder.tsx` — the conditions, edited by hand.
 *
 * Up to now a strategy could only be written as prose, parsed by the model, and read
 * back through `LogicTree`. So the one thing a trader could not do was the ordinary
 * thing: change one rule. A 50 that should have been a 200 meant rewriting the
 * description, re-parsing the whole strategy, and hoping the other eight conditions came
 * back the way they were.
 *
 * Nothing here spells a condition. Every subject, operator and right-hand value comes
 * out of `@/lib/strategy/builderVocabulary`, because `compileRules` does not throw on a
 * rule it cannot read — it files it under `skipped` and backtests the rest. An indicator
 * name typed into this component rather than taken from the catalog would therefore look
 * completely fine on screen and quietly produce a win rate for four rules under the name
 * of five. The catalog is enumerable and its own test compiles every condition it can
 * emit; a string invented here would sit outside that proof. If something feels missing,
 * the catalog is the file to change.
 *
 * Conditions the catalog cannot spell still render, as text, untouched. They come from
 * the parser, which says things the builder does not, and the alternative to showing
 * them read-only is a select that silently snaps a trader's rule to the nearest one it
 * happens to know.
 */

/** Stable for the lifetime of the module — the catalog is data and never changes shape. */
const INDICATOR_GROUPS = indicatorGroups();

/**
 * Re-assert the join invariant across the whole list after any write.
 *
 * `compileRules` opens a new OR-group on every `"OR"` and treats the first row as opening
 * one regardless, so the joins are structure, not decoration. A stray `"IF"` left mid-list
 * by a delete, or an `"AND"` left in front after a reorder, silently regroups the rules —
 * the screen still shows five conditions and the engine now tests a different strategy.
 * Cheaper to enforce on every commit than to reason about per operation.
 */
function normaliseJoins(list: StrategyCondition[]): StrategyCondition[] {
  return list.map((condition, index) => {
    const join = index === 0 ? "IF" : condition.join === "OR" ? "OR" : "AND";
    return condition.join === join ? condition : { ...condition, join };
  });
}

interface ResolvedRow {
  selection: BuilderSelection;
  indicator: BuilderIndicator;
  value: BuilderValue;
}

/**
 * The catalog entries behind a stored condition, or null when it was not written by the
 * builder. Null is the AI parser's wording and is a normal, permanent state for a row —
 * not an error to recover from.
 */
function resolveRow(condition: StrategyCondition): ResolvedRow | null {
  const selection = parseSelection(condition);
  if (!selection) return null;
  const indicator = findIndicator(selection.indicatorId);
  if (!indicator) return null;
  const value = findValue(indicator, selection.valueId);
  if (!value) return null;
  return { selection, indicator, value };
}

/** One number in a selection: a fixed list where the catalog fixes it, a box where it does not. */
function FieldControl({
  field,
  value,
  onValueChange,
}: {
  field: BuilderField;
  value: number;
  onValueChange: (next: number) => void;
}) {
  const id = useId();
  return (
    <div className="flex flex-col gap-1">
      <Label htmlFor={id} className="label-caps text-on-surface-variant">
        {field.label}
      </Label>
      {field.free ? (
        <div className="flex items-center gap-1">
          <Input
            id={id}
            type="number"
            inputMode="decimal"
            className="data-mono h-9 w-[84px]"
            min={field.min}
            max={field.max}
            step={field.step}
            value={String(value)}
            onChange={(event) => {
              const parsed = Number(event.target.value);
              // An emptied box parses as 0, not NaN, and 0 is in range for the level and
              // band fields — so a trader clearing the input to retype it would have the
              // rule rewritten to zero before the first digit landed. Hold the old number
              // instead; the next keystroke replaces it.
              if (event.target.value === "" || Number.isNaN(parsed)) return;
              onValueChange(parsed);
            }}
          />
          {field.presets.map((preset) => (
            <Button
              key={preset}
              type="button"
              variant={preset === value ? "secondary" : "ghost"}
              size="sm"
              className="data-mono h-6 px-1.5 text-[11px]"
              aria-label={`${field.label} ${preset}`}
              aria-pressed={preset === value}
              onClick={() => onValueChange(preset)}
            >
              {preset}
            </Button>
          ))}
        </div>
      ) : (
        // Radix carries values as strings only, so every number crosses the boundary
        // stringified and comes back through `Number`.
        <Select value={String(value)} onValueChange={(next) => onValueChange(Number(next))}>
          <SelectTrigger id={id} className="data-mono w-[92px]">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {field.presets.map((preset) => (
              <SelectItem key={preset} value={String(preset)} className="data-mono">
                {preset}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      )}
    </div>
  );
}

/** The editable form of a row: indicator, its numbers, the operator, the value, its numbers. */
function RowControls({
  row,
  onSelectionChange,
}: {
  row: ResolvedRow;
  onSelectionChange: (next: BuilderSelection) => void;
}) {
  const { selection, indicator, value } = row;
  const ids = useId();

  return (
    <>
      <div className="flex flex-col gap-1">
        <Label htmlFor={`${ids}-indicator`} className="label-caps text-on-surface-variant">
          Indicator
        </Label>
        <Select
          value={indicator.id}
          onValueChange={(next) => onSelectionChange({ ...selection, indicatorId: next })}
        >
          <SelectTrigger id={`${ids}-indicator`} className="w-[200px]">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {INDICATOR_GROUPS.map((group) => (
              <SelectGroup key={group.group}>
                <SelectLabel className="label-caps text-on-surface-variant">
                  {group.group}
                </SelectLabel>
                {group.indicators.map((entry) => (
                  <SelectItem key={entry.id} value={entry.id}>
                    {entry.label}
                  </SelectItem>
                ))}
              </SelectGroup>
            ))}
          </SelectContent>
        </Select>
      </div>

      {indicator.fields.map((field) => (
        <FieldControl
          key={field.key}
          field={field}
          value={selection.params[field.key] ?? field.defaultValue}
          onValueChange={(next) =>
            onSelectionChange({
              ...selection,
              params: { ...selection.params, [field.key]: next },
            })
          }
        />
      ))}

      <div className="flex flex-col gap-1">
        <Label htmlFor={`${ids}-operator`} className="label-caps text-on-surface-variant">
          Condition
        </Label>
        <Select
          value={selection.operator}
          // The cast is safe without a guard because every change is reconciled: an
          // operator the new indicator cannot complete falls back to one it can.
          onValueChange={(next) =>
            onSelectionChange({ ...selection, operator: next as ConditionOperator })
          }
        >
          <SelectTrigger id={`${ids}-operator`} className="w-[160px]">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {operatorsFor(indicator).map((operator) => (
              <SelectItem key={operator} value={operator}>
                {OPERATOR_LABELS[operator]}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>

      <div className="flex flex-col gap-1">
        <Label htmlFor={`${ids}-value`} className="label-caps text-on-surface-variant">
          Compared with
        </Label>
        <Select
          value={value.id}
          onValueChange={(next) => onSelectionChange({ ...selection, valueId: next })}
        >
          <SelectTrigger id={`${ids}-value`} className="w-[180px]">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {valuesFor(indicator, selection.operator).map((entry) => (
              <SelectItem key={entry.id} value={entry.id}>
                {entry.label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>

      {value.fields.map((field) => (
        <FieldControl
          key={field.key}
          field={field}
          value={selection.valueParams[field.key] ?? field.defaultValue}
          onValueChange={(next) =>
            onSelectionChange({
              ...selection,
              valueParams: { ...selection.valueParams, [field.key]: next },
            })
          }
        />
      ))}
    </>
  );
}

/** Controlled visual builder for a strategy's conditions — one row per rule. */
export function ConditionBuilder({
  conditions,
  onChange,
  label,
  className,
}: {
  conditions: StrategyCondition[];
  onChange: (conditions: StrategyCondition[]) => void;
  label?: string;
  className?: string;
}) {
  // Normalising on the way out rather than on the way in is what lets a list that arrived
  // from the parser with its joins already wrong be repaired by the first edit, without
  // this component firing a change nobody asked for on mount.
  function commit(next: StrategyCondition[]) {
    onChange(normaliseJoins(next));
  }

  function replaceAt(index: number, next: StrategyCondition) {
    commit(conditions.map((condition, position) => (position === index ? next : condition)));
  }

  function addCondition() {
    const built = buildCondition(
      defaultSelection(conditions.length === 0 ? "IF" : "AND"),
      crypto.randomUUID(),
    );
    if (!built) return;
    commit([...conditions, built]);
  }

  function applySelection(index: number, draft: BuilderSelection) {
    const previous = conditions[index];
    if (!previous) return;
    const built = buildCondition(reconcileSelection(draft), previous.id);
    if (!built) return;
    // The note is an annotation about the rule, not part of its spelling, so re-picking a
    // period does not invalidate it. Spread rather than `note: undefined` —
    // exactOptionalPropertyTypes treats the two as different types.
    replaceAt(index, { ...built, ...(previous.note ? { note: previous.note } : {}) });
  }

  function setJoin(index: number, join: StrategyCondition["join"]) {
    const previous = conditions[index];
    if (!previous) return;
    replaceAt(index, { ...previous, join });
  }

  function move(index: number, direction: -1 | 1) {
    const target = index + direction;
    const moving = conditions[index];
    const displaced = conditions[target];
    if (!moving || !displaced) return;
    const next = [...conditions];
    next[index] = displaced;
    next[target] = moving;
    commit(next);
  }

  function remove(index: number) {
    commit(conditions.filter((_, position) => position !== index));
  }

  return (
    <section className={cn("flex flex-col gap-3", className)}>
      {label ? <h3 className="label-caps text-on-surface-variant">{label}</h3> : null}

      {conditions.length === 0 ? (
        <p className="rounded-lg border border-dashed border-outline-variant bg-surface-container-low px-4 py-6 text-center text-sm text-on-surface-variant">
          No rules yet. Add one to say what has to be true before this strategy acts.
        </p>
      ) : (
        <ul className="flex flex-col gap-2">
          {conditions.map((condition, index) => {
            const row = resolveRow(condition);
            // Both halves come from the catalog: what the subject is, and what the engine
            // does with the right-hand number. "Is within a band" and "is within 10 pips
            // of" read identically in the selects and are two different tests, so the
            // phrasing belongs next to the behaviour rather than here.
            const hint = row
              ? `${row.indicator.hint} ${SHAPE_HINTS[row.value.shape]}`
              : "Written from your description in wording the builder does not offer. Move or remove it — replacing it with a built rule is the only way to change what it tests.";

            return (
              <li
                key={condition.id}
                className="rounded-lg border border-outline-variant bg-surface-container-low p-3"
              >
                <div className="flex flex-wrap items-start gap-2">
                  {/* Row 0 opens the group by definition, so its join is shown, not offered. */}
                  {index === 0 ? (
                    <span className="label-caps mt-4 flex h-9 w-[72px] shrink-0 items-center justify-center rounded-md border border-primary bg-surface-raised text-on-surface">
                      When
                    </span>
                  ) : (
                    <ToggleGroup
                      type="single"
                      variant="outline"
                      size="sm"
                      value={condition.join}
                      // A Radix single toggle group reports "" when the pressed item is
                      // pressed again. Taking that literally would leave the row with no
                      // join at all, which the engine reads as the start of a new group.
                      onValueChange={(next) => {
                        if (next === "AND" || next === "OR") setJoin(index, next);
                      }}
                      className="mt-4 w-[72px] shrink-0 gap-0.5"
                      aria-label={`How rule ${index + 1} joins the one above`}
                    >
                      <ToggleGroupItem value="AND" className="label-caps h-9 flex-1 px-0">
                        And
                      </ToggleGroupItem>
                      <ToggleGroupItem
                        value="OR"
                        className="label-caps h-9 flex-1 px-0 data-[state=on]:border-warning"
                      >
                        Or
                      </ToggleGroupItem>
                    </ToggleGroup>
                  )}

                  {row ? (
                    <RowControls
                      row={row}
                      onSelectionChange={(next) => applySelection(index, next)}
                    />
                  ) : (
                    <div className="mt-4 flex min-w-0 flex-1 items-center gap-2">
                      <p className="min-w-0 text-sm text-on-surface">
                        <span className="data-mono">{condition.subject}</span>{" "}
                        <span className="text-on-surface-variant">
                          {OPERATOR_LABELS[condition.operator]}
                        </span>{" "}
                        <span className="data-mono">{condition.value}</span>
                      </p>
                      <Badge
                        variant="outline"
                        className="shrink-0 border-outline-variant text-on-surface-variant"
                      >
                        From your description
                      </Badge>
                    </div>
                  )}

                  <div className="ml-auto mt-4 flex shrink-0 items-center gap-1">
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon"
                      className="h-9 w-9"
                      disabled={index === 0}
                      aria-label={`Move rule ${index + 1} up`}
                      onClick={() => move(index, -1)}
                    >
                      <ChevronUp />
                    </Button>
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon"
                      className="h-9 w-9"
                      disabled={index === conditions.length - 1}
                      aria-label={`Move rule ${index + 1} down`}
                      onClick={() => move(index, 1)}
                    >
                      <ChevronDown />
                    </Button>
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon"
                      className="h-9 w-9 text-on-surface-variant"
                      aria-label={`Delete rule ${index + 1}`}
                      onClick={() => remove(index)}
                    >
                      <Trash2 />
                    </Button>
                  </div>
                </div>

                <p className="mt-2 text-[12px] text-on-surface-variant">{hint}</p>
              </li>
            );
          })}
        </ul>
      )}

      <div>
        <Button type="button" variant="outline" size="sm" onClick={addCondition}>
          <Plus />
          Add rule
        </Button>
      </div>
    </section>
  );
}
