import { Link } from "@tanstack/react-router";
import { TriangleAlert } from "lucide-react";
import { StatusPill } from "@/components/ui/status-pill";
import { StrategyActions } from "@/components/strategy/StrategyActions";
import { count, percent, ratio, shortDate, toneFor } from "@/lib/format";
import { cn } from "@/lib/utils";
import type { Strategy } from "@/lib/types";

/**
 * Below this many trades a strategy's three figures describe a sample, not a strategy.
 *
 * 30 is the floor `src/lib/backtest/summary.ts` and the backtest routes already use for
 * the same judgement, so the library agrees with the run pages a trader clicks through
 * to rather than presenting nine trades as settled and then hedging one screen later.
 *
 * Exported because the library route decides its own copy from the same number, and two
 * constants named the same thing in two files is how they drift.
 */
export const MEANINGFUL_SAMPLE = 30;

/**
 * How the whole card stays clickable without swallowing the actions menu.
 *
 * The obvious construction — wrap the card in `<Link>` — is what this replaces, and it
 * cannot survive a menu button inside it. An interactive control nested inside an anchor
 * is invalid HTML, and browsers resolve it by treating the click as the anchor's: opening
 * the menu would navigate to the strategy page instead. Cancelling that with
 * `preventDefault` on the trigger is the usual patch and it is a bad one, because the
 * anchor still contains a button as far as assistive technology is concerned, and it
 * breaks middle-click and ctrl-click on the surrounding card.
 *
 * So the anchor is narrowed to the title, where the accessible name belongs, and an
 * absolutely-positioned pseudo-element stretches it back over the card. The card gets a
 * `relative` positioning context; anything that must stay clickable — exactly one thing,
 * the menu — sits above the overlay with `relative z-10`. One anchor, named by the
 * strategy, covering the whole surface, with a real href that ctrl-click still honours.
 *
 * The cost is that text inside the card can no longer be selected by dragging across it.
 * That was already true of the full-card link this replaces, and a library row is a
 * navigation target rather than a place anyone copies prose out of.
 */
const STRETCHED = "after:absolute after:inset-0 after:content-['']";

/** The sample-size caveat, once, so the row and the card cannot word it differently. */
function sampleCaveat(trades: number): string {
  return `${count(trades)} ${trades === 1 ? "trade" : "trades"} so far — under ${MEANINGFUL_SAMPLE} these figures describe the sample, not the rules.`;
}

type ItemProps = {
  strategy: Strategy;
};

/**
 * The default layout: one strategy per line, scannable down a column.
 *
 * Rows rather than cards by default because a library is read by comparing — a trader
 * looking for "which of these is actually working" reads the win-rate column downwards,
 * and cards force that comparison to jump around a grid. The figures are therefore laid
 * out on a fixed track so they line up between rows, which is the entire advantage a
 * list has and is lost the moment they are allowed to sit where the name leaves room.
 *
 * Below `md` the stats track is dropped rather than wrapped. Three columns of numbers on
 * a phone reduces each to two or three characters wide, and the honest version of a row
 * that cannot show its figures is one that shows the name, the status and the way in.
 */
/**
 * Column captions for the list. They exist once, above the rows, rather than as tiny
 * labels repeated inside every row, so each row is one line of figures that lines up
 * with the one above it. The tracks mirror the row's widths exactly.
 */
export function StrategyListHeader() {
  return (
    <div
      aria-hidden
      className="hidden items-center gap-3 border-b border-outline-variant bg-surface-container-low px-4 py-2 md:flex"
    >
      <span className="label-caps flex-1 text-on-surface-variant">Strategy</span>
      <div className="flex shrink-0 items-center gap-6">
        <span className="label-caps w-14 text-right text-on-surface-variant">Trades</span>
        <span className="label-caps w-16 text-right text-on-surface-variant">Win</span>
        <span className="label-caps w-16 text-right text-on-surface-variant">PF</span>
        <span className="label-caps w-20 text-right text-on-surface-variant">Net</span>
      </div>
      <span className="label-caps hidden w-24 text-right text-on-surface-variant sm:block">
        Status
      </span>
      <span className="w-8 shrink-0" />
    </div>
  );
}

export function StrategyListRow({ strategy }: ItemProps) {
  const thin = strategy.stats.trades > 0 && strategy.stats.trades < MEANINGFUL_SAMPLE;

  return (
    <div className="relative flex items-center gap-3 border-b border-outline-variant/70 px-4 py-3.5 transition-colors last:border-b-0 hover:bg-surface-container">
      <div className="min-w-0 flex-1">
        <div className="flex min-w-0 items-center gap-2">
          <Link
            to="/strategies/$strategyId"
            params={{ strategyId: strategy.id }}
            className={cn("truncate type-value font-semibold text-on-surface", STRETCHED)}
          >
            {strategy.name}
          </Link>
          {thin ? (
            /*
              The grid card can afford to state the caveat as a sentence; a row is one
              line by design and cannot. So the icon carries it two ways instead: `title`
              for a pointer, and visually-hidden text for a screen reader — colour is not
              allowed to be the only carrier of a warning about whether the numbers beside
              it mean anything.

              `aria-hidden` on the glyph and the sentence in a sibling span, rather than
              `aria-label` on the SVG: an aria-label on an element with no role is not
              reliably exposed, and lucide emits a bare <svg> with no role at all.
            */
            <span
              className="inline-flex shrink-0 items-center text-warning"
              title={sampleCaveat(strategy.stats.trades)}
            >
              <TriangleAlert className="h-3.5 w-3.5" aria-hidden />
              <span className="sr-only">{sampleCaveat(strategy.stats.trades)}</span>
            </span>
          ) : null}
        </div>
        <p className="data-mono mt-0.5 truncate type-meta text-on-surface-variant">
          {strategy.instruments.join(", ")} · {strategy.timeframe} · v{strategy.version} · updated{" "}
          {shortDate(strategy.updatedAt)}
        </p>
      </div>

      {/* Visually-hidden labels keep each figure named for a screen reader, since the
          visible captions live once in StrategyListHeader. */}
      <dl className="hidden shrink-0 items-center gap-6 md:flex">
        <div className="w-14 text-right">
          <dt className="sr-only">Trades</dt>
          <dd
            className={cn(
              "data-mono type-value",
              strategy.stats.trades ? "text-on-surface-variant" : "text-outline",
            )}
          >
            {strategy.stats.trades ? count(strategy.stats.trades) : "—"}
          </dd>
        </div>
        <div className="w-16 text-right">
          <dt className="sr-only">Win rate</dt>
          <dd className="data-mono type-value text-on-surface">
            {strategy.stats.trades ? percent(strategy.stats.winRate) : "—"}
          </dd>
        </div>
        <div className="w-16 text-right">
          <dt className="sr-only">Profit factor</dt>
          <dd className="data-mono type-value text-on-surface">
            {strategy.stats.trades ? ratio(strategy.stats.profitFactor) : "—"}
          </dd>
        </div>
        <div className="w-20 text-right">
          <dt className="sr-only">Net return</dt>
          <dd
            className={cn(
              "data-mono type-value font-semibold",
              toneFor(strategy.stats.netReturnPct),
            )}
          >
            {strategy.stats.trades ? percent(strategy.stats.netReturnPct, { sign: true }) : "—"}
          </dd>
        </div>
      </dl>

      {/*
        A fixed slot, not a content-width pill, and it is the difference between a list
        and three rows that happen to be stacked. The pill is the last thing before the
        menu, so its width sets where everything to its left ends: "testing" is seven
        characters and "draft" is five, which measured as an 11px swing in the right edge
        of the numbers column. Columns that move by a few pixels per row are worse than no
        columns at all, because the eye reads the jitter as data. `w-24` clears the widest
        label ("archived") and `justify-end` keeps the pill against the menu rather than
        floating in the middle of its own slot.
      */}
      <div className="hidden w-24 shrink-0 justify-end sm:flex">
        <StatusPill status={strategy.status} />
      </div>

      {/* The one element that has to sit above the stretched anchor's overlay. */}
      <StrategyActions strategy={strategy} context="library" className="relative z-10" />
    </div>
  );
}

/**
 * The alternative layout: the card the library shipped with, kept intact.
 *
 * Retained rather than replaced because it is genuinely better for a small library that
 * is being browsed rather than audited — the description is visible, which a row cannot
 * afford, and at three or four strategies there is nothing to scan down.
 */
export function StrategyGridCard({ strategy }: ItemProps) {
  return (
    /* Hover lifts the border to the solid outline token, not a half-alpha brand tint.
       Flat and architectural: the card gains an edge, it does not light up. */
    <div className="relative flex h-full flex-col rounded-lg border border-outline-variant bg-surface-container-lowest p-5 transition-colors hover:border-outline">
      <div className="grid grid-cols-[minmax(0,1fr)_auto] items-start gap-3">
        <div className="min-w-0">
          <h3 className="truncate type-section-title text-on-surface">
            <Link
              to="/strategies/$strategyId"
              params={{ strategyId: strategy.id }}
              className={STRETCHED}
            >
              {strategy.name}
            </Link>
          </h3>
          <p className="data-mono mt-1 type-meta text-on-surface-variant">
            {strategy.instruments.join(", ")} · {strategy.timeframe} · v{strategy.version}
          </p>
        </div>
        <div className="flex shrink-0 items-center gap-1">
          <StatusPill status={strategy.status} />
          <StrategyActions strategy={strategy} context="library" className="relative z-10" />
        </div>
      </div>

      <p className="mt-3 line-clamp-2 type-value text-on-surface-variant">{strategy.description}</p>

      <div className="mt-4 grid grid-cols-3 gap-2 border-t border-outline-variant pt-4">
        <div>
          <p className="label-caps text-on-surface-variant">Win rate</p>
          <p className="data-mono mt-1 type-value text-on-surface">
            {strategy.stats.trades ? percent(strategy.stats.winRate) : "—"}
          </p>
        </div>
        <div>
          <p className="label-caps text-on-surface-variant">PF</p>
          <p className="data-mono mt-1 type-value text-on-surface">
            {strategy.stats.trades ? ratio(strategy.stats.profitFactor) : "—"}
          </p>
        </div>
        <div>
          <p className="label-caps text-on-surface-variant">Net</p>
          <p className={cn("data-mono mt-1 type-value", toneFor(strategy.stats.netReturnPct))}>
            {strategy.stats.trades ? percent(strategy.stats.netReturnPct, { sign: true }) : "—"}
          </p>
        </div>
      </div>

      <p className="mt-4 type-meta text-on-surface-variant">
        Updated {shortDate(strategy.updatedAt)}
      </p>

      {/*
        The three figures above are arithmetic on however many trades the strategy has,
        and the card gives no clue how many that is. A 78% win rate over nine trades and
        one over four hundred render identically, so the sample size is stated wherever it
        is too small to carry them — beside the numbers, not one screen deeper. The icon
        is decorative; the sentence is the whole signal, so colour is not doing this alone.
      */}
      {strategy.stats.trades > 0 && strategy.stats.trades < MEANINGFUL_SAMPLE ? (
        <p className="mt-3 flex items-start gap-2 border-t border-outline-variant pt-3 type-meta text-warning">
          <TriangleAlert className="mt-px h-3.5 w-3.5 shrink-0" aria-hidden />
          <span>{sampleCaveat(strategy.stats.trades)}</span>
        </p>
      ) : null}
    </div>
  );
}
