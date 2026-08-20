import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { ArrowLeft, Bell, Wand2 } from "lucide-react";
import { z } from "zod";
import { AppShell } from "@/components/layout/AppShell";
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

const searchSchema = z.object({ strategyId: z.string().optional() });

export const Route = createFileRoute("/alerts/new")({
  validateSearch: searchSchema,
  head: () => ({
    meta: [
      { title: "Create an alert — FortaFlow" },
      {
        name: "description",
        content:
          "Describe the setup you want to be notified about and FortaFlow tracks each condition until they all resolve.",
      },
      { property: "og:title", content: "Create an alert — FortaFlow" },
      { property: "og:description", content: "Condition-based alerts built from plain English." },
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
      toast.error("Describe the conditions you want tracked.");
      return;
    }
    setConditions(parts);
    if (!name) setName(`${instrument} ${timeframe} alert`);
  }

  async function save() {
    if (!conditions.length) {
      toast.error("Extract the conditions first.");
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
      toast.success("Alert created and now monitoring");
      navigate({ to: "/alerts" });
    } finally {
      setSaving(false);
    }
  }

  return (
    <AppShell title="New Alert">
      <div className="flex flex-col gap-6">
        <Link
          to="/alerts"
          className="inline-flex items-center gap-2 text-[13px] text-on-surface-variant hover:text-primary"
        >
          <ArrowLeft className="h-4 w-4" /> Back to alerts
        </Link>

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
              <Wand2 className="h-4 w-4" /> Extract conditions
            </Button>
          </Panel>

          <Panel>
            <PanelHeader
              title="Tracked conditions"
              subtitle="Each one is monitored independently"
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
                <Button onClick={save} disabled={saving} className="mt-2">
                  <Bell className="h-4 w-4" /> {saving ? "Creating…" : "Create alert"}
                </Button>
              </div>
            ) : (
              <div className="flex flex-col items-center justify-center gap-3 py-20 text-center">
                <Bell className="h-6 w-6 text-on-surface-variant" />
                <p className="max-w-xs text-[13px] text-on-surface-variant">
                  Extracted conditions will show here with their live tracking state.
                </p>
              </div>
            )}
          </Panel>
        </div>
      </div>
    </AppShell>
  );
}
