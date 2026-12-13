import { useId, type ReactNode } from "react";
import { ArrowLeft, ArrowRight, Check, MessageSquareText } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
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
import { ConditionBuilder } from "@/components/strategy/ConditionBuilder";
import { INSTRUMENT_SUPPORT } from "@/lib/markets/support";
import { andGroups, setInstrument, setTimeframe, type StrategyDraft } from "@/lib/strategy/draft";
import { SESSION_CHOICES, TIMEFRAME_CHOICES } from "@/lib/strategy/interview";
import { phraseCondition } from "@/lib/strategy/ruleLanguage";
import type { Session, Timeframe } from "@/lib/types";

/**
 * "Build with blocks" — the guided, step-by-step mode (AC-SB-01..08).
 *
 * Six steps, revisitable in any order, each saying what it still needs. Entry and exit
 * logic use ConditionBuilder, whose catalogue is the engine's own vocabulary: every block
 * it offers is proven by tests/lib/strategy/builderVocabulary.test.ts to compile into a
 * testable rule that fires on probe bars, and a written (free-text) row is labelled as
 * recorded-but-not-tested on the row itself. Nothing here supplies a value the trader
 * did not choose; the timeframe starts unset, the stop and target start "not set".
 */
export type GuidedStep = "basics" | "context" | "entry" | "exit" | "risk" | "review";

const STEPS: { id: GuidedStep; title: string; hint: string }[] = [
  { id: "basics", title: "Basics", hint: "Name, instrument and timeframe" },
  { id: "context", title: "Market context", hint: "Sessions the strategy trades" },
  { id: "entry", title: "Entry logic", hint: "When to enter" },
  { id: "exit", title: "Exit logic", hint: "Exit signals, stop and target" },
  { id: "risk", title: "Risk rules", hint: "Risk per trade and limits" },
  { id: "review", title: "Review", hint: "Check and confirm" },
];

function stepNeeds(step: GuidedStep, draft: StrategyDraft): string[] {
  const needs: string[] = [];
  if (step === "basics") {
    if (!draft.name.trim()) needs.push("a name");
    if (!draft.instruments.length) needs.push("an instrument");
    if (!draft.timeframe) needs.push("a timeframe");
  }
  if (step === "entry") {
    const signals = draft.entryConditions.filter(
      (c) => c.category !== "instrument" && c.category !== "session",
    );
    if (!signals.length) needs.push("at least one entry condition");
  }
  return needs;
}

type DistanceKind = "none" | "atr" | "pips" | "percent" | "swing" | "r";

/** Reads a stored stop/target sentence back into the two inputs that wrote it. */
function readDistance(text: string): { kind: DistanceKind; value: string } {
  const t = text.trim();
  let m: RegExpExecArray | null;
  if (!t) return { kind: "none", value: "" };
  if ((m = /^(\d+(?:\.\d+)?)x ATR/i.exec(t))) return { kind: "atr", value: m[1]! };
  if ((m = /^(\d+(?:\.\d+)?) pips$/i.exec(t))) return { kind: "pips", value: m[1]! };
  if ((m = /^(\d+(?:\.\d+)?)%$/.exec(t))) return { kind: "percent", value: m[1]! };
  if ((m = /^(\d+(?:\.\d+)?)R$/.exec(t))) return { kind: "r", value: m[1]! };
  if (/swing/i.test(t)) return { kind: "swing", value: "" };
  return { kind: "none", value: "" };
}

function writeDistance(kind: DistanceKind, value: string): string {
  // Digits and one decimal point only. The value is written even when it is zero, so the
  // field keeps what was typed; reviewFor blocks a non-positive distance from confirming.
  const clean = value.replace(/[^0-9.]/g, "").replace(/(\..*)\./g, "$1");
  if (kind === "swing") return "Beyond the 10-bar swing point";
  if (kind === "none") return "";
  const n = clean === "" ? "0" : clean;
  if (kind === "atr") return `${n}x ATR(14)`;
  if (kind === "pips") return `${n} pips`;
  if (kind === "percent") return `${n}%`;
  return `${n}R`;
}

function DistanceField({
  id,
  label,
  text,
  kinds,
  onChange,
  help,
}: {
  id: string;
  label: string;
  text: string;
  kinds: { value: DistanceKind; label: string }[];
  onChange: (text: string) => void;
  help: string;
}) {
  const current = readDistance(text);
  const needsNumber = current.kind !== "none" && current.kind !== "swing";
  return (
    <fieldset className="flex flex-col gap-2 rounded-lg border border-outline-variant p-3">
      <legend className="px-1 text-[13px] font-medium text-on-surface">{label}</legend>
      <div className="flex flex-col gap-2 sm:flex-row">
        <Select
          value={current.kind}
          onValueChange={(kind) => onChange(writeDistance(kind as DistanceKind, current.value))}
        >
          <SelectTrigger id={`${id}-kind`} aria-label={`${label} type`} className="sm:w-56">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {kinds.map((k) => (
              <SelectItem key={k.value} value={k.value}>
                {k.label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        {needsNumber ? (
          <Input
            id={`${id}-value`}
            aria-label={`${label} value`}
            inputMode="decimal"
            value={current.value}
            onChange={(e) =>
              onChange(writeDistance(current.kind, e.target.value) || `${e.target.value}`)
            }
            aria-invalid={!(Number(current.value) > 0)}
            aria-describedby={`${id}-help`}
            className="sm:w-32"
          />
        ) : null}
      </div>
      <p id={`${id}-help`} className="text-[12px] text-on-surface-variant">
        {needsNumber && !(Number(current.value) > 0) ? "Enter a number greater than zero. " : ""}
        {help}
      </p>
    </fieldset>
  );
}

function optionalNumber(value: string): number | null {
  const n = Number(value);
  return value.trim() === "" || !(n > 0) ? null : n;
}

export function GuidedBuilder({
  draft,
  onChange,
  step,
  onStep,
  onSwitchToText,
  review,
}: {
  draft: StrategyDraft;
  onChange: (next: StrategyDraft) => void;
  step: GuidedStep;
  onStep: (step: GuidedStep) => void;
  onSwitchToText: () => void;
  review: ReactNode;
}) {
  const baseId = useId();
  const index = STEPS.findIndex((s) => s.id === step);
  const needs = stepNeeds(step, draft);
  const edit = (next: StrategyDraft) =>
    onChange({ ...next, authoring: { ...next.authoring, edited: true } });

  return (
    <div className="flex flex-col gap-6">
      <nav aria-label="Strategy builder steps">
        <ol className="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-6">
          {STEPS.map((s, i) => {
            const done = i < index && stepNeeds(s.id, draft).length === 0;
            return (
              <li key={s.id}>
                <button
                  type="button"
                  onClick={() => onStep(s.id)}
                  aria-current={s.id === step ? "step" : undefined}
                  className={`flex w-full flex-col items-start rounded-lg border px-3 py-2 text-left transition-colors ${
                    s.id === step
                      ? "border-primary bg-surface-container-high"
                      : "border-outline-variant hover:bg-surface-container"
                  }`}
                >
                  <span className="label-caps flex items-center gap-1 text-on-surface-variant">
                    {done ? <Check className="h-3 w-3 text-success" aria-hidden /> : null}
                    Step {i + 1}
                  </span>
                  <span className="text-[13px] font-medium text-on-surface">{s.title}</span>
                </button>
              </li>
            );
          })}
        </ol>
      </nav>

      <section aria-labelledby={`${baseId}-step`} className="flex flex-col gap-4">
        <header>
          <h2 id={`${baseId}-step`} className="font-display text-lg font-semibold text-on-surface">
            {STEPS[index]!.title}
          </h2>
          <p className="text-[13px] text-on-surface-variant">{STEPS[index]!.hint}</p>
        </header>

        {step === "basics" ? (
          <div className="grid gap-4 sm:grid-cols-2">
            <div className="flex flex-col gap-2 sm:col-span-2">
              <Label htmlFor={`${baseId}-name`}>Strategy name</Label>
              <Input
                id={`${baseId}-name`}
                value={draft.name}
                maxLength={120}
                onChange={(e) => edit({ ...draft, name: e.target.value })}
              />
            </div>
            <div className="flex flex-col gap-2">
              <Label htmlFor={`${baseId}-instrument`}>Instrument</Label>
              <Select
                value={draft.instruments[0] ?? ""}
                onValueChange={(v) => edit(setInstrument(draft, v))}
              >
                <SelectTrigger id={`${baseId}-instrument`}>
                  <SelectValue placeholder="Choose an instrument" />
                </SelectTrigger>
                <SelectContent>
                  <SelectGroup>
                    <SelectLabel>Backtestable in the MVP (forex, crypto)</SelectLabel>
                    {INSTRUMENT_SUPPORT.filter((e) => e.mvpBacktestable).map((e) => (
                      <SelectItem key={e.instrument} value={e.instrument}>
                        {e.instrument} · {e.market}
                      </SelectItem>
                    ))}
                  </SelectGroup>
                  <SelectGroup>
                    <SelectLabel>Outside MVP coverage (runs, not MVP-validated)</SelectLabel>
                    {INSTRUMENT_SUPPORT.filter((e) => !e.mvpBacktestable).map((e) => (
                      <SelectItem key={e.instrument} value={e.instrument}>
                        {e.instrument} · {e.market}
                      </SelectItem>
                    ))}
                  </SelectGroup>
                </SelectContent>
              </Select>
            </div>
            <div className="flex flex-col gap-2">
              <Label htmlFor={`${baseId}-timeframe`}>Timeframe</Label>
              <Select
                value={draft.timeframe ?? ""}
                onValueChange={(v) => edit(setTimeframe(draft, v as Timeframe))}
              >
                <SelectTrigger id={`${baseId}-timeframe`}>
                  <SelectValue placeholder="Choose a timeframe" />
                </SelectTrigger>
                <SelectContent>
                  {TIMEFRAME_CHOICES.map((c) => (
                    <SelectItem key={c.value} value={c.value}>
                      {c.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          </div>
        ) : null}

        {step === "context" ? (
          <div className="flex flex-col gap-3">
            <fieldset className="flex flex-col gap-2">
              <legend className="text-[13px] font-medium text-on-surface">
                Sessions the strategy may trade in
              </legend>
              <p className="text-[12px] text-on-surface-variant">
                Leave all unticked to allow every session.
              </p>
              <div className="flex flex-wrap gap-4">
                {SESSION_CHOICES.map((c) => {
                  const checked = draft.sessions.includes(c.value as Session);
                  return (
                    <label
                      key={c.value}
                      className="flex items-center gap-2 text-[13px] text-on-surface"
                    >
                      <Checkbox
                        checked={checked}
                        onCheckedChange={(on) =>
                          edit({
                            ...draft,
                            sessions: on
                              ? [...draft.sessions, c.value as Session]
                              : draft.sessions.filter((s) => s !== c.value),
                          })
                        }
                      />
                      {c.label}
                    </label>
                  );
                })}
              </div>
            </fieldset>
            <p className="rounded-lg border border-outline-variant p-3 text-[12.5px] text-on-surface-variant">
              Day-of-week filters are not offered: the backtest engine cannot apply them yet, and a
              block it cannot test would be dropped from your strategy without you knowing.
            </p>
          </div>
        ) : null}

        {step === "entry" ? (
          <div className="flex flex-col gap-3">
            <p className="text-[12.5px] text-on-surface-variant">
              Rules joined with <strong>AND</strong> must all hold. Starting a rule with{" "}
              <strong>OR</strong> begins an alternative group. Each group, when true, enters a
              position.
            </p>
            <ConditionBuilder
              label="Entry conditions"
              conditions={draft.entryConditions}
              onChange={(next) => edit({ ...draft, entryConditions: next })}
            />
            {draft.entryConditions.length ? (
              <div className="rounded-lg border border-outline-variant p-3 text-[12.5px] text-on-surface-variant">
                <span className="label-caps">How this reads</span>
                <ul className="mt-1 flex flex-col gap-1">
                  {andGroups(draft.entryConditions).map((group, i) => (
                    <li key={group.map((c) => c.id).join("-")}>
                      {i > 0 ? "OR " : "IF "}
                      {group.map((c) => phraseCondition(c)).join(" AND ")}
                    </li>
                  ))}
                </ul>
              </div>
            ) : null}
          </div>
        ) : null}

        {step === "exit" ? (
          <div className="flex flex-col gap-4">
            <DistanceField
              id={`${baseId}-stop`}
              label="Stop-loss"
              text={draft.risk.stopLoss}
              onChange={(text) => edit({ ...draft, risk: { ...draft.risk, stopLoss: text } })}
              kinds={[
                { value: "none", label: "Not set (engine uses 1.5x ATR(14))" },
                { value: "atr", label: "ATR multiple" },
                { value: "pips", label: "Fixed pips" },
                { value: "percent", label: "Percent of price" },
                { value: "swing", label: "Beyond the recent swing point" },
              ]}
              help="Position size is risk divided by stop distance, so the stop moves every result."
            />
            <DistanceField
              id={`${baseId}-target`}
              label="Take-profit"
              text={draft.risk.takeProfit}
              onChange={(text) => edit({ ...draft, risk: { ...draft.risk, takeProfit: text } })}
              kinds={[
                { value: "none", label: "Not set (engine uses 2R)" },
                { value: "r", label: "Multiple of risk (R)" },
                { value: "pips", label: "Fixed pips" },
                { value: "percent", label: "Percent of price" },
              ]}
              help="The target decides most of a backtest's result."
            />
            <fieldset
              className="flex flex-col gap-3 rounded-lg border border-outline-variant p-3"
              data-testid="time-exits"
            >
              <legend className="px-1 text-[13px] font-medium text-on-surface">
                Time-based exits (optional)
              </legend>
              <div className="flex flex-col gap-1.5">
                <Label htmlFor={`${baseId}-maxbars`}>Close the trade after this many bars</Label>
                <Input
                  id={`${baseId}-maxbars`}
                  inputMode="numeric"
                  className="sm:w-32"
                  placeholder="No limit"
                  value={
                    draft.risk.maxBarsInTrade === null ? "" : String(draft.risk.maxBarsInTrade)
                  }
                  onChange={(e) => {
                    const raw = e.target.value.replace(/[^0-9]/g, "");
                    edit({
                      ...draft,
                      risk: { ...draft.risk, maxBarsInTrade: raw === "" ? null : Number(raw) },
                    });
                  }}
                  aria-describedby={`${baseId}-maxbars-help`}
                />
                <p id={`${baseId}-maxbars-help`} className="text-[12px] text-on-surface-variant">
                  Counted from the entry bar; the trade closes at that bar's close unless its stop
                  or target is hit first.
                </p>
              </div>
              <label className="flex items-start gap-2 text-[13px] text-on-surface">
                <Checkbox
                  checked={draft.risk.flatAtUtcDayEnd}
                  onCheckedChange={(on) =>
                    edit({ ...draft, risk: { ...draft.risk, flatAtUtcDayEnd: on === true } })
                  }
                />
                <span>
                  Close any open trade at the end of the day — the day ends at 00:00 UTC, not in
                  your local time zone.
                </span>
              </label>
              <p className="text-[12px] text-on-surface-variant">
                Exits at a clock time or on a given weekday are not offered: the engine cannot test
                them.
              </p>
            </fieldset>
            <ConditionBuilder
              label="Exit signals (optional)"
              conditions={draft.exitConditions}
              onChange={(next) => edit({ ...draft, exitConditions: next })}
            />
          </div>
        ) : null}

        {step === "risk" ? (
          <div className="grid gap-4 sm:grid-cols-2">
            <div className="flex flex-col gap-2">
              <Label htmlFor={`${baseId}-risk`}>Risk per trade (%) — optional</Label>
              <Input
                id={`${baseId}-risk`}
                inputMode="decimal"
                value={draft.risk.riskPerTradePct ?? ""}
                onChange={(e) =>
                  edit({
                    ...draft,
                    risk: { ...draft.risk, riskPerTradePct: optionalNumber(e.target.value) },
                  })
                }
                aria-describedby={`${baseId}-risk-help`}
              />
              <p id={`${baseId}-risk-help`} className="text-[12px] text-on-surface-variant">
                Declared with the strategy. Leave empty to set it on each run instead.
              </p>
            </div>
            <div className="flex flex-col gap-2">
              <Label htmlFor={`${baseId}-dll`}>Daily loss limit (%) — optional</Label>
              <Input
                id={`${baseId}-dll`}
                inputMode="decimal"
                value={draft.risk.maxDailyLossPct ?? ""}
                onChange={(e) =>
                  edit({
                    ...draft,
                    risk: { ...draft.risk, maxDailyLossPct: optionalNumber(e.target.value) },
                  })
                }
                aria-describedby={`${baseId}-dll-help`}
              />
              <p id={`${baseId}-dll-help`} className="text-[12px] text-on-surface-variant">
                The engine stops opening trades for the day once this is lost. Empty means no limit.
              </p>
            </div>
            <p className="text-[12px] text-on-surface-variant sm:col-span-2">
              The engine models one open position per instrument at a time.
            </p>
          </div>
        ) : null}

        {step === "review" ? review : null}

        {step !== "review" ? (
          <p aria-live="polite" className="text-[12.5px] text-on-surface-variant">
            {needs.length ? `Still needed here: ${needs.join(", ")}.` : "This step is complete."}
          </p>
        ) : null}
      </section>

      <div className="flex flex-wrap items-center justify-between gap-2">
        <Button
          variant="outline"
          onClick={() => onStep(STEPS[Math.max(0, index - 1)]!.id)}
          disabled={index === 0}
        >
          <ArrowLeft className="h-4 w-4" /> Back
        </Button>
        <Button variant="ghost" onClick={onSwitchToText}>
          <MessageSquareText className="h-4 w-4" /> Continue by describing it instead
        </Button>
        {step !== "review" ? (
          <Button onClick={() => onStep(STEPS[index + 1]!.id)}>
            Next <ArrowRight className="h-4 w-4" />
          </Button>
        ) : null}
      </div>
    </div>
  );
}
