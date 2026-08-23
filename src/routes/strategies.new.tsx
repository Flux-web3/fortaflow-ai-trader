import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import { useMemo, useRef, useState } from "react";
import { ArrowLeft, Sparkles, Wand2 } from "lucide-react";
import { AppShell } from "@/components/layout/AppShell";
import { Panel, PanelHeader } from "@/components/ui/panel";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { LogicTree } from "@/components/strategy/LogicTree";
import { ClarificationPanel } from "@/components/strategy/ClarificationPanel";
import { detectAmbiguity } from "@/lib/strategy";
import { aiService, strategyService, type ParsedStrategyDraft } from "@/lib/services";
import { toast } from "sonner";

export const Route = createFileRoute("/strategies/new")({
  head: () => ({
    meta: [
      { title: "AI Strategy Builder — FortaFlow" },
      {
        name: "description",
        content:
          "Describe a trading setup in plain English and Forta AI converts it into structured IF/AND/THEN strategy logic.",
      },
      { property: "og:title", content: "AI Strategy Builder — FortaFlow" },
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
  const [input, setInput] = useState("");
  const [draft, setDraft] = useState<ParsedStrategyDraft | null>(null);
  const [name, setName] = useState("");
  const [parsing, setParsing] = useState(false);
  const [saving, setSaving] = useState(false);
  const describeRef = useRef<HTMLTextAreaElement>(null);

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
      navigate({ to: "/strategies/$strategyId", params: { strategyId: strategy.id } });
    } finally {
      setSaving(false);
    }
  }

  return (
    <AppShell title="AI Strategy Builder">
      <div className="flex flex-col gap-6">
        <Link
          to="/strategies"
          className="inline-flex items-center gap-2 text-[13px] text-on-surface-variant hover:text-primary"
        >
          <ArrowLeft className="h-4 w-4" /> Back to library
        </Link>

        <div className="grid gap-6 xl:grid-cols-2">
          <Panel>
            <PanelHeader
              title="Describe your setup"
              subtitle="Plain English. Forta AI extracts the structured conditions."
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
                  : draft
                    ? "Convert again"
                    : "Convert to strategy logic"}
              </Button>
            </div>
          </Panel>

          <Panel>
            <PanelHeader
              title="Structured logic"
              subtitle={draft ? `${draft.market} · ${draft.timeframe}` : "Nothing parsed yet"}
              action={
                draft ? (
                  <span className="inline-flex items-center gap-1.5 text-[12px] text-secondary">
                    <Sparkles className="h-3.5 w-3.5" /> AI parsed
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
                  <span className="label-caps text-on-surface-variant">Entry conditions</span>
                  <LogicTree
                    className="mt-3"
                    conditions={draft.entryConditions}
                    outcome={{ label: "Action", value: `Enter ${draft.instruments[0]} position` }}
                  />
                </div>

                <div>
                  <span className="label-caps text-on-surface-variant">Exit conditions</span>
                  <LogicTree className="mt-3" conditions={draft.exitConditions} />
                </div>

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
                <p className="max-w-xs text-[13px] text-on-surface-variant">
                  Your structured IF / AND / THEN logic tree will appear here once Forta AI parses
                  the description.
                </p>
              </div>
            )}
          </Panel>
        </div>
      </div>
    </AppShell>
  );
}
