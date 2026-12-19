import type { ReactNode } from "react";
import { ArrowDownRight, ArrowUpRight } from "lucide-react";

import { NOT_REPORTED, instrumentAmount, netResult } from "@/components/providers/tableFormat";
import { Panel, PanelHeader, SectionLabel } from "@/components/ui/panel";
import { amount, currency, dateTime, toneFor } from "@/lib/format";
import type { ProviderExecution } from "@/lib/types/providers";
import { cn } from "@/lib/utils";

/**
 * The trade-history table — one row per execution, which MetaTrader calls a deal.
 *
 * Presentational, like `PositionsTable`, and for the same reason: the account screen and
 * the dashboard each already own a query for these rows, and a component that fetched for
 * itself would add a third request that neither could deduplicate against.
 *
 * WHY THERE IS NO `currencyCode` PROP HERE
 * There is one on `PositionsTable` because a position carries no denomination of its own.
 * An execution does — `feeCurrency` is on the row and is non-null — so the row can state
 * its own units without the caller being asked to supply them, which also means a table
 * fed from two accounts denominated differently stays correct per row rather than being
 * stamped with one caller-level guess. See `moneyCode` below for the one caveat.
 */
export interface ExecutionsTableProps {
  executions: readonly ProviderExecution[];
  /** Rendered in place of the table when `executions` is empty. */
  emptyLabel: string;
  /** Drop the commission and swap columns, for narrow surfaces like the dashboard. */
  compact?: boolean;
}

/**
 * The denomination for a row's money columns.
 *
 * `fee_currency` is written as `asString(raw["feeCurrency"]) ?? ""` in
 * `supabase/functions/connector/ingest-rows.ts`, so an empty string is the normal value for
 * a provider that does not report one, not a corrupted row. Null is therefore "we were never
 * told", and the money formatter below drops the symbol for it rather than letting
 * `currency` apply its USD default — that default is right across the rest of the app and
 * wrong for broker data, where it would print a euro commission as `$12.30`. When a provider
 * DOES report `EUR` the row renders `€12.30`, per row, so a table fed from two differently
 * denominated accounts stays correct in both.
 *
 * The one caveat worth recording: this is the currency of the *fee*, and it is being used
 * for the P&L columns as well. On MetaTrader they are the same thing — deal profit and
 * commission are both booked in the account's denomination — so this is right for every
 * provider currently ingested. A provider that ever billed fees in a different currency
 * from the profit would make the Gross column visibly wrong here, which is better than the
 * silent dollar sign it replaces, but it would be the signal to add a profit currency to
 * the row rather than to widen this function.
 */
function moneyCode(execution: ProviderExecution): string | null {
  const code = execution.feeCurrency.trim();
  return code === "" ? null : code;
}

/**
 * The columns.
 *
 * `costs` marks the three that `compact` drops. Commission and swap are dropped because the
 * brief for the dashboard's recent-trades panel asks for them to be — the surface is narrow
 * and the components are detail. Net goes with them deliberately: it is the *conclusion* of
 * those two columns, and leaving it beside a "Gross P&L" that no longer has any costs next
 * to it invites the reading that the difference between them is unexplained. The compact
 * table therefore states one honest, clearly-labelled figure per fill, and the full table is
 * where a trader reconciles it.
 */
const COLUMNS: readonly {
  readonly label: string;
  readonly numeric: boolean;
  readonly costs: boolean;
}[] = [
  { label: "Date", numeric: false, costs: false },
  { label: "Symbol", numeric: false, costs: false },
  { label: "Side", numeric: false, costs: false },
  { label: "Price", numeric: true, costs: false },
  { label: "Quantity", numeric: true, costs: false },
  /*
    Labelled `Gross P&L` rather than `P&L` because that is what `realisedPnl` is: the
    provider's profit figure *before* its costs, which is why `netResult` exists at all. The
    house trade table on `accounts.index.tsx` already names this triplet Gross / Costs / Net,
    and a bare "P&L" beside a "Net" column reads as though one of the two is redundant.
  */
  { label: "Gross P&L", numeric: true, costs: false },
  { label: "Commission", numeric: true, costs: true },
  { label: "Swap", numeric: true, costs: true },
  { label: "Net", numeric: true, costs: true },
];

const CELL = "data-mono whitespace-nowrap px-5 py-2.5";
const NUMERIC_CELL = `${CELL} text-right tabular-nums`;

export function ExecutionsTable({
  executions,
  emptyLabel,
  /*
    Defaulted here rather than at the call sites. `exactOptionalPropertyTypes` is on, so a
    caller that does not care about the compact variant omits the prop entirely rather than
    passing `undefined` — and the dashboard, which is the reason the prop exists, is the
    only caller that will ever set it. The full table is the default because it is the
    lossless one; a surface has to ask to be shown less.
  */
  compact = false,
}: ExecutionsTableProps) {
  const columns = compact ? COLUMNS.filter((column) => !column.costs) : COLUMNS;

  /*
    Compact is only ever hosted inside a panel that already titles it (the dashboard's
    "Recent broker trades"), so it renders bare: a second frame and a second header inside
    the first read as two nested cards saying the same thing.
  */
  const Frame = compact ? BareFrame : Panel;

  return (
    <Frame padded={false}>
      <div className={compact ? "hidden" : "p-5"}>
        <PanelHeader
          title={compact ? "Recent fills" : "Trade history"}
          /*
            "Fills" and not "trades". One round-trip position produces at least two of these
            rows, so a count here is not a count of trades, and a panel that called them
            trades would double a trader's apparent activity.
          */
          subtitle="Every fill your broker reported, newest first."
        />
      </div>

      {executions.length === 0 ? (
        <p
          className={cn(
            "type-value text-on-surface-variant",
            compact ? "py-6 text-center" : "px-5 pb-5 pt-4",
          )}
        >
          {emptyLabel}
        </p>
      ) : (
        /*
          Horizontal scroll rather than a responsive card stack, matching `PositionsTable`
          and the house tables it follows. `min-w` is set per variant because the variants
          genuinely differ in width: nine columns need more room than the 620 the house
          tables use, and the compact six would otherwise scroll on a narrow dashboard panel
          for columns it is not even rendering.
        */
        <div className="overflow-x-auto">
          <table className={cn("type-value w-full", compact ? "min-w-[680px]" : "min-w-[980px]")}>
            <caption className="sr-only">
              {compact
                ? "Recent fills read from your broker: date, symbol, side, execution price, quantity and gross profit or loss."
                : "Fills read from your broker: date, symbol, side, execution price, quantity, gross profit or loss, commission, swap and the net result."}
            </caption>
            <thead>
              <tr className="border-b border-outline-variant text-left">
                {columns.map((column) => (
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
              {executions.map((execution) => {
                const code = moneyCode(execution);
                /*
                  Two formatters rather than one options object: a fill whose provider never
                  named a currency prints an unadorned figure, because `currency`'s USD
                  default would stamp a dollar sign on a denomination nobody reported. The
                  column heading and the neighbouring rows carry the unit well enough for a
                  bare number to be readable here, which is not true of a lone tile — see
                  `ProviderSummaryTiles`, which withholds the figure instead.
                */
                const money = (value: number | null) => {
                  if (value === null) return NOT_REPORTED;
                  return code === null
                    ? amount(value, { sign: true })
                    : currency(value, { sign: true, code });
                };
                const net = netResult(execution);

                return (
                  <tr key={execution.id} className="border-b border-outline-variant last:border-0">
                    <td className={cn(CELL, "text-on-surface-variant")}>
                      {/* Non-null by the type: the column is `not null default now()`. */}
                      {dateTime(execution.executedAt)}
                    </td>

                    <td
                      className={cn(CELL, "text-on-surface")}
                      /* The broker's raw spelling when it differs. A hint only — see
                         `PositionsTable`, where the same caveat is written out in full. */
                      title={
                        execution.providerSymbol !== execution.symbol
                          ? execution.providerSymbol
                          : undefined
                      }
                    >
                      {execution.symbol}
                    </td>

                    {/*
                      `buy`/`sell`, never `long`/`short`. An execution's side is
                      `ProviderSide` and a position's is `Direction`; the two vocabularies
                      are kept apart because collapsing them is how a short eventually
                      renders as a buy. Neutral tone with an arrow for the same reason as in
                      `PositionsTable`: the green/red pair on this row means P&L and must not
                      also mean direction, and the word carries the meaning so the colour
                      never has to (WCAG 1.4.1).
                    */}
                    <td className="px-5 py-2.5 font-semibold uppercase text-on-surface-variant">
                      <span className="inline-flex items-center gap-1.5">
                        {execution.side === "buy" ? (
                          <ArrowUpRight className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                        ) : (
                          <ArrowDownRight className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                        )}
                        {execution.side}
                      </span>
                    </td>

                    <td className={cn(NUMERIC_CELL, "text-on-surface")}>
                      {instrumentAmount(execution.price)}
                    </td>
                    <td className={cn(NUMERIC_CELL, "text-on-surface-variant")}>
                      {instrumentAmount(execution.quantity)}
                    </td>

                    <td
                      className={cn(
                        NUMERIC_CELL,
                        execution.realisedPnl === null
                          ? "text-on-surface-variant"
                          : toneFor(execution.realisedPnl),
                      )}
                    >
                      {money(execution.realisedPnl)}
                    </td>

                    {compact ? null : (
                      <>
                        {/*
                          Commission and swap are separate columns rather than the single
                          combined `Costs` cell the house trade table uses, and that is the
                          point of the columns existing. Migration 0014 stored the components
                          precisely so this table could show them instead of digging them back
                          out of the raw payload client-side; folding them into one sum here
                          would re-hide what that migration exposed.

                          Both are null on every row ingested before 0014 — that is the honest
                          answer for a row whose components were never stored — so they get a
                          dash rather than a zero, and are never summed with each other. They
                          are also NOT tone-coloured: a cost is negative by convention on
                          every row, so `toneFor` would paint the whole column red and say
                          nothing, while the leading `-` from `{ sign: true }` already carries
                          it.
                        */}
                        <td className={cn(NUMERIC_CELL, "text-on-surface-variant")}>
                          {money(execution.commission)}
                        </td>
                        <td className={cn(NUMERIC_CELL, "text-on-surface-variant")}>
                          {money(execution.swap)}
                        </td>
                        <td
                          className={cn(
                            NUMERIC_CELL,
                            net === null ? "text-on-surface-variant" : toneFor(net),
                          )}
                        >
                          {money(net)}
                        </td>
                      </>
                    )}
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </Frame>
  );
}

/** The compact variant's frame: no surface, no border — the host panel supplies both. */
function BareFrame({ children }: { children: ReactNode; padded?: boolean }) {
  return <div className="-mx-1">{children}</div>;
}
