/**
 * The price chart on the results page, and the fetch that feeds it.
 *
 * WHY THIS RE-FETCHES PRICE HISTORY
 * A finished backtest does not carry its bars. `BacktestTrade.entryIndex` / `exitIndex`
 * index the `bars` array of the run that produced them, and that array is deliberately not
 * persisted — a stored index would keep looking valid while pointing at a different bar. So
 * a results page opened later has trades and no candles, and the only honest way to draw
 * them is to ask the market-data function for the same window again and place each trade by
 * its recorded timestamp.
 *
 * That is a re-read, not a replay, and the two can disagree: a provider can revise a bar,
 * or serve a shorter window than it did on the day of the run. `describeChartCoverage`
 * exists for exactly that and its sentence is rendered above the chart rather than swallowed
 * — per the build spec, bad or partial historical data is disclosed, never quietly patched.
 *
 * A CHART FAILURE MUST NOT TAKE THE PAGE DOWN
 * Every metric, the equity curve and the trade log are computed from the stored run and are
 * unaffected by whether price history can be fetched right now. So a failed candle request
 * renders as a message inside this panel with a retry, and the rest of the results stay
 * readable. Returning an error boundary for the whole page would hide numbers that are fine.
 */

import { useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { CandlestickChart, RotateCcw, X } from "lucide-react";

import { TradeChart } from "@/components/backtest/TradeChart";
import { Button } from "@/components/ui/button";
import { Panel, PanelHeader } from "@/components/ui/panel";
import { Skeleton } from "@/components/ui/skeleton";
import {
  candlesToSeries,
  describeChartCoverage,
  placeTradesByTime,
  tradeMarkers,
  tradePriceLines,
} from "@/lib/backtest/chart";
import { marketDataService } from "@/lib/services/marketDataService";
import { compareInput } from "@/lib/backtest/inputFingerprint";
import { currency, rMultiple, shortDate } from "@/lib/format";
import type { Backtest } from "@/lib/types";

export interface TradeChartPanelProps {
  backtest: Backtest;
  /** The trade whose stop and target are drawn, or null for none. Owned by the page so the
   *  trade log below can drive the same selection. */
  selectedTradeId: string | null;
  onClearSelection: () => void;
}

export function TradeChartPanel({
  backtest,
  selectedTradeId,
  onClearSelection,
}: TradeChartPanelProps) {
  const { instrument, timeframe, periodStart, periodEnd, trades } = backtest;
  const [showUnplaceable, setShowUnplaceable] = useState(false);

  const { data, isLoading, isError, error, refetch, isFetching } = useQuery({
    // Keyed on the window, not on the backtest id: two runs over the same instrument and
    // period share one series, which is the same key the service caches under.
    queryKey: ["chart-candles", instrument, timeframe, periodStart, periodEnd],
    queryFn: () =>
      marketDataService.candles({ instrument, timeframe, from: periodStart, to: periodEnd }),
    // Historical bars for a closed window do not change minute to minute, and the service
    // holds its own cache anyway. Refetching on every focus would spend the trader's rate
    // limit on data that is already correct.
    staleTime: 30 * 60 * 1000,
    retry: false,
  });

  const series = useMemo(() => (data ? candlesToSeries(data.candles) : []), [data]);
  // FFB-007 / AC-006.7: is this re-fetch the exact input the run evaluated?
  const storedInput = backtest.diagnostics?.input;
  const inputMatch = useMemo(
    () => (data ? compareInput(storedInput, data.candles) : null),
    [data, storedInput],
  );

  const placement = useMemo(
    () => (series.length > 0 ? placeTradesByTime(trades, series) : { placed: [], unplaceable: [] }),
    [trades, series],
  );

  const markers = useMemo(() => tradeMarkers(placement.placed), [placement]);

  const selectedTrade = useMemo(
    () =>
      selectedTradeId === null ? null : (trades.find((t) => t.id === selectedTradeId) ?? null),
    [trades, selectedTradeId],
  );

  const priceLines = useMemo(
    () => (selectedTrade === null ? [] : tradePriceLines(selectedTrade)),
    [selectedTrade],
  );

  const coverage = useMemo(
    () => (data ? describeChartCoverage({ periodStart, periodEnd, served: data }) : null),
    [data, periodStart, periodEnd],
  );

  const subtitle = selectedTrade
    ? `${shortDate(selectedTrade.date)} · ${selectedTrade.direction} · ${rMultiple(
        selectedTrade.rMultiple,
      )} · ${currency(selectedTrade.pnl, { sign: true })}`
    : `${instrument} · ${timeframe} · entries and exits from this run`;

  return (
    <Panel>
      <div className="grid grid-cols-[minmax(0,1fr)_auto] items-start gap-4">
        <PanelHeader title="Price and trades" subtitle={subtitle} />
        {selectedTrade ? (
          <Button size="sm" variant="outline" onClick={onClearSelection}>
            <X className="h-4 w-4" /> Clear trade
          </Button>
        ) : null}
      </div>

      <div className="pt-4">
        {isLoading ? (
          <div role="status" aria-live="polite">
            <span className="sr-only">Loading price history for this chart</span>
            <Skeleton className="h-[420px] rounded-md" />
          </div>
        ) : isError ? (
          // The sentence from marketDataService is already written for a trader — an unknown
          // instrument, a window the provider cannot reach, a rate limit that outlasted both
          // retries. Passing it through beats replacing it with "something went wrong".
          <div className="rounded-md border border-warning bg-surface-container-high p-4">
            <p className="type-value text-on-surface-variant">
              <span className="font-semibold text-on-surface">
                The chart could not load price history.
              </span>{" "}
              {error instanceof Error ? error.message : "The request did not come back."} Every
              figure on this page was computed when the run happened and is unaffected.
            </p>
            <Button
              size="sm"
              variant="outline"
              className="mt-4"
              disabled={isFetching}
              onClick={() => void refetch()}
            >
              <RotateCcw className="h-4 w-4" /> Try again
            </Button>
          </div>
        ) : (
          <>
            {inputMatch ? (
              <p
                data-testid="input-verification"
                data-state={inputMatch.state}
                className={
                  inputMatch.state === "identical"
                    ? "mb-3 type-meta text-on-surface-variant"
                    : "mb-3 rounded-md border border-warning bg-surface-container-high p-3 type-meta text-on-surface-variant"
                }
              >
                {inputMatch.state === "identical"
                  ? "These are the exact bars the run evaluated: the re-fetched series matches the stored input fingerprint."
                  : inputMatch.state === "changed"
                    ? `This chart is a later re-fetch, not the evaluated input: the provider's bars differ from those the run evaluated (${inputMatch.detail}). Trade markers and every figure on this page come from the stored run.`
                    : `${inputMatch.detail} This chart is a re-fetch from the provider.`}
              </p>
            ) : null}
            <TradeChart
              series={series}
              markers={markers}
              priceLines={priceLines}
              coverage={coverage}
              unplaceable={showUnplaceable ? placement.unplaceable : []}
              {...(data ? { sourceLabel: data.sourceLabel } : {})}
            />
          </>
        )}
      </div>

      {/*
        Trades that could not be drawn are counted here even when the detail is collapsed.
        A chart quietly missing four of forty markers reads as a chart with thirty-six
        trades, so the count is stated whether or not anyone opens the reasons.
      */}
      {placement.unplaceable.length > 0 && !showUnplaceable ? (
        <button
          type="button"
          onClick={() => setShowUnplaceable(true)}
          className="mt-3 type-meta text-warning underline underline-offset-2 hover:text-on-surface"
        >
          {placement.unplaceable.length === 1
            ? "1 trade is not on this chart — show why"
            : `${placement.unplaceable.length} trades are not on this chart — show why`}
        </button>
      ) : null}

      {trades.length > 0 && selectedTrade === null && series.length > 0 ? (
        <p className="mt-3 flex items-center gap-2 type-meta text-on-surface-variant">
          <CandlestickChart className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          Pick a row in the trade log to draw that trade&rsquo;s entry, stop and target.
        </p>
      ) : null}
    </Panel>
  );
}
