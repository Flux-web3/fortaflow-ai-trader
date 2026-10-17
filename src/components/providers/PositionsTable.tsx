import { ArrowDownRight, ArrowUpRight } from "lucide-react";

import { NOT_REPORTED, instrumentAmount } from "@/components/providers/tableFormat";
import { Panel, PanelHeader, SectionLabel } from "@/components/ui/panel";
import { amount, currency, dateTime, toneFor } from "@/lib/format";
import type { ProviderPosition } from "@/lib/types/providers";
import { cn } from "@/lib/utils";

/**
 * The open-positions table.
 *
 * WHY THIS TAKES DATA AND NOT AN ACCOUNT ID
 * It fetches nothing. Three surfaces show open positions — the account detail screen, the
 * connection screen and the dashboard — and each one already owns a query with its own
 * cache key, poll interval and error state. A component that fetched for itself would give
 * those surfaces a fourth request they did not ask for and could not deduplicate, and the
 * two copies of the same account's positions would then be free to disagree on screen.
 *
 * `currencyCode` is nullable and separate from the rows on purpose. It belongs to the
 * *account*, not to a position — `ProviderPosition` carries no denomination — and it is
 * null both when the provider never reported one and when the caller is showing positions
 * from more than one account at once. In both cases the honest render is an unadorned
 * figure rather than a dollar sign guessed on the account's behalf, which is what `amount`
 * is for: `currency` defaults an absent code to USD, correctly for the rest of the app and
 * wrongly here, where an absent code means the broker never said. A table can afford the
 * bare figure because the column heading and its neighbours carry the context a lone tile
 * would have to supply by itself — see `ProviderSummaryTiles`, which withholds instead.
 */
export interface PositionsTableProps {
  positions: readonly ProviderPosition[];
  /** Account denomination for money columns. Null when unknown or mixed. */
  currencyCode: string | null;
  /** Rendered in place of the table when `positions` is empty. */
  emptyLabel: string;
}

/**
 * The columns, declared once.
 *
 * The header and the `min-w` on the table below both depend on this list, and they drifted
 * apart the moment they were written out twice. `numeric` is what earns a column right
 * alignment and tabular figures: a right-aligned column of mono digits can be scanned for
 * magnitude down its edge, which is the whole reason a trading table is not a list of
 * cards. The two text columns are left-aligned so they do not float away from the row.
 */
const COLUMNS: readonly { readonly label: string; readonly numeric: boolean }[] = [
  { label: "Symbol", numeric: false },
  { label: "Side", numeric: false },
  { label: "Volume", numeric: true },
  { label: "Entry", numeric: true },
  { label: "Current", numeric: true },
  { label: "Stop loss", numeric: true },
  { label: "Take profit", numeric: true },
  { label: "Unrealised", numeric: true },
  { label: "Opened", numeric: true },
  { label: "Ticket", numeric: true },
];

/** `data-mono` and the table's own `type-value` compose; a numeric cell is both. */
const CELL = "data-mono whitespace-nowrap px-5 py-2.5";
const NUMERIC_CELL = `${CELL} text-right tabular-nums`;

export function PositionsTable({ positions, currencyCode, emptyLabel }: PositionsTableProps) {
  /*
    Built once per render rather than inline at the call site below, and as a function
    rather than an options object because the two branches now call different formatters:
    a known code goes through `currency` for its symbol, an unknown one through `amount`,
    which prints the figure with no unit at all. Passing a null code to `currency` would
    silently denominate the account in dollars.
  */
  const money = (value: number) =>
    currencyCode === null
      ? amount(value, { sign: true })
      : currency(value, { sign: true, code: currencyCode });

  return (
    <Panel padded={false}>
      <div className="p-5">
        <PanelHeader
          title="Open positions"
          /*
            The subtitle states the KNOWN LIMITATION on `ProviderPosition` in plain words
            rather than leaving it in a doc comment no trader will read. The upsert key is
            `(user_id, account_id, provider_symbol, side)`, so a hedging account holding
            three long EURUSD tickets is stored — and therefore shown — as one row.
          */
          subtitle="Read from your broker. One row per symbol and side, not per ticket."
        />
      </div>

      {positions.length === 0 ? (
        <p className="px-5 pb-5 pt-4 type-value text-on-surface-variant">{emptyLabel}</p>
      ) : (
        /*
          Horizontal scroll, not a card stack below some breakpoint. Ten columns of aligned
          figures is the point of this table — a trader compares stop losses down a column —
          and a card rewrite for mobile throws that away and doubles the markup that has to
          stay correct. `min-w` is 1080 rather than the 620 the house tables use because
          there are ten columns here rather than seven; it is the width at which no cell
          wraps, and it is why the scroll container exists at all.
        */
        <div className="overflow-x-auto">
          <table className="type-value w-full min-w-[1080px]">
            <caption className="sr-only">
              Open positions read from your broker: symbol, side, volume, entry price, current
              price, stop loss, take profit, unrealised profit or loss, open time and broker ticket.
            </caption>
            <thead>
              <tr className="border-b border-outline-variant text-left">
                {COLUMNS.map((column) => (
                  <th
                    key={column.label}
                    scope="col"
                    className={cn("px-5 py-2.5", column.numeric && "text-right")}
                  >
                    <SectionLabel>{column.label}</SectionLabel>
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {positions.map((position) => (
                <tr key={position.id} className="border-b border-outline-variant last:border-0">
                  <td
                    className={cn(CELL, "text-on-surface")}
                    /*
                      The broker's own spelling, when it differs from the normalised symbol
                      — `EURUSD.pro` against `EURUSD`. A hint and nothing more: `title` is
                      invisible to keyboard and touch users, so it may never carry meaning
                      the row depends on. It does not here, because `symbol` preserves the
                      broker's suffix already and this only ever restores letter case.
                    */
                    title={
                      position.providerSymbol !== position.symbol
                        ? position.providerSymbol
                        : undefined
                    }
                  >
                    {position.symbol}
                  </td>

                  {/*
                    Side is a direction, not an outcome, and this table already spends the
                    green/red pair on unrealised P&L four columns along. Painting every
                    short red as well would tell a trader their profitable shorts were
                    losing — the mistake `backtests.$backtestId.tsx` records having made and
                    undone in its own trades table. The arrow carries the direction and the
                    word states it, so neither rests on colour (WCAG 1.4.1).

                    The word is `long`/`short` and never `buy`/`sell`. `side` here is
                    `Direction`, matching the `provider_position_side` enum; an execution's
                    side is `ProviderSide`. Collapsing the two vocabularies is how a short
                    eventually renders as a buy.
                  */}
                  <td className="px-5 py-2.5 font-semibold uppercase text-on-surface-variant">
                    <span className="inline-flex items-center gap-1.5">
                      {position.side === "long" ? (
                        <ArrowUpRight className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                      ) : (
                        <ArrowDownRight className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                      )}
                      {position.side}
                    </span>
                  </td>

                  <td className={cn(NUMERIC_CELL, "text-on-surface-variant")}>
                    {instrumentAmount(position.quantity)}
                  </td>
                  <td className={cn(NUMERIC_CELL, "text-on-surface-variant")}>
                    {instrumentAmount(position.entryPrice)}
                  </td>
                  <td className={cn(NUMERIC_CELL, "text-on-surface")}>
                    {instrumentAmount(position.markPrice)}
                  </td>

                  {/*
                    Stop loss and take profit are the two columns where the null rule is not
                    a nicety. A dash here says "no protection is set on this trade", which is
                    a thing a trader needs to see and act on; `0.00` would say a stop exists
                    and sits at zero, which is both false and reassuring.
                  */}
                  <td className={cn(NUMERIC_CELL, "text-on-surface-variant")}>
                    {instrumentAmount(position.stopLoss)}
                  </td>
                  <td className={cn(NUMERIC_CELL, "text-on-surface-variant")}>
                    {instrumentAmount(position.takeProfit)}
                  </td>

                  <td
                    className={cn(
                      NUMERIC_CELL,
                      /*
                        One rule for sign colour, in `format`, rather than three inline
                        comparisons per table. `{ sign: true }` keeps the leading +/-, so the
                        sign never rests on colour alone (WCAG 1.4.1) — and a null is a dash
                        in the neutral tone `toneFor` gives zero, which is correct: an
                        unreported P&L is not a flat one, and the dash says so where the
                        colour cannot.
                      */
                      position.unrealisedPnl === null
                        ? "text-on-surface-variant"
                        : toneFor(position.unrealisedPnl),
                    )}
                  >
                    {position.unrealisedPnl === null ? NOT_REPORTED : money(position.unrealisedPnl)}
                  </td>

                  <td className={cn(NUMERIC_CELL, "text-on-surface-variant")}>
                    {position.openedAt === null ? NOT_REPORTED : dateTime(position.openedAt)}
                  </td>

                  {/*
                    The ticket is the LAST ticket written for this symbol and side, not an
                    identifier for the row's whole exposure — see the subtitle above. It is
                    quiet, last and unemphasised for that reason: it is useful for finding
                    the trade in the broker's own terminal and is not a key a trader should
                    reconcile a volume against.
                  */}
                  <td className={cn(NUMERIC_CELL, "text-on-surface-variant")}>
                    {position.externalId ?? NOT_REPORTED}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Panel>
  );
}
