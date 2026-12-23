import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Save } from "lucide-react";
import { AppShell } from "@/components/layout/AppShell";
import { FactList, PageHeader } from "@/components/ui/report";
import { Field, FormSection } from "@/components/ui/form-section";
import { Segmented } from "@/components/ui/segmented";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { journalService, strategyService } from "@/lib/services";
import { journalAttributionService } from "@/lib/services/journalAttributionService";
import { JOURNAL_ATTRIBUTION_UI_ENABLED } from "@/lib/journalAttribution/flag";
import { explainWriteError } from "@/lib/journalAttribution/attribution";
import { TradeTimeFields } from "@/components/journal/attribution/TradeTimeFields";
import {
  browserZone,
  resolveDeclared,
  type ZoneDeclaration,
} from "@/components/journal/attribution/timeInput";
import { VersionPicker } from "@/components/journal/attribution/VersionPicker";
import { invalidateAfterJournalChange } from "@/lib/queryInvalidation";
import { phraseCondition } from "@/lib/strategy/ruleLanguage";
import type { Direction, Session, TradeOutcome } from "@/lib/types";
import { currency, rMultiple } from "@/lib/format";
import { cn } from "@/lib/utils";
import { toast } from "sonner";

export const Route = createFileRoute("/journal/new")({
  head: () => ({
    meta: [
      { title: "Log a trade — FortaFlow" },
      {
        name: "description",
        content:
          "Record entry, exit, size, session and which strategy rules you followed to get an adherence score and a review measured against your own history.",
      },
      { property: "og:title", content: "Log a trade — FortaFlow" },
      {
        property: "og:description",
        content: "Score your execution against your own strategy rules.",
      },
    ],
  }),
  component: NewJournalEntry,
});

const sessions: Session[] = ["Asia", "London", "New York", "Sydney"];
const instruments = ["EUR/USD", "GBP/USD", "USD/JPY", "XAU/USD", "BTC/USD", "ETH/USD", "US100"];

function NewJournalEntry() {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const { data: strategies } = useQuery({
    queryKey: ["strategies"],
    queryFn: () => strategyService.list(),
  });

  const [instrument, setInstrument] = useState("EUR/USD");
  const [direction, setDirection] = useState<Direction>("long");
  const [session, setSession] = useState<Session>("London");
  const [strategyId, setStrategyId] = useState("");
  // Zeroes rather than a plausible-looking trade. These fields used to open on a
  // 0.50-lot EUR/USD long from 1.0850 to 1.0895 for $450, which is a complete
  // fictional trade sitting behind a Save button — and the one number a trader would
  // not think to check is the one they never typed.
  const [entry, setEntry] = useState(0);
  const [exit, setExit] = useState(0);
  const [positionSize, setPositionSize] = useState(0);
  const [riskPct, setRiskPct] = useState(0);
  const [rMultipleValue, setRMultiple] = useState(0);
  const [pnl, setPnl] = useState(0);
  const [notes, setNotes] = useState("");
  const [marketConditions, setMarketConditions] = useState("");
  const [saving, setSaving] = useState(false);

  // SPR-08, only with VITE_JOURNAL_ATTRIBUTION_UI_ENABLED: when the trade happened (as a
  // wall clock plus the zone it was read in), the risk actually taken, the initial stop
  // and the exact confirmed version it was taken under. Off: none of this is shown or sent.
  const attribution = JOURNAL_ATTRIBUTION_UI_ENABLED;
  const [enteredLocal, setEnteredLocal] = useState("");
  const [exitedLocal, setExitedLocal] = useState("");
  const [zone, setZone] = useState<ZoneDeclaration>(() => ({ kind: "iana", zone: browserZone() }));
  const [actualRisk, setActualRisk] = useState("");
  const [stopPrice, setStopPrice] = useState("");
  const [versionId, setVersionId] = useState("");
  const { data: strategyDetail } = useQuery({
    queryKey: ["strategy", strategyId],
    queryFn: () => strategyService.get(strategyId),
    enabled: attribution && strategyId !== "",
  });
  const enteredResolved = attribution ? resolveDeclared(enteredLocal, zone) : undefined;
  const exitedResolved = attribution ? resolveDeclared(exitedLocal, zone) : undefined;
  const enteredAt = enteredResolved?.ok ? enteredResolved.instant : null;

  const strategy = strategies?.find((s) => s.id === strategyId);
  // `phraseCondition` rather than the triple, because a rule the trader wrote as a sentence
  // carries an empty subject and value — assembling those by hand puts a blank checkbox on
  // this form and then persists that blank string into `rulesFollowed`, where it is the
  // record of which rule was kept. Two written rules would also produce the same empty
  // string, and this list is keyed and diffed by label, so they would collide into one.
  const ruleList = strategy
    ? strategy.entryConditions.map((c) => phraseCondition(c))
    : [
        "Traded the planned setup",
        "Respected the stop loss",
        "Correct position size",
        "In-session entry",
      ];
  const [broken, setBroken] = useState<string[]>([]);

  const outcome: TradeOutcome = pnl > 0 ? "win" : pnl < 0 ? "loss" : "breakeven";
  const adherenceScore = Math.round(((ruleList.length - broken.length) / ruleList.length) * 100);

  async function save() {
    // Guarded because the fields now open at zero: without this, Save on an untouched
    // form writes a real journal row for a trade of no size at no price, which then
    // counts as a breakeven in the win rate and as a data point in every average.
    if (entry === 0 || exit === 0 || positionSize === 0) {
      toast.error("Fill in the entry price, exit price and position size before saving.");
      return;
    }
    const risk = actualRisk.trim() === "" ? null : Number(actualRisk);
    const stop = stopPrice.trim() === "" ? null : Number(stopPrice);
    if (attribution) {
      if (!enteredResolved || !enteredResolved.ok) {
        toast.error("Enter a valid entry time in a valid time zone before saving.");
        return;
      }
      if (exitedResolved && !exitedResolved.ok) {
        toast.error("The exit time is not valid in that time zone.");
        return;
      }
      if (risk !== null && !(risk > 0 && risk <= 100)) {
        toast.error("Risk taken must be more than 0% and at most 100%.");
        return;
      }
      if (stop !== null && !(direction === "long" ? stop < entry && stop > 0 : stop > entry)) {
        toast.error("The initial stop must be on the loss side of the entry price.");
        return;
      }
    }
    setSaving(true);
    try {
      const draft = {
        date: attribution
          ? exitedResolved?.ok
            ? exitedResolved.instant
            : enteredAt!
          : new Date().toISOString(),
        instrument,
        direction,
        ...(strategy ? { strategyId: strategy.id } : {}),
        strategyName: strategy?.name ?? "Discretionary",
        entry,
        exit,
        positionSize,
        riskPct,
        rMultiple: rMultipleValue,
        pnl,
        outcome,
        session,
        adherenceScore,
        rulesFollowed: ruleList.map((rule) => ({ rule, followed: !broken.includes(rule) })),
        notes,
        marketConditions,
      };
      if (attribution) {
        await journalAttributionService.createManual(
          { ...draft, riskPct: risk ?? 0 },
          {
            enteredLocal,
            exitedLocal: exitedLocal === "" ? null : exitedLocal,
            timeZoneKind: zone.kind,
            timeZone: zone.kind === "utc" ? "UTC" : zone.zone,
            actualRiskPct: risk,
            stopPrice: stop,
            strategyVersionId: strategy && versionId !== "" ? versionId : null,
          },
        );
      } else {
        await journalService.create(draft);
      }
      toast.success("Trade logged");
      // The journal is the only table any of this comes from: the list we are about to
      // navigate to, its own stats panel, the dashboard, the analytics view and all
      // three adherence views are each derived from it on read.
      await invalidateAfterJournalChange(queryClient);
      navigate({ to: "/journal" });
    } catch (error) {
      if (!attribution) throw error;
      toast.error(explainWriteError(error as { message?: string; hint?: string; code?: string }));
    } finally {
      setSaving(false);
    }
  }

  const followed = ruleList.length - broken.length;
  const numberFields: [string, string, number, (n: number) => void, number, boolean][] = [
    ["entry-price", "Entry price", entry, setEntry, 0.0001, true],
    ["exit-price", "Exit price", exit, setExit, 0.0001, true],
    ["position-size", "Position size (lots)", positionSize, setPositionSize, 0.01, true],
  ];
  const resultFields: [string, string, number, (n: number) => void, number][] = [
    ["pnl", "P&L (USD)", pnl, setPnl, 1],
    ["r-multiple", "R multiple", rMultipleValue, setRMultiple, 0.1],
    // With attribution on, the risk taken is entered (optionally, blank = not recorded) in
    // the "Timing and plan" section instead, so this legacy field is not shown twice.
    ...(attribution
      ? []
      : ([["risk-pct", "Risk (%)", riskPct, setRiskPct, 0.1]] as [
          string,
          string,
          number,
          (n: number) => void,
          number,
        ][])),
  ];

  return (
    <AppShell title="Log Trade">
      <div className="flex flex-col gap-8">
        <PageHeader
          back={{ to: "/journal", label: "Back to journal" }}
          eyebrow="Journal"
          title="Log a trade"
          meta="Record the execution, then tick any rule you broke. Adherence is scored from that checklist."
        />

        <form
          className="grid gap-8 xl:grid-cols-[minmax(0,1fr)_320px]"
          onSubmit={(event) => {
            event.preventDefault();
            void save();
          }}
        >
          <div className="flex min-w-0 flex-col gap-8">
            <FormSection
              id="trade"
              step={1}
              title="The trade"
              description="What you traded, which way, and under which plan."
            >
              <div className="grid gap-5 md:grid-cols-2">
                <Field label="Instrument" htmlFor="instrument">
                  <Select value={instrument} onValueChange={setInstrument}>
                    <SelectTrigger id="instrument">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {instruments.map((i) => (
                        <SelectItem key={i} value={i}>
                          {i}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </Field>
                <Field
                  label="Strategy"
                  htmlFor="strategy"
                  hint={strategy ? undefined : "None picked: logged as discretionary."}
                >
                  <Select
                    value={strategyId}
                    onValueChange={(id) => {
                      setStrategyId(id);
                      setVersionId("");
                    }}
                  >
                    <SelectTrigger id="strategy">
                      <SelectValue placeholder="Discretionary" />
                    </SelectTrigger>
                    <SelectContent>
                      {(strategies ?? []).map((s) => (
                        <SelectItem key={s.id} value={s.id}>
                          {s.name}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </Field>
                <Field label="Direction" labelId="direction-label">
                  <Segmented
                    labelledBy="direction-label"
                    fullWidth
                    value={direction}
                    onChange={setDirection}
                    options={[
                      { value: "long", label: "Long" },
                      { value: "short", label: "Short" },
                    ]}
                  />
                </Field>
                <Field label="Session" labelId="session-label">
                  <Segmented
                    labelledBy="session-label"
                    fullWidth
                    value={session}
                    onChange={setSession}
                    options={sessions.map((s) => ({ value: s, label: s }))}
                  />
                </Field>
              </div>
            </FormSection>

            {attribution ? (
              <FormSection
                id="timing"
                title="Timing and plan"
                description="When the trade happened, in the zone you read the times in, and what you planned. The database converts the times to UTC and refuses a time that never happened or happened twice."
              >
                <div className="grid gap-5">
                  <TradeTimeFields
                    entered={enteredLocal}
                    exited={exitedLocal}
                    zone={zone}
                    onEntered={setEnteredLocal}
                    onExited={setExitedLocal}
                    onZone={setZone}
                  />
                  <div className="grid gap-5 md:grid-cols-2">
                    <Field
                      label="Risk taken (% of equity)"
                      htmlFor="actual-risk"
                      hint="Leave blank if you did not record it."
                    >
                      <Input
                        id="actual-risk"
                        type="number"
                        inputMode="decimal"
                        step={0.001}
                        value={actualRisk}
                        onChange={(e) => setActualRisk(e.target.value)}
                        className="data-mono tabular-nums"
                      />
                    </Field>
                    <Field
                      label="Initial stop price"
                      htmlFor="stop-price"
                      hint="Where the stop was when you entered. Blank if none."
                    >
                      <Input
                        id="stop-price"
                        type="number"
                        inputMode="decimal"
                        step="any"
                        value={stopPrice}
                        onChange={(e) => setStopPrice(e.target.value)}
                        className="data-mono tabular-nums"
                      />
                    </Field>
                  </div>
                  <VersionPicker
                    versions={strategyDetail?.versions ?? []}
                    enteredAt={enteredAt}
                    value={versionId}
                    onChange={setVersionId}
                    disabledReason={
                      strategy
                        ? undefined
                        : "Pick a strategy first to attribute this trade to one of its versions."
                    }
                  />
                </div>
              </FormSection>
            ) : null}

            <FormSection
              id="execution"
              step={2}
              title="Execution"
              description="Required. A trade with no price or size is not saved."
            >
              <div className="grid gap-5 sm:grid-cols-3">
                {numberFields.map(([id, label, value, setter, step, required]) => (
                  <Field key={id} label={label} htmlFor={id} required={required}>
                    <Input
                      id={id}
                      type="number"
                      inputMode="decimal"
                      step={step}
                      value={value}
                      aria-required={required}
                      onChange={(e) => setter(Number(e.target.value))}
                      className="data-mono tabular-nums"
                    />
                  </Field>
                ))}
              </div>
            </FormSection>

            <FormSection
              id="result"
              step={3}
              title="Result and risk"
              description="The outcome is read from the P&L sign."
            >
              <div className="grid gap-5 sm:grid-cols-3">
                {resultFields.map(([id, label, value, setter, step]) => (
                  <Field key={id} label={label} htmlFor={id}>
                    <Input
                      id={id}
                      type="number"
                      inputMode="decimal"
                      step={step}
                      value={value}
                      onChange={(e) => setter(Number(e.target.value))}
                      className="data-mono tabular-nums"
                    />
                  </Field>
                ))}
              </div>
            </FormSection>

            <FormSection
              id="rules"
              step={4}
              title="Rule check"
              description={
                strategy
                  ? `The entry rules of ${strategy.name}. Tick any you broke.`
                  : "A general checklist. Pick a strategy to check against its own rules."
              }
              aside={
                <span className="data-mono type-meta text-on-surface-variant tabular-nums">
                  {followed}/{ruleList.length} kept
                </span>
              }
              bodyClassName="p-0 md:p-0"
            >
              <ul className="divide-y divide-outline-variant">
                {ruleList.map((rule) => {
                  const isBroken = broken.includes(rule);
                  return (
                    <li key={rule}>
                      <label
                        htmlFor={`rule-${rule}`}
                        className="flex cursor-pointer items-start gap-3 px-4 py-3 transition-colors hover:bg-surface-container md:px-5"
                      >
                        <Checkbox
                          id={`rule-${rule}`}
                          checked={isBroken}
                          onCheckedChange={(checked) =>
                            setBroken((prev) =>
                              checked ? [...prev, rule] : prev.filter((r) => r !== rule),
                            )
                          }
                          className="mt-0.5 shrink-0"
                        />
                        <span
                          className={cn(
                            "min-w-0 flex-1 type-value",
                            isBroken ? "text-on-surface" : "text-on-surface-variant",
                          )}
                        >
                          {rule}
                        </span>
                        {isBroken ? (
                          <span className="shrink-0 label-caps text-destructive">Broken</span>
                        ) : null}
                      </label>
                    </li>
                  );
                })}
              </ul>
            </FormSection>

            <FormSection
              id="review"
              step={5}
              title="Review"
              description="Optional, and the part you will read again."
            >
              <div className="grid gap-5">
                <Field label="Notes" htmlFor="notes">
                  <Textarea
                    id="notes"
                    rows={4}
                    value={notes}
                    onChange={(e) => setNotes(e.target.value)}
                    placeholder="What did you see, and why did you take it?"
                    className="resize-y"
                  />
                </Field>
                <Field label="Market conditions" htmlFor="context">
                  <Textarea
                    id="context"
                    rows={2}
                    value={marketConditions}
                    onChange={(e) => setMarketConditions(e.target.value)}
                    placeholder="Volatility, news, session behaviour…"
                    className="resize-y"
                  />
                </Field>
              </div>
            </FormSection>
          </div>

          {/* The live read of what is about to be saved, beside the fields on wide screens. */}
          <aside aria-label="Trade summary" className="min-w-0 xl:sticky xl:top-20 xl:self-start">
            <div className="flex flex-col gap-5 rounded-lg border border-outline-variant bg-surface-container-lowest p-5">
              <div className="flex items-baseline justify-between gap-3">
                <span className="label-caps text-on-surface-variant">Summary</span>
                <span className="data-mono type-meta text-on-surface-variant">
                  {instrument} · {direction === "long" ? "Long" : "Short"} · {session}
                </span>
              </div>
              <div>
                <span className="label-caps text-on-surface-variant">Adherence</span>
                <p className="mt-1 type-metric text-on-surface tabular-nums">{adherenceScore}%</p>
                <div
                  className="mt-2 h-1.5 overflow-hidden rounded-full bg-surface-container-high"
                  aria-hidden="true"
                >
                  <div
                    className="h-full rounded-full bg-primary transition-[width]"
                    style={{ width: `${adherenceScore}%` }}
                  />
                </div>
                <p className="mt-1.5 type-meta text-on-surface-variant">
                  {followed} of {ruleList.length} rules kept
                </p>
              </div>
              <FactList
                facts={[
                  {
                    label: "Outcome",
                    value: outcome === "win" ? "Win" : outcome === "loss" ? "Loss" : "Breakeven",
                    tone:
                      outcome === "win" ? "positive" : outcome === "loss" ? "negative" : "neutral",
                    mono: false,
                  },
                  {
                    label: "P&L",
                    value: currency(pnl),
                    tone: pnl > 0 ? "positive" : pnl < 0 ? "negative" : "neutral",
                  },
                  { label: "R multiple", value: rMultiple(rMultipleValue) },
                  { label: "Strategy", value: strategy?.name ?? "Discretionary", mono: false },
                ]}
              />
              <div className="flex flex-col gap-2">
                <Button type="submit" disabled={saving} className="w-full">
                  <Save className="h-4 w-4" /> {saving ? "Saving…" : "Save trade"}
                </Button>
                <Button asChild variant="ghost" className="w-full">
                  <Link to="/journal">Cancel</Link>
                </Button>
              </div>
            </div>
          </aside>
        </form>
      </div>
    </AppShell>
  );
}
