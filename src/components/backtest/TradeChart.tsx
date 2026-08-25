/**
 * The price chart for a finished backtest: candles, entry and exit markers, and the stop
 * and target of a selected trade.
 *
 * This file is the boundary between FortaFlow's data and lightweight-charts. Everything
 * arithmetic — the millisecond-to-second conversion, aligning a trade to a bar, deciding
 * which levels genuinely exist — happens in `@/lib/backtest/chart`, which is pure and unit
 * tested. What is left here is imperative and untestable in `bun test`: creating a chart,
 * resolving design tokens against a live DOM, and tearing it all down again.
 *
 * WHY THE COLOUR HANDLING LOOKS ELABORATE
 * FortaFlow's design tokens are `oklch()`. lightweight-charts parses colours itself and
 * documents support for hex, `rgb()`, `rgba()`, `hsl()`, `hwb()` and named colours — NOT
 * oklch. Handing it `oklch(0.83 0.156 165)` straight from `getComputedStyle` therefore does
 * not throw; it produces a chart drawn in fallback colours, or in no colour at all, with
 * nothing in the console. So every token is converted to `rgb()` before it is passed in.
 *
 * The conversion is done by painting the colour onto a 1x1 canvas and reading the pixel
 * back, which uses the browser's own colour engine — the same one that renders the rest of
 * the app, and the same one the chart draws with. The alternative, an oklch-to-sRGB matrix
 * by hand, needs correct gamut mapping to avoid shifting hues on saturated tokens, and
 * would be a second implementation of something the platform already does exactly.
 *
 * The library also accepts custom parsers via `layout.colorParsers`, which would let the
 * oklch strings through untouched. Not used: those may only be set at creation and never
 * changed, so a theme switch could not revise them, and it would put the same canvas trick
 * behind an interface where a `null` return silently means "fall back to a default" instead
 * of being reported.
 *
 * SSR
 * A plain top-level import of lightweight-charts is safe. The package guards its own
 * browser globals behind a `typeof window !== "undefined"` check specifically so it can be
 * imported in a server context, and nothing but `createChart` touches the DOM — which only
 * runs in an effect. No dynamic import and no client-only wrapper is needed.
 */

import { useEffect, useRef, useState } from "react";
import {
  CandlestickSeries,
  ColorType,
  createChart,
  createSeriesMarkers,
  CrosshairMode,
  LineStyle,
  type IChartApi,
  type IPriceLine,
  type ISeriesApi,
  type ISeriesMarkersPluginApi,
  type SeriesMarker,
  type Time,
  type UTCTimestamp,
} from "lightweight-charts";

import type {
  ChartCandle,
  ChartCoverage,
  PriceLine,
  TradeMarker,
  TradeOutcome,
  UnplaceableTrade,
} from "@/lib/backtest/chart";
import { useTheme } from "@/lib/theme/ThemeProvider";
import { cn } from "@/lib/utils";

/**
 * Every design token the chart needs, named for what it draws rather than for the token it
 * came from — so a token rename is a one-line change in `TOKEN_SOURCES` below.
 */
interface ChartTokens {
  background: string;
  text: string;
  grid: string;
  border: string;
  crosshair: string;
  crosshairLabel: string;
  up: string;
  down: string;
  entryMarker: string;
  win: string;
  loss: string;
  scratch: string;
  entryLine: string;
  stopLine: string;
  targetLine: string;
}

/**
 * Which CSS custom property each drawn element takes its colour from, and the sRGB fallback
 * if that property cannot be read or converted.
 *
 * The fallbacks are approximations of the dark theme, present only so a colour-resolution
 * failure degrades to a legible chart rather than an invisible one. They are deliberately
 * NOT used for anything that carries meaning on its own — a marker's win/loss reading comes
 * from its shape and its label as well as its colour, so a fallback palette cannot turn a
 * loss into a win.
 */
const TOKEN_SOURCES: Record<keyof ChartTokens, readonly [token: string, fallback: string]> = {
  background: ["--surface-container-lowest", "#111015"],
  text: ["--on-surface-variant", "#c4bfc9"],
  grid: ["--outline-variant", "#443f4a"],
  border: ["--outline-variant", "#443f4a"],
  crosshair: ["--outline", "#918b98"],
  crosshairLabel: ["--surface-container-high", "#3a353f"],
  up: ["--success", "#00d69b"],
  down: ["--destructive", "#ff8f87"],
  entryMarker: ["--primary", "#d9a5ea"],
  win: ["--success", "#00d69b"],
  loss: ["--destructive", "#ff8f87"],
  scratch: ["--on-surface-variant", "#c4bfc9"],
  entryLine: ["--on-surface-variant", "#c4bfc9"],
  stopLine: ["--destructive", "#ff8f87"],
  targetLine: ["--success", "#00d69b"],
};

/**
 * One reused 1x1 canvas, created lazily so importing this module does nothing on the
 * server. Reused because a fresh canvas per colour would allocate around fifteen of them
 * per theme switch for no benefit.
 */
let colorCanvas: CanvasRenderingContext2D | null | undefined;

function colorContext(): CanvasRenderingContext2D | null {
  if (colorCanvas === undefined) {
    const canvas = document.createElement("canvas");
    canvas.width = 1;
    canvas.height = 1;
    // `willReadFrequently` because every call reads the pixel straight back; without it the
    // browser may keep the surface on the GPU and pay a readback stall each time.
    colorCanvas = canvas.getContext("2d", { willReadFrequently: true });
  }
  return colorCanvas;
}

/**
 * Any CSS colour the browser understands to an `rgb()`/`rgba()` string, or `null`.
 *
 * `null` rather than a guessed colour, because the caller has a documented fallback and a
 * silent wrong colour is the failure this whole function exists to prevent.
 *
 * The sentinel assignment is the load-bearing part. Assigning an unparseable value to
 * `fillStyle` is a no-op in the canvas spec — no throw, no warning, the previous value
 * stays. So the previous value is set to a known colour first and compared afterwards: if
 * it did not change, the string was not understood. Without that check an unsupported
 * colour space would read back as whatever the last successful colour happened to be.
 */
function toRgbString(value: string): string | null {
  const trimmed = value.trim();
  if (trimmed.length === 0) return null;

  const ctx = colorContext();
  if (ctx === null) return null;

  const sentinel = "#000000";
  ctx.fillStyle = sentinel;
  ctx.fillStyle = trimmed;
  // A token that genuinely IS black would compare equal to the sentinel and be rejected.
  // Accepted: no FortaFlow token is pure black, and the cost of the false negative is one
  // documented fallback colour rather than a silently mispainted chart.
  if (ctx.fillStyle === sentinel) return null;

  ctx.clearRect(0, 0, 1, 1);
  ctx.fillRect(0, 0, 1, 1);
  const data = ctx.getImageData(0, 0, 1, 1).data;
  // `noUncheckedIndexedAccess` is on, and a typed array's index signature is not narrowed
  // by its length, so each channel is defaulted rather than asserted.
  const r = data[0] ?? 0;
  const g = data[1] ?? 0;
  const b = data[2] ?? 0;
  const a = data[3] ?? 255;
  if (a === 255) return `rgb(${r}, ${g}, ${b})`;
  return `rgba(${r}, ${g}, ${b}, ${(a / 255).toFixed(3)})`;
}

/**
 * Reads every token off the element the chart lives in.
 *
 * Off the container rather than `document.documentElement` so a themed subtree — a light
 * card inside a dark page — resolves to the colours actually in force where the chart is
 * drawn, which is what the cascade already decided.
 */
function readTokens(element: HTMLElement): ChartTokens {
  const style = getComputedStyle(element);
  const resolved = {} as Record<keyof ChartTokens, string>;
  for (const key of Object.keys(TOKEN_SOURCES) as (keyof ChartTokens)[]) {
    const [token, fallback] = TOKEN_SOURCES[key];
    resolved[key] = toRgbString(style.getPropertyValue(token)) ?? fallback;
  }
  return resolved;
}

function outcomeColor(outcome: TradeOutcome, tokens: ChartTokens): string {
  if (outcome === "win") return tokens.win;
  if (outcome === "loss") return tokens.loss;
  return tokens.scratch;
}

/**
 * FortaFlow markers to lightweight-charts markers, preserving the incoming order.
 *
 * `tradeMarkers` already sorts ascending by time and the library requires that order, so
 * this maps one-to-one and never sorts, filters or reorders.
 *
 * The arrow carries the direction and the colour carries the result, so neither hue means
 * two things: an entry is always the brand colour with an arrow pointing the way the trade
 * was taken, and only the exit is tinted win or loss. Colouring entries by outcome would
 * make green mean "long" in one place and "profitable" in another on the same chart.
 */
function toSeriesMarkers(
  markers: readonly TradeMarker[],
  tokens: ChartTokens,
): SeriesMarker<Time>[] {
  return markers.map((marker) => ({
    // `ChartTime` is epoch seconds, which is what `UTCTimestamp` brands. The cast is the
    // one the alias exists to keep to a single site.
    time: marker.time as UTCTimestamp,
    position: marker.position,
    shape: marker.side === "buy" ? ("arrowUp" as const) : ("arrowDown" as const),
    color: marker.kind === "entry" ? tokens.entryMarker : outcomeColor(marker.outcome, tokens),
    text: marker.label,
    // Stable and unique across a chart: one trade contributes at most one entry and one
    // exit, so the pair cannot collide.
    id: `${marker.tradeId}-${marker.kind}`,
  }));
}

function priceLineColor(line: PriceLine, tokens: ChartTokens): string {
  if (line.kind === "stop") return tokens.stopLine;
  if (line.kind === "target") return tokens.targetLine;
  return tokens.entryLine;
}

export interface TradeChartProps {
  /** Candles to draw, ascending by time. Built by `barsToSeries` or `candlesToSeries`. */
  series: readonly ChartCandle[];
  /** Entry and exit markers from `tradeMarkers`, already in time order. */
  markers?: readonly TradeMarker[];
  /** Levels for the selected trade from `tradePriceLines`. Absent levels are simply absent. */
  priceLines?: readonly PriceLine[];
  /** From `describeChartCoverage`. Rendered above the chart when the window fell short. */
  coverage?: ChartCoverage | null;
  /** Trades that could not be placed, disclosed under the chart rather than dropped. */
  unplaceable?: readonly UnplaceableTrade[];
  /** How to name the price source, e.g. `Yahoo EUR/USD`, from `CandlesResponse.sourceLabel`. */
  sourceLabel?: string;
  /**
   * Pixel height of the plot. A definite height is required: lightweight-charts in a
   * zero-height container renders nothing and reports no error, which is a confusing
   * failure because a later window resize appears to fix it.
   */
  height?: number;
  className?: string;
}

export function TradeChart({
  series,
  markers = [],
  priceLines = [],
  coverage = null,
  unplaceable = [],
  sourceLabel,
  height = 420,
  className,
}: TradeChartProps) {
  const { resolved } = useTheme();
  const containerRef = useRef<HTMLDivElement>(null);
  const chartRef = useRef<IChartApi | null>(null);
  const seriesRef = useRef<ISeriesApi<"Candlestick"> | null>(null);
  const markersRef = useRef<ISeriesMarkersPluginApi<Time> | null>(null);
  const priceLinesRef = useRef<IPriceLine[]>([]);
  const [tokens, setTokens] = useState<ChartTokens | null>(null);

  const isEmpty = series.length === 0;

  // Create once. Never keyed on data or theme: recreating the chart throws away the
  // trader's zoom and scroll position, and both can be pushed into the existing instance.
  useEffect(() => {
    const element = containerRef.current;
    if (element === null || isEmpty) return;

    const chart = createChart(element, {
      // The library owns its own ResizeObserver under this flag. Adding a second one would
      // fight it, and mixing `autoSize` with explicit `resize()` makes the library ignore
      // the sizes and warn — a warning that is stripped from production builds.
      autoSize: true,
      timeScale: {
        // Defaults to false, so intraday bars would otherwise be labelled by date alone and
        // every bar in a session would share one label.
        timeVisible: true,
        // Defaults to true, which prints `hh:mm:ss` on bars that are never sub-minute.
        secondsVisible: false,
      },
      rightPriceScale: { borderVisible: true },
      crosshair: { mode: CrosshairMode.Normal },
    });
    const candles = chart.addSeries(CandlestickSeries, { borderVisible: false });

    chartRef.current = chart;
    seriesRef.current = candles;
    markersRef.current = createSeriesMarkers(candles, []);

    return () => {
      // Detach the plugin before removing the chart. `remove()` is documented as
      // irreversible, so anything still holding a handle into the torn-down internals has
      // to let go first.
      markersRef.current?.detach();
      chart.remove();
      // Nulled so no later effect can call into a removed chart, which is undefined
      // behaviour rather than a no-op. This is also what makes React 19 Strict Mode's
      // double-invoked effects correct in development.
      markersRef.current = null;
      seriesRef.current = null;
      chartRef.current = null;
      priceLinesRef.current = [];
    };
  }, [isEmpty]);

  // Theming. Declared before the effects that consume `tokens` so that on a theme change
  // the palette is refreshed in the same commit the markers and lines are redrawn from it.
  useEffect(() => {
    const element = containerRef.current;
    const chart = chartRef.current;
    const candles = seriesRef.current;
    if (element === null || chart === null || candles === null) return;

    const next = readTokens(element);
    setTokens(next);

    // `applyOptions` is a deep partial merge, so only the themed subtrees are sent.
    chart.applyOptions({
      layout: {
        // The structured form is mandatory. `layout.backgroundColor` does not exist in v5
        // and a flat string here is ignored without complaint.
        background: { type: ColorType.Solid, color: next.background },
        textColor: next.text,
      },
      grid: { vertLines: { color: next.grid }, horzLines: { color: next.grid } },
      crosshair: {
        vertLine: { color: next.crosshair, labelBackgroundColor: next.crosshairLabel },
        horzLine: { color: next.crosshair, labelBackgroundColor: next.crosshairLabel },
      },
      timeScale: { borderColor: next.border },
      rightPriceScale: { borderColor: next.border },
    });
    candles.applyOptions({
      upColor: next.up,
      downColor: next.down,
      wickUpColor: next.up,
      wickDownColor: next.down,
    });
    // `resolved` is what is actually painted, never `"system"`, so this fires on the real
    // switch rather than on the user's preference changing to something equivalent.
  }, [resolved, isEmpty]);

  useEffect(() => {
    const chart = chartRef.current;
    const candles = seriesRef.current;
    if (chart === null || candles === null) return;
    candles.setData(
      // Structurally a `CandlestickData` already; the cast is only the branded `time`.
      series.map((candle) => ({ ...candle, time: candle.time as UTCTimestamp })),
    );
    // After `setData`, so the range is computed from data that exists.
    chart.timeScale().fitContent();
  }, [series]);

  useEffect(() => {
    const plugin = markersRef.current;
    if (plugin === null || tokens === null) return;
    plugin.setMarkers(toSeriesMarkers(markers, tokens));
  }, [markers, tokens]);

  useEffect(() => {
    const candles = seriesRef.current;
    if (candles === null || tokens === null) return;

    // Removal takes the handle, not the price or the id, which is why they are kept.
    for (const line of priceLinesRef.current) candles.removePriceLine(line);
    priceLinesRef.current = priceLines.map((line) =>
      candles.createPriceLine({
        price: line.price,
        color: priceLineColor(line, tokens),
        lineWidth: 1,
        // Dashed for the levels that were intentions and solid for the entry, which is the
        // only one of the three that is a fact about what happened.
        lineStyle: line.kind === "entry" ? LineStyle.Solid : LineStyle.Dashed,
        axisLabelVisible: true,
        title: line.label,
      }),
    );
  }, [priceLines, tokens]);

  return (
    <div className={cn("flex flex-col gap-3", className)}>
      {coverage !== null && !coverage.complete && coverage.message !== null ? (
        <p className="text-warning border-warning/40 bg-warning/10 rounded-md border px-3 py-2 text-sm">
          {coverage.message}
        </p>
      ) : null}

      {isEmpty ? (
        <div
          className="border-border bg-surface-container-lowest text-on-surface-variant flex items-center justify-center rounded-md border text-sm"
          style={{ height }}
        >
          The price feed returned no bars for this period, so there is nothing to chart.
        </div>
      ) : (
        <div
          ref={containerRef}
          // An explicit height, not a percentage: see the `height` prop.
          style={{ height }}
          className="border-border overflow-hidden rounded-md border"
        />
      )}

      {sourceLabel !== undefined && sourceLabel.length > 0 ? (
        <p className="text-on-surface-variant text-xs">
          Prices from {sourceLabel}. Markers are placed on the bars this run was tested against.
        </p>
      ) : null}

      {unplaceable.length > 0 ? (
        <details className="border-border rounded-md border px-3 py-2 text-sm">
          {/* Disclosed rather than dropped: the trades exist in the metrics beside this
              chart, so a chart that simply omitted them would disagree with the numbers
              without saying so. */}
          <summary className="text-warning cursor-pointer">
            {unplaceable.length === 1
              ? "1 trade could not be drawn on this chart"
              : `${unplaceable.length} trades could not be drawn on this chart`}
          </summary>
          <ul className="text-on-surface-variant mt-2 space-y-1">
            {unplaceable.map((item) => (
              <li key={item.trade.id}>{item.reason}</li>
            ))}
          </ul>
        </details>
      ) : null}
    </div>
  );
}
