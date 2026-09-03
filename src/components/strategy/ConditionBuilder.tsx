import { useId, useState } from "react";
import { ChevronDown, ChevronUp, Plus, SlidersHorizontal, Trash2 } from "lucide-react";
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
import { Textarea } from "@/components/ui/textarea";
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
 *
 * WHY THE TEXT BOX COMES FIRST
 * The paragraph above is right about spelling and was wrong about the shape of the job. It
 * assumed every rule a trader has is a comparison between two things the catalog knows, so
 * the only way in was five selects — and a trader whose actual rule is "wait for the London
 * open to settle" had to either drop it or dress it up as a triple to get it recorded. Rules
 * that were part of how they trade were being left out of the strategy altogether, and a
 * strategy missing a rule is a worse artefact than one carrying a rule the engine cannot run.
 *
 * So the primary control on a new rule is a box you type a sentence into, and the indicator
 * picker sits underneath it as the option you take when the rule *is* a comparison — which
 * is the order the trader asked for and, more to the point, the order of the thinking: say
 * the rule, then make it measurable if it can be. Nothing above about catalog spelling is
 * relaxed by this. A rule built with the picker is still assembled entirely from catalog
 * tokens; the text box does not write a subject or a value, it writes `text`, and
 * `compileRules` files a text-only rule under `skipped` with its own wording so the results
 * screen names it among the rules that were not applied. The trader is never told a written
 * rule is running.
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
 * A rule the trader typed, with no measurable reading attached yet.
 *
 * `category` and `operator` have to be *something* — they are required fields, and the row
 * has to survive a round trip through `jsonb` and back — so the two least presumptuous
 * values in each union are used. `confirmation` is the category that says "one more thing
 * that has to hold" without claiming the rule is about price, an indicator or risk, and
 * getting that wrong is not cosmetic: `ambiguity.ts` reads `category === "risk"` as the
 * trader having stated a stop, so a written rule filed under `risk` would clear the
 * "no stop stated" warning on a strategy that never mentioned one. `is_true` is the
 * operator with no direction in it — `compileRules` sums operator bias to guess long or
 * short when the actions do not say, and a written rule must not cast a vote in a
 * direction nobody asked for.
 *
 * Neither field is ever shown for a written row. `phraseCondition` returns `text` verbatim,
 * and `compileCondition` declines the row before it reads either one. They exist so the
 * shape is valid, not so anything reads them.
 */
function buildTextCondition(
  text: string,
  join: StrategyCondition["join"],
  id: string,
): StrategyCondition {
  return {
    id,
    category: "confirmation",
    subject: "",
    operator: "is_true",
    value: "",
    join,
    text,
  };
}

/** Whether this row was written as prose — the presence of the key, not its content. */
const isWritten = (condition: StrategyCondition) => condition.text !== undefined;

/**
 * Whether a written row also carries a measurable reading the engine will actually run.
 *
 * Both halves, because `compileCondition` declines the row unless both are filled: half a
 * triple is not a test, and a row that showed the indicator controls on the strength of a
 * subject alone would let a trader watch themselves configure something that is silently
 * still being skipped.
 */
const hasStructure = (condition: StrategyCondition) =>
  condition.subject.trim() !== "" && condition.value.trim() !== "";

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

/**
 * A rule in the trader's own words, with the indicator controls underneath it as an option.
 *
 * The layout is the argument. The box is full width and holds what the trader said; the
 * indicator picker is a disclosure below it, closed until asked for, because most rules are
 * said once and never need to be turned into a comparison. Opening it does not replace the
 * sentence — the two coexist on one row, the sentence being what the rule *means* and the
 * picker being the part of it the engine can actually test — which is why the strip below
 * says plainly which of the two is running.
 */
function WrittenRowControls({
  condition,
  index,
  onTextChange,
  onSelectionChange,
  onClearStructure,
}: {
  condition: StrategyCondition;
  index: number;
  onTextChange: (next: string) => void;
  onSelectionChange: (next: BuilderSelection) => void;
  onClearStructure: () => void;
}) {
  const ids = useId();
  const structured = hasStructure(condition);
  const row = structured ? resolveRow(condition) : null;
  // Open when there is already something to show, so a saved rule with an indicator on it
  // does not hide it behind a click. Uncontrolled after that: a trader who opens the picker
  // to look and closes it again has said nothing about the rule, and persisting that would
  // mean writing to the strategy on a UI gesture.
  const [showIndicator, setShowIndicator] = useState(structured);

  return (
    <div className="mt-4 flex min-w-0 flex-1 flex-col gap-2">
      <Label htmlFor={`${ids}-text`} className="label-caps text-on-surface-variant">
        Rule {index + 1}
      </Label>
      <Textarea
        id={`${ids}-text`}
        value={condition.text ?? ""}
        rows={2}
        // Written the way it would be said out loud, because that is the input this box is
        // asking for and an example does more than an instruction to establish it. The
        // example is deliberately one the engine cannot test — a placeholder showing "RSI
        // below 30" would send every trader to the picker for rules that belong here.
        placeholder="Say the rule in your own words — e.g. wait for the London open to settle before entering"
        className="min-h-[60px] resize-y"
        onChange={(event) => onTextChange(event.target.value)}
      />

      {showIndicator || structured ? (
        <div
          id={`${ids}-indicator`}
          className="flex flex-col gap-2 rounded-md border border-outline-variant bg-surface-container px-3 py-2"
        >
          <div className="flex items-center justify-between gap-2">
            <span className="label-caps text-on-surface-variant">Indicator rule</span>
            {structured ? (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="h-7 text-on-surface-variant"
                // Named per row: with several rules open there are several "Remove" buttons,
                // and a screen reader announcing the third of them as "Remove" gives no way
                // to tell which rule is about to lose its indicator.
                aria-label={`Remove the indicator rule from rule ${index + 1}`}
                onClick={() => {
                  onClearStructure();
                  setShowIndicator(false);
                }}
              >
                Remove
              </Button>
            ) : null}
          </div>
          {row ? (
            <div className="flex flex-wrap items-start gap-2">
              <RowControls row={row} onSelectionChange={onSelectionChange} />
            </div>
          ) : structured ? (
            /*
              A triple the catalog cannot spell — the parser's wording, carried on a row the
              trader has since written a sentence for. Shown read-only for the same reason
              the built-only branch below does it: the selects would snap it to the nearest
              catalog entry, changing what the engine tests without saying so. What is
              different here is that this branch must exist at all. Keying the strip off
              `resolveRow` alone would have hidden an unspellable triple entirely, and since
              `compileCondition` runs a complete triple regardless of whether the builder can
              spell it, the trader would have been looking at a rule labelled as untested
              while a test they could not see was filtering their backtest.
            */
            <p className="min-w-0 text-sm text-on-surface">
              <span className="data-mono">{condition.subject}</span>{" "}
              <span className="text-on-surface-variant">{OPERATOR_LABELS[condition.operator]}</span>{" "}
              <span className="data-mono">{condition.value}</span>
            </p>
          ) : (
            <>
              <p className="text-[12px] text-on-surface-variant">
                Pick the part of this rule the engine can measure. Your wording stays as it is —
                this is what gets tested.
              </p>
              <div>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => onSelectionChange(defaultSelection(condition.join))}
                >
                  <Plus />
                  Choose an indicator
                </Button>
              </div>
            </>
          )}
        </div>
      ) : (
        <div>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="h-7 px-2 text-on-surface-variant"
            // A disclosure, so its state has to be announced rather than inferred from the
            // label swapping out of the accessibility tree when the panel opens.
            aria-expanded={false}
            aria-controls={`${ids}-indicator`}
            aria-label={`Add an indicator rule to rule ${index + 1}`}
            onClick={() => setShowIndicator(true)}
          >
            <SlidersHorizontal />
            Add an indicator rule
          </Button>
        </div>
      )}
    </div>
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

  /**
   * A new rule starts as an empty sentence, not as an EMA cross.
   *
   * It used to start as a fully-formed catalog condition, which made the first thing a
   * trader saw a rule they had not written and now had to either edit into theirs or
   * delete. Starting blank asks the question instead of answering it, and the empty row is
   * honest about being empty: `compileRules` reports a blank written row as blank rather
   * than pretending it filtered anything.
   */
  function addCondition() {
    commit([
      ...conditions,
      buildTextCondition("", conditions.length === 0 ? "IF" : "AND", crypto.randomUUID()),
    ]);
  }

  /** The other way in: a rule that already is a comparison, straight from the catalog. */
  function addIndicatorCondition() {
    const built = buildCondition(
      defaultSelection(conditions.length === 0 ? "IF" : "AND"),
      crypto.randomUUID(),
    );
    if (!built) return;
    commit([...conditions, built]);
  }

  function setText(index: number, text: string) {
    const previous = conditions[index];
    if (!previous) return;
    // `text` is written even when blank. Its presence is what marks the row as one the
    // trader is writing rather than one built from the catalog, and dropping the key on an
    // empty box would turn a half-typed rule into a malformed built one mid-keystroke.
    replaceAt(index, { ...previous, text });
  }

  /**
   * Attach or change the measurable half of a written rule, without disturbing the wording.
   *
   * Deliberately not `applySelection`: that one rebuilds the row from the catalog and would
   * drop `text` on the floor, which is the trader's own sentence and the only part of the
   * row they cannot get back.
   */
  function applyStructure(index: number, draft: BuilderSelection) {
    const previous = conditions[index];
    if (!previous) return;
    const built = buildCondition(reconcileSelection(draft), previous.id);
    if (!built) return;
    replaceAt(index, {
      ...built,
      text: previous.text ?? "",
      ...(previous.note ? { note: previous.note } : {}),
    });
  }

  /**
   * Take the indicator back off a written rule, leaving the sentence.
   *
   * Emptying `subject` and `value` rather than deleting the row, because the row is the
   * trader's rule and only the machine-readable part of it is being withdrawn. `category`
   * and `operator` go back to the neutral pair for the same reason `buildTextCondition`
   * picks them: a leftover `risk` category would go on suppressing the "no stop stated"
   * warning after the rule that justified it was removed.
   */
  function clearStructure(index: number) {
    const previous = conditions[index];
    if (!previous) return;
    replaceAt(index, {
      ...buildTextCondition(previous.text ?? "", previous.join, previous.id),
      ...(previous.note ? { note: previous.note } : {}),
    });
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
          No rules yet. Add one and say, in your own words, what has to be true before this strategy
          acts.
        </p>
      ) : (
        <ul className="flex flex-col gap-2">
          {conditions.map((condition, index) => {
            const written = isWritten(condition);
            const row = written ? null : resolveRow(condition);
            // Both halves come from the catalog: what the subject is, and what the engine
            // does with the right-hand number. "Is within a band" and "is within 10 pips
            // of" read identically in the selects and are two different tests, so the
            // phrasing belongs next to the behaviour rather than here.
            //
            // A written row gets its hint from what is actually attached to it, and the
            // wording is the promise the results screen has to keep: the sentence alone is
            // recorded and reported, not tested, and only the indicator half runs. Saying
            // so on the row itself is cheaper for the trader than finding it out from the
            // skipped list after a backtest.
            const hint = written
              ? hasStructure(condition)
                ? "Your wording is kept with the strategy. The indicator rule below it is the part the backtest tests."
                : "Kept with the strategy in your words. A backtest cannot test wording, so this rule is listed as not applied — add an indicator rule below it to have it tested."
              : row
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

                  {written ? (
                    <WrittenRowControls
                      condition={condition}
                      index={index}
                      onTextChange={(next) => setText(index, next)}
                      onSelectionChange={(next) => applyStructure(index, next)}
                      onClearStructure={() => clearStructure(index)}
                    />
                  ) : row ? (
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

      {/*
        Two ways to add, in the order a trader thinks. "Add rule" is the primary and opens a
        box to type into; "indicator rule" is the secondary, for when the rule is already a
        comparison and typing it out first would be a step for nothing. The same choice the
        row itself offers, hoisted to the list so it is reachable without adding a row first.
      */}
      <div className="flex flex-wrap items-center gap-2">
        <Button type="button" variant="outline" size="sm" onClick={addCondition}>
          <Plus />
          Add rule
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="text-on-surface-variant"
          onClick={addIndicatorCondition}
        >
          <SlidersHorizontal />
          Add indicator rule
        </Button>
      </div>
    </section>
  );
}
