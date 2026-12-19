import { useId, useState } from "react";
import { Check, Plus, Sparkles, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { cn } from "@/lib/utils";
import { openQuestions, type StagedModel, type StagedRules } from "@/lib/strategy/spec/stagedModel";
import { readTopDown } from "@/lib/strategy/spec/topDownText";
import type { Timeframe } from "@/lib/types";
import { Field, NativeSelect, NumberInput, TextInput, TIMEFRAME_OPTIONS } from "./fields";
import { StageRulesEditor } from "./StageRulesEditor";

type Tf = Timeframe;

function Stage({
  letter,
  title,
  hint,
  status,
  last,
  children,
}: {
  letter: string;
  title: string;
  hint: string;
  /** Whether the stage has what it needs, for the marker on the pipeline rail. */
  status: "empty" | "set" | "skipped";
  last?: boolean;
  children: React.ReactNode;
}) {
  const id = useId();
  return (
    <section aria-labelledby={id} className="relative grid grid-cols-[32px_minmax(0,1fr)] gap-x-4">
      {/* The pipeline rail: a marker per stage joined by a line, so A → B → C → D reads as
          one sequence evaluated in order rather than four unrelated forms. */}
      <div className="relative flex justify-center" aria-hidden="true">
        <span
          className={cn(
            "z-10 flex h-8 w-8 items-center justify-center rounded-full border font-display text-[13px] font-semibold",
            status === "set"
              ? "border-primary bg-primary-container text-on-primary-container"
              : status === "skipped"
                ? "border-outline-variant bg-surface-container text-on-surface-variant"
                : "border-outline bg-surface-container-lowest text-on-surface",
          )}
        >
          {status === "set" ? <Check className="h-4 w-4" /> : letter}
        </span>
        {last ? null : <span className="absolute inset-y-0 top-8 w-px bg-outline-variant" />}
      </div>
      <div className={cn("flex min-w-0 flex-col gap-4", last ? "pb-0" : "pb-10")}>
        <div className="pt-1">
          <h3 id={id} className="type-section-title text-on-surface">
            <span className="sr-only">{letter}. </span>
            {title}
          </h3>
          <p className="mt-0.5 type-meta text-on-surface-variant">{hint}</p>
        </div>
        {children}
      </div>
    </section>
  );
}

/**
 * The staged top-down builder: A setup on a higher timeframe, B confluence on lower
 * timeframes after the setup is confirmed, C a separate entry trigger, D management
 * (invalidation, expiry, stop, target, risk). Every decision starts unset; nothing is
 * defaulted for the trader, and "none" is an explicit choice.
 *
 * "Describe it" runs the deterministic top-down reader (not a model) into this same model,
 * so text and visual authoring produce one definition.
 */
export function StagedWorkflowBuilder({
  model,
  onChange,
  startWithText = false,
}: {
  model: StagedModel;
  onChange: (m: StagedModel) => void;
  startWithText?: boolean;
}) {
  const [text, setText] = useState(model.description);
  const [recognised, setRecognised] = useState<string[]>([]);
  const [showText, setShowText] = useState(startWithText);
  const set = (patch: Partial<StagedModel>) => onChange({ ...model, ...patch });
  const questions = openQuestions(model);

  const status = {
    setup: model.setup.rules.leaves.length > 0 ? "set" : "empty",
    confluence: model.confluence.none
      ? "skipped"
      : model.confluence.items.some((i) => i.rules.leaves.length > 0)
        ? "set"
        : "empty",
    entry: model.entry.rules.leaves.length > 0 ? "set" : "empty",
    management:
      model.invalidation !== null && model.expiry !== null && model.risk.stop !== null
        ? "set"
        : "empty",
  } as const;

  const setRules = (stage: "setup" | "entry", rules: StagedRules) =>
    stage === "setup"
      ? set({ setup: { ...model.setup, rules } })
      : set({ entry: { ...model.entry, rules } });

  return (
    <div className="flex flex-col gap-6">
      <div className="rounded-lg border border-dashed border-outline-variant bg-surface-container-lowest p-4">
        {showText ? (
          <div className="flex flex-col gap-2">
            <Field
              label="Describe the setup, the lower-timeframe confluence and the entry, in order"
              hint="Read by FortaFlow's keyword reader (not an AI model). It fills in only what it recognises and asks about everything else."
            >
              {(fid) => (
                <Textarea
                  id={fid}
                  rows={4}
                  value={text}
                  onChange={(e) => setText(e.target.value)}
                  placeholder="On EURUSD, wait for a bullish engulfing on H1, then a higher low on M15, then enter on a bullish candle on M5."
                />
              )}
            </Field>
            <Button
              className="self-start"
              disabled={!text.trim()}
              onClick={() => {
                const r = readTopDown(text);
                // Keep anything the trader already set that the text did not mention.
                onChange({ ...r.model, name: model.name || r.model.name, risk: model.risk });
                setRecognised(r.recognised);
              }}
            >
              <Sparkles className="h-4 w-4" /> Read my description
            </Button>
            {recognised.length ? (
              <ul className="text-[12px] text-on-surface-variant" aria-label="Recognised">
                {recognised.map((r) => (
                  <li key={r}>✓ {r}</li>
                ))}
              </ul>
            ) : null}
          </div>
        ) : (
          <div className="flex flex-wrap items-center justify-between gap-3">
            <p className="type-meta text-on-surface-variant">
              Prefer to write it down? FortaFlow&rsquo;s keyword reader fills in what it recognises.
            </p>
            <Button variant="outline" size="sm" onClick={() => setShowText(true)}>
              <Sparkles className="h-4 w-4" /> Describe it in words
            </Button>
          </div>
        )}
      </div>

      {questions.length ? (
        <div
          role="region"
          aria-label="Open questions"
          className="relative flex flex-col gap-2 overflow-hidden rounded-md bg-surface-container py-3 pl-5 pr-4 before:absolute before:inset-y-0 before:left-0 before:w-[3px] before:bg-warning"
        >
          <h3 className="text-[13px] font-semibold text-on-surface">
            Questions about your description
          </h3>
          <ul className="flex flex-col gap-2 text-[13px]">
            {questions.map((q) => (
              <li key={q.question} className="flex items-start justify-between gap-2">
                <span>{q.question}</span>
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() =>
                    set({ questions: model.questions.filter((x) => x.question !== q.question) })
                  }
                >
                  <Check className="h-4 w-4" /> Answered in the builder
                </Button>
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      <div className="grid gap-4 border-b border-outline-variant pb-6 sm:grid-cols-3">
        <Field label="Strategy name">
          {(fid) => <TextInput id={fid} value={model.name} onChange={(name) => set({ name })} />}
        </Field>
        <Field label="Instrument (every stage reads this same pair)">
          {(fid) => (
            <TextInput
              id={fid}
              value={model.instrument}
              placeholder="e.g. EURUSD"
              onChange={(instrument) => set({ instrument })}
            />
          )}
        </Field>
        <Field label="Direction">
          {(fid) => (
            <NativeSelect
              id={fid}
              value={model.direction ?? ""}
              placeholder="Choose…"
              options={[
                { value: "long", label: "Long" },
                { value: "short", label: "Short" },
              ]}
              onChange={(direction) => set({ direction })}
            />
          )}
        </Field>
      </div>

      <Stage
        letter="A"
        status={status.setup}
        title="Higher-timeframe setup"
        hint="What must form, and be confirmed on a completed bar, before anything lower is looked at."
      >
        <Field label="Setup timeframe">
          {(fid) => (
            <NativeSelect<Tf>
              id={fid}
              value={model.setup.timeframe}
              options={TIMEFRAME_OPTIONS}
              onChange={(timeframe) => set({ setup: { ...model.setup, timeframe } })}
            />
          )}
        </Field>
        <StageRulesEditor
          label="Setup"
          timeframe={model.setup.timeframe}
          rules={model.setup.rules}
          onChange={(r) => setRules("setup", r)}
        />
        <Field label="Confirmation">
          {(fid) => (
            <NativeSelect
              id={fid}
              value={model.setup.confirmation?.mode ?? ""}
              placeholder="Choose when the setup counts as confirmed…"
              options={[
                { value: "on-close", label: "At the close of the setup bar" },
                { value: "next-bars", label: "Only if a confirmation rule holds on a later bar" },
              ]}
              onChange={(mode) =>
                set({
                  setup: {
                    ...model.setup,
                    confirmation:
                      mode === "on-close"
                        ? { mode }
                        : {
                            mode: "next-bars",
                            rules: { join: "all", leaves: [] },
                            withinBars: null,
                          },
                  },
                })
              }
            />
          )}
        </Field>
        {model.setup.confirmation?.mode === "next-bars" ? (
          <div className="flex flex-col gap-3 border-l-2 border-primary/50 pl-4">
            <Field label={`Within how many ${model.setup.timeframe} bars?`}>
              {(fid) => (
                <NumberInput
                  id={fid}
                  min={1}
                  max={500}
                  value={
                    model.setup.confirmation?.mode === "next-bars"
                      ? model.setup.confirmation.withinBars
                      : null
                  }
                  onChange={(withinBars) =>
                    model.setup.confirmation?.mode === "next-bars" &&
                    set({
                      setup: {
                        ...model.setup,
                        confirmation: { ...model.setup.confirmation, withinBars },
                      },
                    })
                  }
                />
              )}
            </Field>
            <StageRulesEditor
              label="Confirmation"
              timeframe={model.setup.timeframe}
              rules={model.setup.confirmation.rules}
              onChange={(rules) =>
                model.setup.confirmation?.mode === "next-bars" &&
                set({
                  setup: { ...model.setup, confirmation: { ...model.setup.confirmation, rules } },
                })
              }
            />
          </div>
        ) : null}
      </Stage>

      <Stage
        letter="B"
        status={status.confluence}
        title="Lower-timeframe confluence"
        hint="Counted only on bars that close after the setup is confirmed — never retroactively."
      >
        <label className="flex w-fit items-center gap-2 type-value text-on-surface-variant">
          <input
            type="checkbox"
            className="h-4 w-4 accent-[var(--color-primary-container)]"
            checked={model.confluence.none}
            onChange={(e) =>
              set({
                confluence: {
                  ...model.confluence,
                  none: e.target.checked,
                  items: e.target.checked ? [] : model.confluence.items,
                },
              })
            }
          />
          No confluence stage (go straight from the setup to the entry trigger)
        </label>
        {!model.confluence.none ? (
          <>
            <ul className="flex flex-col gap-3">
              {model.confluence.items.map((item, i) => (
                <li
                  key={item.id}
                  className="flex flex-col gap-3 rounded-lg border border-outline-variant bg-surface-container-lowest p-3"
                >
                  <div className="flex flex-wrap items-end gap-2">
                    <Field label={`Confluence ${i + 1} name`}>
                      {(fid) => (
                        <TextInput
                          id={fid}
                          value={item.label}
                          onChange={(label) =>
                            set({
                              confluence: {
                                ...model.confluence,
                                items: model.confluence.items.map((x) =>
                                  x.id === item.id ? { ...x, label } : x,
                                ),
                              },
                            })
                          }
                        />
                      )}
                    </Field>
                    <Field label="Timeframe">
                      {(fid) => (
                        <NativeSelect<Tf>
                          id={fid}
                          value={item.timeframe}
                          options={TIMEFRAME_OPTIONS}
                          onChange={(timeframe) =>
                            set({
                              confluence: {
                                ...model.confluence,
                                items: model.confluence.items.map((x) =>
                                  x.id === item.id ? { ...x, timeframe } : x,
                                ),
                              },
                            })
                          }
                        />
                      )}
                    </Field>
                    <Button
                      variant="ghost"
                      size="sm"
                      aria-label={`Remove confluence ${i + 1}`}
                      onClick={() =>
                        set({
                          confluence: {
                            ...model.confluence,
                            items: model.confluence.items.filter((x) => x.id !== item.id),
                          },
                        })
                      }
                    >
                      <Trash2 className="h-4 w-4" />
                    </Button>
                  </div>
                  <StageRulesEditor
                    label={`Confluence ${i + 1}`}
                    timeframe={item.timeframe}
                    rules={item.rules}
                    onChange={(rules) =>
                      set({
                        confluence: {
                          ...model.confluence,
                          items: model.confluence.items.map((x) =>
                            x.id === item.id ? { ...x, rules } : x,
                          ),
                        },
                      })
                    }
                  />
                </li>
              ))}
            </ul>
            <Button
              variant="outline"
              size="sm"
              className="self-start"
              onClick={() => {
                const n = model.confluence.items.length + 1;
                const existing = new Set(model.confluence.items.map((x) => x.id));
                let k = n;
                while (existing.has(`c${k}`)) k += 1;
                set({
                  confluence: {
                    ...model.confluence,
                    items: [
                      ...model.confluence.items,
                      {
                        id: `c${k}`,
                        label: `Confluence ${n}`,
                        timeframe: model.entry.timeframe,
                        rules: { join: "all", leaves: [] },
                      },
                    ],
                  },
                });
              }}
            >
              <Plus className="h-4 w-4" /> Add confluence
            </Button>
            {model.confluence.items.length ? (
              <div className="flex flex-wrap items-end gap-3">
                <Field label="Confluence logic">
                  {(fid) => (
                    <NativeSelect
                      id={fid}
                      value={model.confluence.mode ?? ""}
                      placeholder="Choose…"
                      options={[
                        { value: "all", label: "All of them" },
                        { value: "any", label: "Any one of them" },
                        { value: "min-count", label: "At least a number of them" },
                      ]}
                      onChange={(mode) =>
                        set({
                          confluence: {
                            ...model.confluence,
                            mode,
                            minCount: mode === "min-count" ? model.confluence.minCount : null,
                          },
                        })
                      }
                    />
                  )}
                </Field>
                {model.confluence.mode === "min-count" ? (
                  <Field label="Minimum">
                    {(fid) => (
                      <NumberInput
                        id={fid}
                        min={1}
                        max={model.confluence.items.length}
                        value={model.confluence.minCount}
                        onChange={(minCount) =>
                          set({ confluence: { ...model.confluence, minCount } })
                        }
                      />
                    )}
                  </Field>
                ) : null}
                <label className="flex items-center gap-2 pb-2 text-[13px]">
                  <input
                    type="checkbox"
                    checked={model.confluence.ordered}
                    onChange={(e) =>
                      set({ confluence: { ...model.confluence, ordered: e.target.checked } })
                    }
                  />
                  In this order
                </label>
              </div>
            ) : null}
          </>
        ) : null}
      </Stage>

      <Stage
        letter="C"
        status={status.entry}
        title="Entry trigger"
        hint="Evaluated only on bars after confluence is confirmed. Its timeframe is the execution timeframe: fills are at the next bar's open."
      >
        <Field label="Entry timeframe">
          {(fid) => (
            <NativeSelect<Tf>
              id={fid}
              value={model.entry.timeframe}
              options={TIMEFRAME_OPTIONS}
              onChange={(timeframe) => set({ entry: { ...model.entry, timeframe } })}
            />
          )}
        </Field>
        <StageRulesEditor
          label="Entry"
          timeframe={model.entry.timeframe}
          rules={model.entry.rules}
          onChange={(r) => setRules("entry", r)}
        />
      </Stage>

      <Stage
        letter="D"
        status={status.management}
        last
        title="Management"
        hint="When a setup stops counting, how long it lives, and how each trade is protected. One entry per setup."
      >
        <div className="flex flex-wrap items-end gap-3">
          <Field label="Invalidation">
            {(fid) => (
              <NativeSelect
                id={fid}
                value={
                  model.invalidation === null
                    ? ""
                    : model.invalidation.none
                      ? "none"
                      : (model.invalidation.price ?? "rule")
                }
                placeholder="Choose…"
                options={[
                  { value: "close", label: "Price closes beyond the setup bar's extreme" },
                  { value: "wick", label: "Price trades beyond the setup bar's extreme" },
                  { value: "none", label: "No invalidation" },
                ]}
                onChange={(v) =>
                  set({
                    invalidation:
                      v === "none"
                        ? { none: true }
                        : { none: false, price: v as "close" | "wick", rule: null },
                  })
                }
              />
            )}
          </Field>
          <Field label="Setup expires after">
            {(fid) => (
              <NativeSelect
                id={fid}
                value={model.expiry === null ? "" : model.expiry.kind}
                placeholder="Choose…"
                options={[
                  { value: "bars", label: "A number of bars" },
                  { value: "none", label: "Never (until invalidated or used)" },
                ]}
                onChange={(kind) =>
                  set({
                    expiry:
                      kind === "none"
                        ? { kind: "none" }
                        : { kind: "bars", timeframe: model.setup.timeframe, bars: null },
                  })
                }
              />
            )}
          </Field>
          {model.expiry?.kind === "bars" ? (
            <>
              <Field label="Bars">
                {(fid) => (
                  <NumberInput
                    id={fid}
                    min={1}
                    max={1000}
                    value={model.expiry?.kind === "bars" ? model.expiry.bars : null}
                    onChange={(bars) =>
                      model.expiry?.kind === "bars" && set({ expiry: { ...model.expiry, bars } })
                    }
                  />
                )}
              </Field>
              <Field label="of timeframe">
                {(fid) => (
                  <NativeSelect<Tf>
                    id={fid}
                    value={
                      model.expiry?.kind === "bars" ? model.expiry.timeframe : model.setup.timeframe
                    }
                    options={TIMEFRAME_OPTIONS}
                    onChange={(timeframe) =>
                      model.expiry?.kind === "bars" &&
                      set({ expiry: { ...model.expiry, timeframe } })
                    }
                  />
                )}
              </Field>
            </>
          ) : null}
        </div>
        <div className="flex flex-wrap items-end gap-3">
          <Field label="Stop (pips)">
            {(fid) => (
              <NumberInput
                id={fid}
                min={0.1}
                step={0.1}
                value={model.risk.stop?.kind === "pips" ? model.risk.stop.pips : null}
                onChange={(pips) =>
                  set({
                    risk: { ...model.risk, stop: pips === null ? null : { kind: "pips", pips } },
                  })
                }
              />
            )}
          </Field>
          <Field label="Target (R multiple)">
            {(fid) => (
              <NumberInput
                id={fid}
                min={0.1}
                step={0.1}
                value={model.risk.target?.kind === "r" ? model.risk.target.multiple : null}
                onChange={(multiple) =>
                  set({
                    risk: {
                      ...model.risk,
                      target: multiple === null ? null : { kind: "r", multiple },
                    },
                  })
                }
              />
            )}
          </Field>
          <Field label="Risk per trade (%)">
            {(fid) => (
              <NumberInput
                id={fid}
                min={0.01}
                max={100}
                step={0.05}
                value={model.risk.riskPerTradePct}
                onChange={(riskPerTradePct) => set({ risk: { ...model.risk, riskPerTradePct } })}
              />
            )}
          </Field>
        </div>
      </Stage>
    </div>
  );
}
