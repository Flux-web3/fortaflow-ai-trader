import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { Check, ListChecks, Scissors, TriangleAlert } from "lucide-react";
import { AppShell } from "@/components/layout/AppShell";
import { PageHeader } from "@/components/ui/report";
import { Panel, PanelHeader } from "@/components/ui/panel";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { alertService, strategyService } from "@/lib/services";
import type { Timeframe } from "@/lib/types";
import { toast } from "sonner";
import { strategyIdSearchSchema } from "@/lib/validation/routeSearch";

export const Route = createFileRoute("/alerts/new")({
  validateSearch: strategyIdSearchSchema,
  head: () => ({
    meta: [
      { title: "Create an alert — FortaFlow" },
      {
        name: "description",
        content:
          "Write out the setup you are waiting for and keep it as a list of conditions, one criterion at a time.",
      },
      { property: "og:title", content: "Create an alert — FortaFlow" },
      { property: "og:description", content: "Condition lists written in plain English." },
    ],
  }),
  component: NewAlert,
});

const timeframes: Timeframe[] = ["M1", "M5", "M15", "M30", "H1", "H4", "D1"];
const instruments = ["EUR/USD", "GBP/USD", "USD/JPY", "XAU/USD", "BTC/USD", "ETH/USD", "US100"];

function NewAlert() {
  const search = Route.useSearch();
  const navigate = useNavigate();
  const { data: strategies } = useQuery({
    queryKey: ["strategies"],
    queryFn: () => strategyService.list(),
  });

  const [name, setName] = useState("");
  const [instrument, setInstrument] = useState("EUR/USD");
  const [timeframe, setTimeframe] = useState<Timeframe>("H1");
  const [strategyId, setStrategyId] = useState(search.strategyId ?? "");
  const [text, setText] = useState("");
  const [conditions, setConditions] = useState<string[]>([]);
  const [saving, setSaving] = useState(false);

  function extract() {
    const parts = text
      .split(/\band\b|,|\.|;/i)
      .map((p) => p.trim())
      .filter((p) => p.length > 4);
    if (!parts.length) {
      toast.error("Describe the conditions in a sentence or two.");
      return;
    }
    setConditions(parts);
    if (!name) setName(`${instrument} ${timeframe} alert`);
  }

  async function save() {
    if (!conditions.length) {
      toast.error("Split the description into conditions first.");
      return;
    }
    setSaving(true);
    try {
      const strategy = strategies?.find((s) => s.id === strategyId);
      await alertService.create({
        name: name || `${instrument} alert`,
        instrument,
        timeframe,
        naturalLanguage: text,
        conditions: conditions.map((label) => ({ label })),
        ...(strategy ? { strategyId: strategy.id, strategyName: strategy.name } : {}),
      });
      // "Alert created and now monitoring" was the wrong half of that sentence: the row
      // is written, and nothing monitors it. Saying so here matters more than on either
      // alert screen, because this is the moment the trader decides whether to keep
      // watching the chart themselves.
      toast.success("Alert saved. Nothing is monitoring it yet — keep watching the chart.");
      navigate({ to: "/alerts" });
    } finally {
      setSaving(false);
    }
  }

  return (
    <AppShell title="New Alert">
      <div className="flex flex-col gap-6">
        <PageHeader
          back={{ to: "/alerts", label: "Back to alerts" }}
          eyebrow="Alerts"
          title="Write an alert"
          meta="Describe the setup in your own words; it is split into conditions you can check one by one."
        />

        <div className="grid gap-6 xl:grid-cols-2">
          <Panel>
            <PanelHeader title="Alert setup" />
            <div className="grid gap-5 pt-5 md:grid-cols-2">
              <div className="flex flex-col gap-2 md:col-span-2">
                <Label htmlFor="alert-name">Alert name</Label>
                <Input
                  id="alert-name"
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder="London sweep watch"
                />
              </div>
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
                <Label>Timeframe</Label>
                <Select value={timeframe} onValueChange={(v) => setTimeframe(v as Timeframe)}>
                  <SelectTrigger>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {timeframes.map((t) => (
                      <SelectItem key={t} value={t}>
                        {t}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
              <div className="flex flex-col gap-2 md:col-span-2">
                <Label>Link to strategy (optional)</Label>
                <Select value={strategyId} onValueChange={setStrategyId}>
                  <SelectTrigger>
                    <SelectValue placeholder="No strategy" />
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
              <div className="flex flex-col gap-2 md:col-span-2">
                <Label htmlFor="alert-text">Describe the conditions</Label>
                <Textarea
                  id="alert-text"
                  rows={5}
                  value={text}
                  onChange={(e) => setText(e.target.value)}
                  placeholder="Price sweeps the Asia session low and RSI is above 40 and the London session is open"
                  className="resize-none"
                />
              </div>
            </div>
            <Button onClick={extract} variant="outline" className="mt-5 w-full">
              <Scissors className="h-4 w-4" /> Split into conditions
            </Button>
          </Panel>

          <Panel>
            {/* Was "Tracked conditions — Each one is monitored independently". Nothing
                tracks or monitors them: `extract` is a text split, not a parser, and no
                evaluator reads the saved rows. The subtitle now states the mechanism,
                which also explains why re-wording the description is the way to change
                the list — there is no per-condition editor and nothing to interpret. */}
            <PanelHeader
              title="Your conditions"
              subtitle="Split on “and”, commas, semicolons and full stops"
            />
            {conditions.length ? (
              <div className="flex flex-col gap-3 pt-5">
                <ul className="flex flex-col gap-2">
                  {conditions.map((condition, index) => (
                    <li
                      key={condition}
                      className="grid grid-cols-[auto_minmax(0,1fr)] items-center gap-3 rounded-lg border border-outline-variant bg-surface-container-low px-4 py-3"
                    >
                      <span className="data-mono shrink-0 text-[11px] text-primary">
                        {index === 0 ? "IF" : "AND"}
                      </span>
                      <span className="min-w-0 text-[13px] text-on-surface">{condition}</span>
                    </li>
                  ))}
                </ul>
                {/* Before the button, not after it: the claim this corrects is the one the
                    trader acts on, and a notice they read on the next screen has already
                    cost them the decision it was meant to inform. */}
                <div className="mt-2 flex items-start gap-3 rounded-lg border border-warning bg-surface-container-high p-4">
                  <TriangleAlert className="mt-0.5 h-4 w-4 shrink-0 text-warning" />
                  <p className="type-value text-on-surface-variant">
                    <span className="font-semibold text-on-surface">
                      Saving this will not start a monitor.
                    </span>{" "}
                    FortaFlow has no alert evaluator yet, so nothing will check these conditions
                    against price and no notification will be sent, on any channel. What you get is
                    the list, written down beside the strategy it came from.
                  </p>
                </div>
                <Button onClick={save} disabled={saving} className="mt-2">
                  <Check className="h-4 w-4" /> {saving ? "Saving…" : "Save alert"}
                </Button>
              </div>
            ) : (
              <div className="flex flex-col items-center justify-center gap-3 py-20 text-center">
                <ListChecks className="h-6 w-6 text-on-surface-variant" />
                <p className="max-w-xs text-[13px] text-on-surface-variant">
                  Your conditions will show here, one per line, in the order you wrote them.
                </p>
              </div>
            )}
          </Panel>
        </div>
      </div>
    </AppShell>
  );
}
