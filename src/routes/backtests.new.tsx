import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { ArrowLeft, PlayCircle } from "lucide-react";
import { z } from "zod";
import { AppShell } from "@/components/layout/AppShell";
import { Panel, PanelHeader } from "@/components/ui/panel";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { backtestService, strategyService } from "@/lib/services";
import type { Timeframe } from "@/lib/types";
import { toast } from "sonner";

const searchSchema = z.object({ strategyId: z.string().optional() });

export const Route = createFileRoute("/backtests/new")({
  validateSearch: searchSchema,
  head: () => ({
    meta: [
      { title: "Run a backtest — FortaFlow" },
      {
        name: "description",
        content:
          "Configure instrument, timeframe, period, capital and risk, then run a backtest against a structured strategy.",
      },
      { property: "og:title", content: "Run a backtest — FortaFlow" },
      { property: "og:description", content: "Test a strategy before you risk capital on it." },
    ],
  }),
  component: NewBacktest,
});

const timeframes: Timeframe[] = ["M1", "M5", "M15", "M30", "H1", "H4", "D1", "W1"];
const instruments = ["EUR/USD", "GBP/USD", "USD/JPY", "XAU/USD", "BTC/USD", "ETH/USD", "US100"];

function NewBacktest() {
  const search = Route.useSearch();
  const navigate = useNavigate();
  const { data: strategies } = useQuery({
    queryKey: ["strategies"],
    queryFn: () => strategyService.list(),
  });

  const [strategyId, setStrategyId] = useState(search.strategyId ?? "");
  const [instrument, setInstrument] = useState("EUR/USD");
  const [timeframe, setTimeframe] = useState<Timeframe>("H1");
  const [periodStart, setPeriodStart] = useState("2024-01-01");
  const [periodEnd, setPeriodEnd] = useState("2025-01-01");
  const [initialCapital, setInitialCapital] = useState(100000);
  const [riskPerTradePct, setRiskPerTradePct] = useState(1);
  const [running, setRunning] = useState(false);

  async function run() {
    if (!strategyId) {
      toast.error("Select a strategy to test.");
      return;
    }
    setRunning(true);
    try {
      const backtest = await backtestService.run({
        strategyId,
        instrument,
        timeframe,
        periodStart,
        periodEnd,
        initialCapital,
        riskPerTradePct,
      });
      toast.success("Backtest complete");
      navigate({ to: "/backtests/$backtestId", params: { backtestId: backtest.id } });
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Backtest failed");
    } finally {
      setRunning(false);
    }
  }

  return (
    <AppShell title="Run Backtest">
      <div className="flex flex-col gap-6">
        <Link
          to="/backtests"
          className="inline-flex items-center gap-2 text-[13px] text-on-surface-variant hover:text-primary"
        >
          <ArrowLeft className="h-4 w-4" /> Back to backtests
        </Link>

        <Panel className="max-w-2xl">
          <PanelHeader
            title="Configuration"
            subtitle="Every run is stored against the strategy version"
          />
          <div className="grid gap-5 pt-5 md:grid-cols-2">
            <div className="flex flex-col gap-2 md:col-span-2">
              <Label>Strategy</Label>
              <Select value={strategyId} onValueChange={setStrategyId}>
                <SelectTrigger>
                  <SelectValue placeholder="Select a strategy" />
                </SelectTrigger>
                <SelectContent>
                  {(strategies ?? []).map((s) => (
                    <SelectItem key={s.id} value={s.id}>
                      {s.name} (v{s.version})
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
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

            <div className="flex flex-col gap-2">
              <Label htmlFor="start">Period start</Label>
              <Input
                id="start"
                type="date"
                value={periodStart}
                onChange={(e) => setPeriodStart(e.target.value)}
              />
            </div>
            <div className="flex flex-col gap-2">
              <Label htmlFor="end">Period end</Label>
              <Input
                id="end"
                type="date"
                value={periodEnd}
                onChange={(e) => setPeriodEnd(e.target.value)}
              />
            </div>

            <div className="flex flex-col gap-2">
              <Label htmlFor="capital">Initial capital (USD)</Label>
              <Input
                id="capital"
                type="number"
                min={1000}
                step={1000}
                value={initialCapital}
                onChange={(e) => setInitialCapital(Number(e.target.value))}
              />
            </div>
            <div className="flex flex-col gap-2">
              <Label htmlFor="risk">Risk per trade (%)</Label>
              <Input
                id="risk"
                type="number"
                min={0.1}
                max={10}
                step={0.1}
                value={riskPerTradePct}
                onChange={(e) => setRiskPerTradePct(Number(e.target.value))}
              />
            </div>
          </div>

          <Button onClick={run} disabled={running} className="mt-6 w-full">
            <PlayCircle className="h-4 w-4" />
            {running ? "Running simulation…" : "Run backtest"}
          </Button>
        </Panel>
      </div>
    </AppShell>
  );
}
