import { Plus, Trash2 } from "lucide-react";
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
  return (
    <div className="flex flex-col gap-2">
      {rules.leaves.length > 1 ? (
        <div className="flex items-center gap-2 text-[12px] text-on-surface-variant">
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
        <p className="text-[12px] text-on-surface-variant">
          Not defined yet — add a pattern or a rule.
        </p>
      ) : null}
      <ul className="flex flex-col gap-2">
        {rules.leaves.map((leaf, i) => {
          const leafLabel = `${label} rule ${i + 1}`;
          return (
            <li
              key={i}
              className="flex flex-col gap-1 rounded-md border border-outline-variant p-2"
            >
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
                      set(rules.leaves.map((l, k) => (k === i ? { kind: "pattern", pattern } : l)))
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
                <Button
                  variant="ghost"
                  size="sm"
                  aria-label={`Remove ${leafLabel}`}
                  onClick={() => set(rules.leaves.filter((_, k) => k !== i))}
                >
                  <Trash2 className="h-4 w-4" />
                </Button>
              </div>
              <p className="text-[11px] text-on-surface-variant">
                {leaf.kind === "pattern"
                  ? `Exactly: ${findPattern(leaf.pattern)?.definition ?? "unknown pattern"}.`
                  : `Tested as: ${ruleSentence(leaf.selection)}.`}
              </p>
            </li>
          );
        })}
      </ul>
      <Button
        variant="outline"
        size="sm"
        className="self-start"
        onClick={() =>
          set([...rules.leaves, { kind: "pattern", pattern: EXECUTABLE_PATTERNS[0]!.id }])
        }
      >
        <Plus className="h-4 w-4" /> Add {rules.leaves.length ? "another" : "a"} condition
      </Button>
    </div>
  );
}
