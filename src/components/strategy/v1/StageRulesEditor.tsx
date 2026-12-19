import { useState } from "react";
import { ArrowDown, ArrowUp, GripVertical, Plus, Trash2 } from "lucide-react";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import {
  BUILDER_INDICATORS,
  findIndicator,
  findValue,
  operatorsFor,
  valuesFor,
} from "@/lib/strategy/builderVocabulary";
import { OPERATOR_PHRASES } from "@/lib/strategy/ruleLanguage";
import { EXECUTABLE_PATTERNS, findPattern } from "@/lib/strategy/spec/patterns";
import { ruleSentence } from "@/lib/strategy/spec/describe";
import type { StagedLeaf, StagedRules } from "@/lib/strategy/spec/stagedModel";
import type { RuleSelection } from "@/lib/strategy/spec/types";
import type { ConditionOperator } from "@/lib/types";
import { NativeSelect, NumberInput } from "./fields";

const PATTERN_OPTIONS = EXECUTABLE_PATTERNS.map((p) => ({ value: p.id, label: p.label }));
const INDICATOR_OPTIONS = BUILDER_INDICATORS.map((i) => ({ value: i.id, label: i.label }));

/** A complete rule for an indicator, with its default parameters. */
function defaultSelection(indicatorId: string): RuleSelection | null {
  const ind = findIndicator(indicatorId);
  if (!ind) return null;
  const operator = operatorsFor(ind)[0];
  if (!operator) return null;
  const value = valuesFor(ind, operator)[0];
  if (!value) return null;
  return {
    indicatorId,
    params: Object.fromEntries(ind.fields.map((f) => [f.key, f.defaultValue])),
    operator,
    valueId: value.id,
    valueParams: Object.fromEntries(value.fields.map((f) => [f.key, f.defaultValue])),
  };
}

function RuleLeafEditor({
  selection,
  onChange,
  label,
}: {
  selection: RuleSelection;
  onChange: (s: RuleSelection) => void;
  label: string;
}) {
  const ind = findIndicator(selection.indicatorId);
  if (!ind)
    return (
      <p className="text-[12px] text-destructive">Unknown indicator {selection.indicatorId}</p>
    );
  const operators = operatorsFor(ind).map((o) => ({ value: o, label: OPERATOR_PHRASES[o] ?? o }));
  const values = valuesFor(ind, selection.operator).map((v) => ({ value: v.id, label: v.label }));
  const value = findValue(ind, selection.valueId);
  return (
    <div className="flex flex-wrap items-center gap-2">
      <NativeSelect
        label={`${label} indicator`}
        value={selection.indicatorId}
        options={INDICATOR_OPTIONS}
        onChange={(id) => {
          const next = defaultSelection(id);
          if (next) onChange(next);
        }}
      />
      {ind.fields.map((f) => (
        <NumberInput
          key={f.key}
          label={`${label} ${f.label}`}
          value={selection.params[f.key] ?? null}
          min={f.min}
          max={f.max}
          step={f.step}
          onChange={(v) =>
            onChange({
              ...selection,
              params: { ...selection.params, [f.key]: v ?? f.defaultValue },
            })
          }
        />
      ))}
      <NativeSelect
        label={`${label} comparison`}
        value={selection.operator}
        options={operators}
        onChange={(op: ConditionOperator) => {
          const v =
            valuesFor(ind, op).find((x) => x.id === selection.valueId) ?? valuesFor(ind, op)[0];
          if (!v) return;
          onChange({
            ...selection,
            operator: op,
            valueId: v.id,
            valueParams:
              v.id === selection.valueId
                ? selection.valueParams
                : Object.fromEntries(v.fields.map((f) => [f.key, f.defaultValue])),
          });
        }}
      />
      <NativeSelect
        label={`${label} value`}
        value={selection.valueId}
        options={values}
        onChange={(id) => {
          const v = findValue(ind, id);
          if (v)
            onChange({
              ...selection,
              valueId: id,
              valueParams: Object.fromEntries(v.fields.map((f) => [f.key, f.defaultValue])),
            });
        }}
      />
      {value?.fields.map((f) => (
        <NumberInput
          key={f.key}
          label={`${label} ${f.label}`}
          value={selection.valueParams[f.key] ?? null}
          min={f.min}
          max={f.max}
          step={f.step}
          onChange={(v) =>
            onChange({
              ...selection,
              valueParams: { ...selection.valueParams, [f.key]: v ?? f.defaultValue },
            })
          }
        />
      ))}
    </div>
  );
}

/**
 * One stage's rules: executable patterns (with their exact definitions shown) or
 * catalogue indicator rules, joined by ALL or ANY. Only implemented, tested predicates
 * are offered; there is no free-text rule here.
 */
export function StageRulesEditor({
  rules,
  onChange,
  label,
  timeframe,
}: {
  rules: StagedRules;
  onChange: (r: StagedRules) => void;
  label: string;
  timeframe: string;
}) {
  const set = (leaves: StagedLeaf[]) => onChange({ ...rules, leaves });
  const [dragFrom, setDragFrom] = useState<number | null>(null);
  const [dropAt, setDropAt] = useState<number | null>(null);
  const move = (from: number, to: number) => {
    if (to < 0 || to >= rules.leaves.length || from === to) return;
    const next = [...rules.leaves];
    const [item] = next.splice(from, 1);
    next.splice(to, 0, item!);
    set(next);
  };
  const joinWord = rules.join === "all" ? "and" : "or";
  return (
    <div className="flex flex-col gap-3">
      {rules.leaves.length > 1 ? (
        <div className="flex flex-wrap items-center gap-2 type-meta text-on-surface-variant">
          <span>Require</span>
          <NativeSelect
            label={`${label} logic`}
            value={rules.join}
            options={[
              { value: "all", label: "all of these" },
              { value: "any", label: "any one of these" },
            ]}
            onChange={(join) => onChange({ ...rules, join })}
          />
          <span>on completed {timeframe} bars</span>
        </div>
      ) : null}
      {rules.leaves.length === 0 ? (
        <p className="rounded-lg border border-dashed border-outline-variant px-4 py-5 text-center type-meta text-on-surface-variant">
          Not defined yet — add a pattern or a rule.
        </p>
      ) : null}
      <ol className="flex flex-col" aria-label={`${label} conditions`}>
        {rules.leaves.map((leaf, i) => {
          const leafLabel = `${label} rule ${i + 1}`;
          const statement =
            leaf.kind === "pattern"
              ? (findPattern(leaf.pattern)?.definition ?? "unknown pattern")
              : ruleSentence(leaf.selection);
          return (
            <li key={i} className="flex flex-col">
              {i > 0 ? (
                // The join between two conditions, said where it applies rather than only
                // once above the list.
                <span
                  aria-hidden="true"
                  className="ml-6 flex h-7 items-center gap-2 border-l border-dashed border-outline-variant pl-3"
                >
                  <span className="label-caps rounded-sm bg-surface-container-high px-1.5 py-0.5 text-on-surface-variant">
                    {joinWord}
                  </span>
                </span>
              ) : null}
              <div
                draggable={rules.leaves.length > 1}
                onDragStart={(e) => {
                  setDragFrom(i);
                  e.dataTransfer.effectAllowed = "move";
                }}
                onDragOver={(e) => {
                  if (dragFrom === null) return;
                  e.preventDefault();
                  setDropAt(i);
                }}
                onDragLeave={() => setDropAt((d) => (d === i ? null : d))}
                onDrop={(e) => {
                  e.preventDefault();
                  if (dragFrom !== null) move(dragFrom, i);
                  setDragFrom(null);
                  setDropAt(null);
                }}
                onDragEnd={() => {
                  setDragFrom(null);
                  setDropAt(null);
                }}
                className={cn(
                  "group flex flex-col gap-3 rounded-lg border bg-surface-container-lowest p-3 transition-colors",
                  dropAt === i && dragFrom !== i
                    ? "border-primary"
                    : "border-outline-variant hover:border-outline",
                  dragFrom === i && "opacity-60",
                )}
              >
                {/* Statement first: what will be tested, in words generated from the
                    selection itself, with the controls that produce it underneath. */}
                <div className="flex items-start gap-2">
                  {rules.leaves.length > 1 ? (
                    <GripVertical
                      className="mt-0.5 h-4 w-4 shrink-0 cursor-grab text-on-surface-variant/70 active:cursor-grabbing"
                      aria-hidden="true"
                    />
                  ) : null}
                  <p className="min-w-0 flex-1 type-value text-on-surface">
                    <span className="label-caps mr-2 text-on-surface-variant">
                      {leaf.kind === "pattern" ? "Exactly" : "Tested as"}
                    </span>
                    {statement}.
                  </p>
                  <div className="flex shrink-0 items-center">
                    {rules.leaves.length > 1 ? (
                      <>
                        <Button
                          variant="ghost"
                          size="icon"
                          className="h-7 w-7"
                          disabled={i === 0}
                          aria-label={`Move ${leafLabel} up`}
                          onClick={() => move(i, i - 1)}
                        >
                          <ArrowUp className="h-3.5 w-3.5" />
                        </Button>
                        <Button
                          variant="ghost"
                          size="icon"
                          className="h-7 w-7"
                          disabled={i === rules.leaves.length - 1}
                          aria-label={`Move ${leafLabel} down`}
                          onClick={() => move(i, i + 1)}
                        >
                          <ArrowDown className="h-3.5 w-3.5" />
                        </Button>
                      </>
                    ) : null}
                    <Button
                      variant="ghost"
                      size="icon"
                      className="h-7 w-7"
                      aria-label={`Remove ${leafLabel}`}
                      onClick={() => set(rules.leaves.filter((_, k) => k !== i))}
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </Button>
                  </div>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <NativeSelect
                    label={`${leafLabel} type`}
                    value={leaf.kind}
                    options={[
                      { value: "pattern", label: "Candle pattern" },
                      { value: "rule", label: "Indicator rule" },
                    ]}
                    onChange={(kind) => {
                      const next: StagedLeaf | null =
                        kind === "pattern"
                          ? { kind: "pattern", pattern: EXECUTABLE_PATTERNS[0]!.id }
                          : (() => {
                              const s = defaultSelection("ema");
                              return s ? { kind: "rule", selection: s } : null;
                            })();
                      if (next) set(rules.leaves.map((l, k) => (k === i ? next : l)));
                    }}
                  />
                  {leaf.kind === "pattern" ? (
                    <NativeSelect
                      label={`${leafLabel} pattern`}
                      value={leaf.pattern}
                      options={PATTERN_OPTIONS}
                      onChange={(pattern) =>
                        set(
                          rules.leaves.map((l, k) => (k === i ? { kind: "pattern", pattern } : l)),
                        )
                      }
                    />
                  ) : (
                    <RuleLeafEditor
                      label={leafLabel}
                      selection={leaf.selection}
                      onChange={(selection) =>
                        set(rules.leaves.map((l, k) => (k === i ? { kind: "rule", selection } : l)))
                      }
                    />
                  )}
                </div>
              </div>
            </li>
          );
        })}
      </ol>
      <Button
        variant="outline"
        size="sm"
        className="self-start border-dashed"
        onClick={() =>
          set([...rules.leaves, { kind: "pattern", pattern: EXECUTABLE_PATTERNS[0]!.id }])
        }
      >
        <Plus className="h-4 w-4" /> Add {rules.leaves.length ? "another" : "a"} condition
      </Button>
    </div>
  );
}
