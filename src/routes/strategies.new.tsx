import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import { useQueryClient } from "@tanstack/react-query";
import { useMemo, useRef, useState } from "react";
import { ArrowLeft, ImageUp, ListChecks, Sparkles, Wand2 } from "lucide-react";
import { AppShell } from "@/components/layout/AppShell";
import { Panel, PanelHeader } from "@/components/ui/panel";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { ConditionBuilder } from "@/components/strategy/ConditionBuilder";
import { ClarificationPanel } from "@/components/strategy/ClarificationPanel";
import { ChartImportPanel } from "@/components/strategy/ChartImportPanel";
import { detectAmbiguity } from "@/lib/strategy";
import { aiService, strategyService, type ParsedStrategyDraft } from "@/lib/services";
import { invalidateAfterStrategyChange } from "@/lib/queryInvalidation";
import { toast } from "sonner";

export const Route = createFileRoute("/strategies/new")({
  head: () => ({
    meta: [
      { title: "Strategy Builder — FortaFlow" },
      {
        name: "description",
        content:
          "Describe a trading setup in plain English, review the structured IF/AND/THEN logic read out of it, and edit anything it missed.",
      },
      { property: "og:title", content: "Strategy Builder — FortaFlow" },
      {
        property: "og:description",
        content: "Turn a trading idea into structured, testable strategy logic in seconds.",
      },
    ],
  }),
  component: StrategyBuilder,
});

const examples = [
  "Buy EUR/USD when price breaks the previous day high during the London session with volume 20% above average",
  "Short BTC on the 15 min when RSI is above 70 and price sweeps the Asia session high",
  "Long US100 on H1 after a liquidity sweep of the previous day low with a bullish structure break",
];

function StrategyBuilder() {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [input, setInput] = useState("");
  const [draft, setDraft] = useState<ParsedStrategyDraft | null>(null);
  const [name, setName] = useState("");
  const [parsing, setParsing] = useState(false);
  const [saving, setSaving] = useState(false);
  const describeRef = useRef<HTMLTextAreaElement>(null);
  /**
   * Whether a rule has been changed by hand since the last parse.
   *
   * Used only to label the re-parse button. Re-parsing replaces the entire draft, which was
   * harmless while the tree was read-only and is not harmless now that the rows are
   * editable: a trader who corrects a 50 that should have been a 200, then adds a sentence
   * to the description, loses the correction. This follows what the Save button below
   * already does — the action stays available and says what it will cost.
   */
  const [edited, setEdited] = useState(false);
  /**
   * Which input produced the draft on screen.
   *
   * Kept because the badge above the rules names it, and after the chart importer landed
   * "Parsed from your text" became a claim that is sometimes false — the least acceptable
   * kind of label on this screen, where the whole design is about not overstating what was
   * understood. A trader looking at a rule needs to know whether it came from a sentence
   * they wrote or from a model's reading of a picture, because those are worth different
   * amounts of scrutiny.
   */
  const [source, setSource] = useState<"text" | "chart">("text");

  /**
   * What the parse could not test, recomputed whenever the draft changes.
   *
   * Derived rather than stored in state: it is a pure function of the draft, and a
   * second copy in state is a second thing that can be stale. The description is
   * read from the draft rather than from `input` on purpose — `input` is whatever the
   * trader is typing now, and the report has to describe the logic tree currently on
   * screen, not the edit in progress beside it.
   */
  const report = useMemo(
    () =>
      draft
        ? detectAmbiguity({
            description: draft.description,
            instruments: draft.instruments,
            timeframe: draft.timeframe,
            entryConditions: draft.entryConditions,
            exitConditions: draft.exitConditions,
          })
        : null,
    [draft],
  );

  /**
   * What the entry rules lead to.
   *
   * `instruments[0]` is `string | undefined` under `noUncheckedIndexedAccess`, and the THEN
   * row this replaces interpolated it straight into a template string — so a parse that
   * named no instrument rendered "Enter undefined position" as the conclusion of the whole
   * strategy. A description can legitimately omit the instrument, so the fallback says what
   * is actually known rather than asserting a name that was never given.
   */
  const entryAction = draft?.instruments[0]
    ? `Enter ${draft.instruments[0]} position`
    : "Enter a position — no instrument named yet";

  /**
   * Write an edited rule list back into the draft.
   *
   * The draft stays the single source of truth rather than the conditions being lifted into
   * state of their own, which is what keeps `report` honest: it is a `useMemo` over the
   * draft, so a rule edited here re-runs the ambiguity check and the findings below the
   * rules describe the rules currently on screen rather than the ones the parse first
   * produced. `save` already sends `draft.entryConditions`, so an edit needs nothing further
   * to persist.
   *
   * A mapper rather than a `[key]: next` computed write, because a computed key over a union
   * of field names widens the spread and loses `ParsedStrategyDraft`'s exact optional
   * fields.
   */
  function editDraft(update: (current: ParsedStrategyDraft) => ParsedStrategyDraft) {
    setDraft((current) => (current ? update(current) : current));
    setEdited(true);
  }

  /**
   * Take the draft read out of a chart image and put it on screen.
   *
   * Deliberately the same landing point as `parse()`: the picture and the paragraph are two
   * ways of describing one setup, and everything past this line — the editable rules, the
   * ambiguity report, Save — must not be able to tell which one produced the draft. A second
   * "imported strategy" state beside `draft` would fork all of that in half.
   *
   * `edited` is set because the draft did not come from `input`. It labels the convert button
   * as replacing what is on screen, which by then is true: the text box still holds whatever
   * the trader typed, or nothing at all, and converting it would discard the chart's rules.
   *
   * The description is copied into the text box ONLY when the box is empty. A trader who
   * wrote a paragraph and then imported a screenshot to fill in the gaps still owns those
   * words, and silently overwriting them is the one unrecoverable thing this screen could do
   * — there is no undo on a textarea whose value was replaced from code.
   */
  function acceptChartDraft(parsed: ParsedStrategyDraft) {
    setDraft(parsed);
    setName(parsed.name);
    setEdited(true);
    setSource("chart");
    setInput((current) => (current.trim() ? current : parsed.description));
    toast.success("Chart read — check every rule before saving");
  }

  function refine() {
    const field = describeRef.current;
    if (!field) return;
    field.scrollIntoView({ behavior: "smooth", block: "center" });
    field.focus();
    // Cursor at the end rather than selecting everything: the trader is adding the
    // missing detail, not replacing what they already wrote.
    field.setSelectionRange(field.value.length, field.value.length);
  }

  async function parse() {
    if (input.trim().length < 12) {
      toast.error("Describe the setup in a little more detail.");
      return;
    }
    setParsing(true);
    try {
      const parsed = await aiService.parseStrategy(input);
      setDraft(parsed);
      setName(parsed.name);
      setEdited(false);
      setSource("text");
    } finally {
      setParsing(false);
    }
  }

  async function save() {
    if (!draft) return;
    setSaving(true);
    try {
      const strategy = await strategyService.create({
        name: name || draft.name,
        description: draft.description,
        market: draft.market,
        instruments: draft.instruments,
        timeframe: draft.timeframe,
        entryConditions: draft.entryConditions,
        exitConditions: draft.exitConditions,
      });
      toast.success("Strategy saved as draft v1.0");
      // The strategy list, the run form's picker and the journal's strategy select all
      // read ["strategies"], and the dashboard counts strategies of its own.
      await invalidateAfterStrategyChange(queryClient);
      navigate({ to: "/strategies/$strategyId", params: { strategyId: strategy.id } });
    } finally {
      setSaving(false);
    }
  }

  /*
    "Strategy Builder", not "AI Strategy Builder". The landing page lists an AI Strategy
    Builder under FutureVision's DIRECTIONS — "the intention is that you will be able to
    describe a setup in plain language" — so naming the shipped page after it had the
    product contradicting itself, with the honest version on the marketing site and the
    claim on the feature. Renaming here keeps that entry forward-looking, which is what
    it is: see the badge below for what actually produces the draft today.
  */
  return (
    <AppShell title="Strategy Builder">
      <div className="flex flex-col gap-6">
        <Link
          to="/strategies"
          className="inline-flex items-center gap-2 text-[13px] text-on-surface-variant hover:text-primary"
        >
          <ArrowLeft className="h-4 w-4" /> Back to library
        </Link>

        <div className="grid items-start gap-6 xl:grid-cols-2">
          {/*
            Two panels stacked in the left column, one in the right: the left column is "how
            you tell it what you trade" and the right is "what it made of that". The chart
            importer sits below the text box rather than beside it because they are
            alternatives — a trader uses one or the other for a given idea — and side-by-side
            inputs of equal weight ask which one is correct before either has been tried.

            `items-start` because the columns no longer have any reason to be the same height;
            without it the right panel stretches to match two stacked panels and floats its
            empty state in the middle of a tall grey box.
          */}
          <div className="flex flex-col gap-6">
            <Panel>
              <PanelHeader
                title="Describe your setup"
                subtitle="Plain English. The conditions it recognises are extracted, and whatever it could not read is flagged."
              />
              <div className="pt-4">
                <Textarea
                  ref={describeRef}
                  value={input}
                  onChange={(e) => setInput(e.target.value)}
                  rows={7}
                  placeholder="e.g. Buy EUR/USD when price breaks the previous day high during the London session…"
                  className="resize-none"
                />
                <div className="mt-4 flex flex-col gap-2">
                  <span className="label-caps text-on-surface-variant">Try one of these</span>
                  {examples.map((example) => (
                    <button
                      key={example}
                      type="button"
                      onClick={() => setInput(example)}
                      className="rounded-lg border border-outline-variant bg-surface-container-low px-3 py-2 text-left text-[12px] text-on-surface-variant transition-colors hover:border-primary/50 hover:text-on-surface"
                    >
                      {example}
                    </button>
                  ))}
                </div>
                <Button onClick={parse} disabled={parsing} className="mt-5 w-full">
                  <Wand2 className="h-4 w-4" />
                  {parsing
                    ? "Structuring your logic…"
                    : edited
                      ? "Convert again — replaces your edited rules"
                      : draft
                        ? "Convert again"
                        : "Convert to strategy logic"}
                </Button>
              </div>
            </Panel>

            <ChartImportPanel onDraft={acceptChartDraft} />
          </div>

          <Panel>
            {/*
              "Your rules", not "Structured logic". The panel holds both kinds now — rules
              written as a sentence and rules built from the indicator catalog — and the old
              title asserted that everything in it had been structured, which is the one
              claim this product must not make loosely: a rule in the trader's own words is
              recorded and reported, not tested, and the builder says so on the row itself.
              Naming the panel after what it contains rather than after what happened to it
              also stops the heading arguing with the "Add rule" button underneath it.
            */}
            <PanelHeader
              title="Your rules"
              subtitle={draft ? `${draft.market} · ${draft.timeframe}` : "Nothing parsed yet"}
              action={
                draft ? (
                  /*
                    Not "AI parsed". aiService.parseStrategy is keyword matching — it recognises
                    the instrument, an RSI period and threshold, a volume phrase, a session, the
                    timeframe and a few structure rules, and builds the draft out of whatever it
                    spotted. detectAmbiguity re-reads the same description and reports below the
                    rules what no condition captured, and every row stays editable until the
                    trader saves. So the badge claims only what is true: these rules came out of
                    the text they wrote.
                  */
                  <span className="inline-flex items-center gap-1.5 text-[12px] text-secondary">
                    {source === "chart" ? (
                      <>
                        {/*
                          A different sentence and a different icon, because it is a
                          materially weaker claim. Keyword matching over text the trader
                          wrote can only be wrong about their words; a model reading a
                          screenshot can be wrong about what is in the picture. Saying "read
                          from your chart" puts the trader in the frame of checking a
                          reading rather than confirming a transcription.
                        */}
                        <ImageUp className="h-3.5 w-3.5" /> Read from your chart — check each rule
                      </>
                    ) : (
                      <>
                        <ListChecks className="h-3.5 w-3.5" /> Parsed from your text
                      </>
                    )}
                  </span>
                ) : null
              }
            />
            {draft ? (
              <div className="flex flex-col gap-5 pt-5">
                <div className="flex flex-col gap-2">
                  <Label htmlFor="strategy-name">Strategy name</Label>
                  <Input
                    id="strategy-name"
                    value={name}
                    onChange={(e) => setName(e.target.value)}
                  />
                </div>

                <div>
                  <ConditionBuilder
                    label="Entry conditions"
                    conditions={draft.entryConditions}
                    onChange={(next) =>
                      editDraft((current) => ({ ...current, entryConditions: next }))
                    }
                  />
                  {/*
                    `LogicTree` closed the entry list with a THEN row. The builder is a list
                    of rules with no outcome of its own, so the action is stated here or the
                    panel reads as conditions with no consequence.

                    Colours follow the row this replaces: container-high, two rungs above the
                    rule cards, with the brand edge kept to the chip rather than outlining a
                    whole block in violet — and deliberately not `surface-raised`, which is
                    an alias of container-high in dark but collapses to near-white in light.
                    The chip is 72px rather than LogicTree's 40 so it lines up under the
                    builder's join column.
                  */}
                  <div className="mt-3 flex gap-2">
                    <span className="label-caps flex h-9 w-[72px] shrink-0 items-center justify-center rounded-md border border-primary bg-surface-container-high text-on-surface">
                      Then
                    </span>
                    <div className="min-w-0 flex-1 rounded-lg border border-outline-variant bg-surface-container-high px-4 py-2">
                      <div className="label-caps text-on-surface-variant">Action</div>
                      <p className="mt-1 type-value text-on-surface">{entryAction}</p>
                    </div>
                  </div>
                </div>

                <ConditionBuilder
                  label="Exit conditions"
                  conditions={draft.exitConditions}
                  onChange={(next) =>
                    editDraft((current) => ({ ...current, exitConditions: next }))
                  }
                />

                <div>
                  <span className="label-caps text-on-surface-variant">Risk notes</span>
                  <ul className="mt-2 flex flex-col gap-1.5">
                    {draft.riskNotes.map((note) => (
                      <li key={note} className="text-[13px] text-on-surface-variant">
                        · {note}
                      </li>
                    ))}
                  </ul>
                </div>

                {report ? <ClarificationPanel report={report} onRefine={refine} /> : null}

                {/*
                  A blocking finding demotes Save rather than disabling it.

                  Disabling it would be the tidier control and the wrong call: the
                  trader has typed out a real strategy, and a builder that refuses to
                  keep it until it is perfectly measurable loses their work to make a
                  point. Nothing is lost by saving one — the library is where drafts
                  live, and the strategy page shows the same findings again.

                  What we will not do is let it save *silently*. When a rule is
                  missing, refining is the primary action and the save says plainly
                  what it is saving, so the trader cannot arrive at a backtest later
                  wondering why it will not run.
                */}
                {report && !report.backtestable ? (
                  <div className="flex flex-col gap-2">
                    <Button onClick={refine}>
                      <Wand2 className="h-4 w-4" />
                      Add the missing entry rule
                    </Button>
                    <Button variant="outline" onClick={save} disabled={saving}>
                      {saving ? "Saving…" : "Save as a draft anyway — not yet backtestable"}
                    </Button>
                  </div>
                ) : (
                  <Button onClick={save} disabled={saving}>
                    {saving ? "Saving…" : "Save strategy"}
                  </Button>
                )}
              </div>
            ) : (
              <div className="flex flex-col items-center justify-center gap-3 py-20 text-center">
                <Sparkles className="h-6 w-6 text-on-surface-variant" />
                {/*
                  Promising an "IF / AND / THEN logic tree" set the wrong expectation from the
                  first screen: it told a trader that whatever they typed would come back as
                  structure, when what comes back is whatever the parser recognised, and the
                  rest is theirs to write as rules in their own words. Describing the panel as
                  editable rules is both true and the thing they need to know, because it is
                  the invitation to fix what the parser missed rather than retype the
                  description until it guesses right.
                */}
                <p className="max-w-xs text-[13px] text-on-surface-variant">
                  Your rules appear here once your description has been read, or once a chart has.
                  Every one stays editable, and you can add more in your own words.
                </p>
              </div>
            )}
          </Panel>
        </div>
      </div>
    </AppShell>
  );
}
