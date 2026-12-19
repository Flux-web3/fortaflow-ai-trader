import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { Check, ListChecks, Scissors } from "lucide-react";
import { AppShell } from "@/components/layout/AppShell";
import { Callout, PageHeader } from "@/components/ui/report";
import { Field, FormSection } from "@/components/ui/form-section";
import { Segmented } from "@/components/ui/segmented";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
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
      <div className="flex flex-col gap-8">
        <PageHeader
          back={{ to: "/alerts", label: "Back to alerts" }}
          eyebrow="Alerts"
          title="Write an alert"
          meta="Describe the setup in your own words; it is split into conditions you can check one by one."
        />

        <div className="grid gap-8 xl:grid-cols-[minmax(0,1fr)_380px]">
          <div className="flex min-w-0 flex-col gap-8">
            <FormSection
              id="market"
              step={1}
              title="Market"
              description="Where and on which chart the setup forms."
            >
              <div className="grid gap-5 md:grid-cols-2">
                <Field
                  label="Alert name"
                  htmlFor="alert-name"
                  className="md:col-span-2"
                  hint={
                    name ? undefined : "Left blank, it is named after the instrument and timeframe."
                  }
                >
                  <Input
                    id="alert-name"
                    value={name}
                    onChange={(e) => setName(e.target.value)}
                    placeholder="London sweep watch"
                  />
                </Field>
                <Field label="Instrument" htmlFor="alert-instrument">
                  <Select value={instrument} onValueChange={setInstrument}>
                    <SelectTrigger id="alert-instrument">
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
                <Field label="Link to strategy" htmlFor="alert-strategy" hint="Optional.">
                  <Select value={strategyId} onValueChange={setStrategyId}>
                    <SelectTrigger id="alert-strategy">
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
                </Field>
                <Field label="Timeframe" labelId="alert-timeframe-label" className="md:col-span-2">
                  <Segmented
                    labelledBy="alert-timeframe-label"
                    value={timeframe}
                    onChange={setTimeframe}
                    options={timeframes.map((t) => ({
                      value: t,
                      label: <span className="data-mono">{t}</span>,
                    }))}
                  />
                </Field>
              </div>
            </FormSection>

            <FormSection
              id="setup"
              step={2}
              title="Describe the setup"
              description="Split on “and”, commas, semicolons and full stops, in the order you write it."
            >
              <div className="flex flex-col gap-4">
                <Field label="Conditions, in your words" htmlFor="alert-text">
                  <Textarea
                    id="alert-text"
                    rows={6}
                    value={text}
                    onChange={(e) => setText(e.target.value)}
                    placeholder="Price sweeps the Asia session low and RSI is above 40 and the London session is open"
                    className="resize-y"
                  />
                </Field>
                <div className="flex justify-end">
                  <Button onClick={extract} variant="outline" className="w-full sm:w-auto">
                    <Scissors className="h-4 w-4" />{" "}
                    {conditions.length ? "Split again" : "Split into conditions"}
                  </Button>
                </div>
              </div>
            </FormSection>
          </div>

          {/* Was "Tracked conditions — Each one is monitored independently". Nothing
              tracks or monitors them: `extract` is a text split, not a parser, and no
              evaluator reads the saved rows. The preview states the mechanism, which also
              explains why re-wording the description is the way to change the list —
              there is no per-condition editor and nothing to interpret. */}
          <aside
            aria-label="Conditions preview"
            className="min-w-0 xl:sticky xl:top-20 xl:self-start"
          >
            <div className="overflow-hidden rounded-lg border border-outline-variant bg-surface-container-lowest">
              <div className="flex items-baseline justify-between gap-3 border-b border-outline-variant px-5 py-3">
                <span className="label-caps text-on-surface">Your conditions</span>
                <span className="data-mono type-meta text-on-surface-variant">
                  {instrument} · {timeframe}
                </span>
              </div>
              {conditions.length ? (
                <div className="flex flex-col gap-4 p-5">
                  <ol className="flex flex-col">
                    {conditions.map((condition, index) => (
                      <li
                        key={condition}
                        className="relative grid grid-cols-[2.5rem_minmax(0,1fr)] gap-2 pb-3 last:pb-0"
                      >
                        <span className="data-mono pt-0.5 text-[11px] font-semibold text-primary">
                          {index === 0 ? "IF" : "AND"}
                        </span>
                        <span className="min-w-0 type-value text-on-surface">{condition}</span>
                      </li>
                    ))}
                  </ol>
                  {/* Before the button, not after it: the claim this corrects is the one the
                      trader acts on, and a notice they read on the next screen has already
                      cost them the decision it was meant to inform. */}
                  <Callout tone="warning" title="Saving this will not start a monitor.">
                    FortaFlow has no alert evaluator yet, so nothing will check these conditions
                    against price and no notification will be sent, on any channel. What you get is
                    the list, written down beside the strategy it came from.
                  </Callout>
                  <Button onClick={save} disabled={saving} className="w-full">
                    <Check className="h-4 w-4" /> {saving ? "Saving…" : "Save alert"}
                  </Button>
                </div>
              ) : (
                <div className="flex flex-col items-center justify-center gap-3 px-6 py-14 text-center">
                  <ListChecks className="h-6 w-6 text-on-surface-variant" aria-hidden="true" />
                  <p className="max-w-xs type-meta text-on-surface-variant">
                    Describe the setup and split it: your conditions show here, one per line, in the
                    order you wrote them. Saving comes after.
                  </p>
                </div>
              )}
            </div>
          </aside>
        </div>
      </div>
    </AppShell>
  );
}
