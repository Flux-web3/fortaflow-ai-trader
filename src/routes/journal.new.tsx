import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Save } from "lucide-react";
import { AppShell } from "@/components/layout/AppShell";
import { PageHeader } from "@/components/ui/report";
import { Panel, PanelHeader } from "@/components/ui/panel";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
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
import { invalidateAfterJournalChange } from "@/lib/queryInvalidation";
import { phraseCondition } from "@/lib/strategy/ruleLanguage";
import type { Direction, Session, TradeOutcome } from "@/lib/types";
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
    setSaving(true);
    try {
      await journalService.create({
        date: new Date().toISOString(),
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
      });
      toast.success("Trade logged");
      // The journal is the only table any of this comes from: the list we are about to
      // navigate to, its own stats panel, the dashboard, the analytics view and all
      // three adherence views are each derived from it on read.
      await invalidateAfterJournalChange(queryClient);
      navigate({ to: "/journal" });
    } finally {
      setSaving(false);
    }
  }

  return (
    <AppShell title="Log Trade">
      <div className="flex flex-col gap-6">
        <PageHeader
          back={{ to: "/journal", label: "Back to journal" }}
          eyebrow="Journal"
          title="Log a trade"
          meta="Record the execution and tick the rules you followed — adherence is scored from your checklist."
        />

        <div className="grid gap-6 xl:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]">
          <Panel>
            <PanelHeader title="Trade details" />
            <div className="grid gap-5 pt-5 md:grid-cols-2">
              <div className="flex flex-col gap-2">
                <Label>Instrument</Label>
                <Select value={instrument} onValueChange={setInstrument}>
                  <SelectTrigger>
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
              </div>
              <div className="flex flex-col gap-2">
                <Label>Direction</Label>
                <Select value={direction} onValueChange={(v) => setDirection(v as Direction)}>
                  <SelectTrigger>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="long">Long</SelectItem>
                    <SelectItem value="short">Short</SelectItem>
                  </SelectContent>
                </Select>
              </div>
              <div className="flex flex-col gap-2">
                <Label>Session</Label>
                <Select value={session} onValueChange={(v) => setSession(v as Session)}>
                  <SelectTrigger>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {sessions.map((s) => (
                      <SelectItem key={s} value={s}>
                        {s}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
              <div className="flex flex-col gap-2">
                <Label>Strategy</Label>
                <Select value={strategyId} onValueChange={setStrategyId}>
                  <SelectTrigger>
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
              </div>

              {[
                ["Entry price", entry, setEntry, 0.0001],
                ["Exit price", exit, setExit, 0.0001],
                ["Position size (lots)", positionSize, setPositionSize, 0.01],
                ["Risk (%)", riskPct, setRiskPct, 0.1],
                ["R multiple", rMultipleValue, setRMultiple, 0.1],
                ["P&L (USD)", pnl, setPnl, 1],
              ].map(([label, value, setter, step]) => (
                <div key={String(label)} className="flex flex-col gap-2">
                  <Label htmlFor={String(label)}>{String(label)}</Label>
                  <Input
                    id={String(label)}
                    type="number"
                    step={step as number}
                    value={value as number}
                    onChange={(e) => (setter as (n: number) => void)(Number(e.target.value))}
                  />
                </div>
              ))}

              <div className="flex flex-col gap-2 md:col-span-2">
                <Label htmlFor="notes">Notes</Label>
                <Textarea
                  id="notes"
                  rows={3}
                  value={notes}
                  onChange={(e) => setNotes(e.target.value)}
                  placeholder="What did you see, and why did you take it?"
                  className="resize-none"
                />
              </div>
              <div className="flex flex-col gap-2 md:col-span-2">
                <Label htmlFor="context">Market conditions</Label>
                <Textarea
                  id="context"
                  rows={2}
                  value={marketConditions}
                  onChange={(e) => setMarketConditions(e.target.value)}
                  placeholder="Volatility, news, session behaviour…"
                  className="resize-none"
                />
              </div>
            </div>
          </Panel>

          <div className="flex flex-col gap-6">
            <Panel>
              <PanelHeader
                title="Rule adherence"
                subtitle="Tick any rule you broke on this trade"
                action={<span className="data-mono text-lg text-primary">{adherenceScore}%</span>}
              />
              <ul className="flex flex-col gap-3 pt-5">
                {ruleList.map((rule) => (
                  <li key={rule} className="flex items-start gap-3">
                    <Checkbox
                      id={rule}
                      checked={broken.includes(rule)}
                      onCheckedChange={(checked) =>
                        setBroken((prev) =>
                          checked ? [...prev, rule] : prev.filter((r) => r !== rule),
                        )
                      }
                      className="mt-0.5 shrink-0"
                    />
                    <Label
                      htmlFor={rule}
                      className="min-w-0 text-[13px] font-normal text-on-surface-variant"
                    >
                      {rule}
                    </Label>
                  </li>
                ))}
              </ul>
            </Panel>

            <Button onClick={save} disabled={saving}>
              <Save className="h-4 w-4" /> {saving ? "Saving…" : "Save trade"}
            </Button>
          </div>
        </div>
      </div>
    </AppShell>
  );
}
