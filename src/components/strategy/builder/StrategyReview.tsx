import { useId, useMemo, useState } from "react";
import { AlertTriangle, CheckCircle2, Loader2, ShieldCheck } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Label } from "@/components/ui/label";
import { phraseCondition } from "@/lib/strategy/ruleLanguage";
import {
  DISPOSITION_LABELS,
  dispositionsPayload,
  readiness,
  type Disposition,
  type DispositionValue,
  type ReviewItem,
} from "@/lib/strategy/confirmation";
import type { StrategyCondition } from "@/lib/types";
import { andGroups } from "@/lib/strategy/draft";

/**
 * The one review-and-confirm screen both builder modes converge on (AC-SB-18/19/20), and
 * the strategy page uses for an unconfirmed saved version.
 *
 * It renders the complete definition in words — the instrument and timeframe, the entry
 * logic as IF / AND / OR groups ending in THEN, the exits, the stop, target and risk — and
 * every open item with an explicit choice of disposition. Confirming needs every item
 * decided, no blocking item left, and the attestation ticked. Confirmation is never
 * implied by finishing a mode, a parser run or an empty question list.
 */
export interface ReviewDefinition {
  name: string;
  description: string;
  market: string;
  instruments: string[];
  timeframe: string | null;
  sessions: string[];
  entryConditions: StrategyCondition[];
  exitConditions: StrategyCondition[];
  stopLoss: string;
  takeProfit: string;
  riskPerTradePct: number | null;
  maxDailyLossPct: number | null;
  maxBarsInTrade: number | null;
  flatAtUtcDayEnd: boolean;
}

function RuleGroups({ conditions, empty }: { conditions: StrategyCondition[]; empty: string }) {
  const groups = andGroups(conditions);
  if (groups.length === 0) return <p className="text-[13px] text-on-surface-variant">{empty}</p>;
  return (
    <ol className="flex flex-col gap-2" aria-label="Rule groups">
      {groups.map((group, index) => (
        <li key={group.map((c) => c.id).join("-")} className="flex flex-col gap-2">
          {index > 0 ? (
            <span className="label-caps self-start rounded border border-outline-variant px-2 py-0.5 text-on-surface-variant">
              Or
            </span>
          ) : null}
          <div className="rounded-lg border border-outline-variant bg-surface-container p-3">
            <span className="label-caps text-on-surface-variant">
              {group.length > 1 ? "All of these" : "This"}
            </span>
            <ul className="mt-1.5 flex flex-col gap-1">
              {group.map((condition, position) => (
                <li key={condition.id} className="text-[13.5px] text-on-surface">
                  <span className="mr-1.5 font-semibold text-on-surface-variant">
                    {position === 0 ? "IF" : "AND"}
                  </span>
                  {phraseCondition(condition)}
                </li>
              ))}
            </ul>
          </div>
        </li>
      ))}
    </ol>
  );
}

export function StrategyReview({
  definition,
  items,
  preset = {},
  provenance,
  busy,
  error,
  primaryLabel,
  onConfirm,
  secondary,
  onEdit,
}: {
  definition: ReviewDefinition;
  items: ReviewItem[];
  preset?: Readonly<Record<string, DispositionValue>>;
  provenance?: string;
  busy: boolean;
  error?: string | null;
  primaryLabel: string;
  onConfirm: (dispositions: Disposition[]) => void;
  secondary?: { label: string; onClick: () => void };
  onEdit?: (section: "basics" | "context" | "entry" | "exit" | "risk") => void;
}) {
  const baseId = useId();
  const [chosen, setChosen] = useState<Record<string, DispositionValue | undefined>>(() => ({
    ...preset,
  }));
  const [attested, setAttested] = useState(false);
  const state = useMemo(() => readiness(items, chosen, attested), [items, chosen, attested]);
  const instrument = definition.instruments.join(", ") || "Not chosen";

  return (
    <section aria-labelledby={`${baseId}-title`} className="flex flex-col gap-6">
      <header className="flex flex-col gap-1">
        <h2 id={`${baseId}-title`} className="font-display text-xl font-semibold text-on-surface">
          Review {definition.name ? `“${definition.name}”` : "your strategy"}
        </h2>
        {provenance ? <p className="text-[12.5px] text-on-surface-variant">{provenance}</p> : null}
      </header>

      <dl className="grid gap-3 sm:grid-cols-2">
        {(
          [
            [
              "Instrument",
              `${instrument}${definition.market ? ` · ${definition.market}` : ""}`,
              "basics",
            ],
            ["Timeframe", definition.timeframe ?? "Not chosen", "basics"],
            [
              "Sessions allowed",
              definition.sessions.length ? definition.sessions.join(", ") : "Every session",
              "context",
            ],
            [
              "Stop-loss",
              definition.stopLoss || "Not set — the engine's 1.5x ATR(14) would be used",
              "exit",
            ],
            [
              "Take-profit",
              definition.takeProfit || "Not set — the engine's 2R would be used",
              "exit",
            ],
            [
              "Time-based exits",
              [
                definition.maxBarsInTrade !== null
                  ? `close after ${definition.maxBarsInTrade} bars`
                  : null,
                definition.flatAtUtcDayEnd ? "close at the end of the UTC day" : null,
              ]
                .filter(Boolean)
                .join("; ") || "None",
              "exit",
            ],
            [
              "Risk per trade",
              definition.riskPerTradePct
                ? `${definition.riskPerTradePct}% (declared)`
                : "Not declared — set per run",
              "risk",
            ],
            [
              "Daily loss limit",
              definition.maxDailyLossPct ? `${definition.maxDailyLossPct}%` : "None",
              "risk",
            ],
          ] as const
        ).map(([label, value, section]) => (
          <div key={label} className="rounded-lg border border-outline-variant p-3">
            <dt className="label-caps flex items-center justify-between text-on-surface-variant">
              {label}
              {onEdit ? (
                <button
                  type="button"
                  className="text-[12px] font-medium normal-case tracking-normal text-primary underline-offset-2 hover:underline"
                  onClick={() => onEdit(section)}
                >
                  Edit<span className="sr-only"> {label}</span>
                </button>
              ) : null}
            </dt>
            <dd className="mt-1 text-[13.5px] text-on-surface">{value}</dd>
          </div>
        ))}
      </dl>

      <div className="flex flex-col gap-2">
        <h3 className="label-caps text-on-surface-variant">Entry logic</h3>
        <RuleGroups conditions={definition.entryConditions} empty="No entry rules yet." />
        <p className="rounded-lg border border-primary/60 bg-surface-container-high px-3 py-2 text-[13.5px] text-on-surface">
          <span className="mr-1.5 font-semibold">THEN</span>
          {definition.instruments[0]
            ? `enter a ${definition.instruments[0]} position`
            : "enter a position — no instrument chosen"}
        </p>
      </div>

      <div className="flex flex-col gap-2">
        <h3 className="label-caps text-on-surface-variant">Exit signals</h3>
        <RuleGroups
          conditions={definition.exitConditions}
          empty="No exit signals — trades end at the stop or target."
        />
      </div>

      {definition.description ? (
        <details className="rounded-lg border border-outline-variant p-3">
          <summary className="cursor-pointer text-[13px] font-medium text-on-surface">
            Your description, as written
          </summary>
          <p className="mt-2 whitespace-pre-wrap text-[13px] text-on-surface-variant">
            {definition.description}
          </p>
        </details>
      ) : null}

      <div className="flex flex-col gap-3">
        <h3 className="label-caps text-on-surface-variant">
          Decide each open item ({items.length})
        </h3>
        {items.length === 0 ? (
          <p className="flex items-center gap-2 text-[13px] text-on-surface-variant">
            <CheckCircle2 className="h-4 w-4 text-success" /> Nothing open: every stated rule is
            testable.
          </p>
        ) : (
          <ul className="flex flex-col gap-3">
            {items.map((item) => {
              const groupName = `${baseId}-${item.key}`;
              return (
                <li
                  key={item.key}
                  className={`rounded-lg border p-3 ${item.blocking ? "border-destructive" : "border-outline-variant"}`}
                >
                  <p className="text-[13.5px] font-medium text-on-surface">
                    {item.blocking ? (
                      <AlertTriangle className="mr-1 inline h-4 w-4 text-destructive" aria-hidden />
                    ) : null}
                    {item.subject}
                  </p>
                  <p className="mt-0.5 text-[12.5px] text-on-surface-variant">{item.detail}</p>
                  {item.blocking ? (
                    <p className="mt-2 text-[12.5px] font-medium text-destructive">
                      Must be fixed before this version can be confirmed for backtesting.
                    </p>
                  ) : (
                    <fieldset className="mt-2 flex flex-col gap-1.5">
                      <legend className="sr-only">How to treat “{item.subject}”</legend>
                      {item.options.map((option) => (
                        <label
                          key={option}
                          className="flex items-center gap-2 text-[13px] text-on-surface"
                        >
                          <input
                            type="radio"
                            name={groupName}
                            value={option}
                            checked={chosen[item.key] === option}
                            onChange={() =>
                              setChosen((current) => ({ ...current, [item.key]: option }))
                            }
                          />
                          {DISPOSITION_LABELS[option]}
                        </label>
                      ))}
                    </fieldset>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </div>

      <div className="flex items-start gap-2 rounded-lg border border-outline-variant p-3">
        <Checkbox
          id={`${baseId}-attest`}
          checked={attested}
          onCheckedChange={(value) => setAttested(value === true)}
          aria-describedby={`${baseId}-attest-help`}
        />
        <div>
          <Label htmlFor={`${baseId}-attest`} className="text-[13.5px] text-on-surface">
            This is my strategy, exactly as shown above.
          </Label>
          <p id={`${baseId}-attest-help`} className="text-[12px] text-on-surface-variant">
            Confirming records this exact version. Any later change creates a new version that needs
            its own confirmation.
          </p>
        </div>
      </div>

      <div aria-live="polite" className="text-[13px]">
        {error ? (
          <p role="alert" className="text-destructive">
            {error}
          </p>
        ) : !state.ready ? (
          <p className="text-on-surface-variant">
            {state.blocking.length
              ? `${state.blocking.length} item${state.blocking.length === 1 ? "" : "s"} must be fixed first.`
              : state.undecided.length
                ? `${state.undecided.length} item${state.undecided.length === 1 ? "" : "s"} still need a decision.`
                : "Tick the confirmation above to continue."}
          </p>
        ) : null}
      </div>

      <div className="flex flex-col gap-2 sm:flex-row">
        <Button
          onClick={() => onConfirm(dispositionsPayload(items, chosen))}
          disabled={!state.ready || busy}
          className="sm:flex-1"
        >
          {busy ? (
            <Loader2 className="h-4 w-4 animate-spin" />
          ) : (
            <ShieldCheck className="h-4 w-4" />
          )}
          {primaryLabel}
        </Button>
        {secondary ? (
          <Button variant="outline" onClick={secondary.onClick} disabled={busy}>
            {secondary.label}
          </Button>
        ) : null}
      </div>
    </section>
  );
}
