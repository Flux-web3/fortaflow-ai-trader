import { Coins, TrendingDown, TrendingUp, Wallet } from "lucide-react";
import { SectionLabel } from "@/components/ui/panel";
import { StatRow } from "@/components/ui/metric-card";
import { integrationService } from "@/lib/services";
import { cn } from "@/lib/utils";
import type { PublicAccount, PublicBalance, PublicPosition } from "@/lib/types";

/**
 * The stored balances, positions and equity for one account.
 *
 * WHY THIS DOES NOT USE THE APP'S `currency()` HELPER
 * That helper is hardcoded to USD with two decimal places, which is right for a
 * MetaTrader account denominated in dollars and wrong in two directions for an
 * exchange: it would print "$0.05" for 0.0512 BTC and stamp a dollar sign on a balance
 * settled in USDT. Amounts here are formatted as a number and labelled with the
 * provider's own asset ticker, which is the only honest option when the denomination
 * is whatever the account says it is.
 *
 * WHY AN EMPTY BALANCE LIST IS A SENTENCE AND NOT AN EMPTY TABLE
 * Only non-zero holdings cross the wire — a spot account enumerates hundreds of assets
 * and nearly all are zero — so an empty list genuinely means the account holds nothing.
 * That is a different fact from "the first sync has not finished", which is what an
 * absent list means, and `accountData().recorded` is the flag that tells them apart.
 * Rendering both as an empty table would tell a trader with a funded account that it
 * is empty.
 */

/** Enough precision for 8-decimal crypto without printing 18 zeros for a fiat balance. */
function assetAmount(value: number): string {
  const digits = Math.abs(value) >= 1000 ? 2 : Math.abs(value) >= 1 ? 4 : 8;
  return value.toLocaleString("en-US", { maximumFractionDigits: digits });
}

export function AccountDataPanel({
  account,
  className,
}: {
  account: PublicAccount;
  className?: string;
}) {
  const data = integrationService.accountData(account);
  const denomination = account.currency ?? account.settleAsset;

  if (!data.recorded) {
    return (
      <p className={cn("text-[12px] text-on-surface-variant", className)}>
        Nothing recorded for this account yet. Balances and positions appear once its first sync
        finishes.
      </p>
    );
  }

  return (
    <div className={cn("flex flex-col gap-4", className)}>
      {data.equity !== null ? (
        <div className="rounded-lg border border-outline-variant bg-surface-container-high p-3.5">
          <div className="flex items-center gap-1.5">
            <Wallet className="h-3.5 w-3.5 text-on-surface-variant" />
            <SectionLabel>Equity</SectionLabel>
          </div>
          <p className="data-mono mt-1 text-[18px] text-on-surface">
            {assetAmount(data.equity)}
            {denomination ? (
              <span className="ml-1.5 text-[12px] text-on-surface-variant">{denomination}</span>
            ) : null}
          </p>
          <p className="mt-0.5 text-[11px] text-on-surface-variant">
            As at this account's last sync, in the denomination the provider reports.
          </p>
        </div>
      ) : null}

      <BalanceList balances={data.balances} />
      <PositionList positions={data.positions} />
    </div>
  );
}

function BalanceList({ balances }: { balances: PublicBalance[] }) {
  return (
    <div>
      <div className="flex items-center gap-1.5">
        <Coins className="h-3.5 w-3.5 text-on-surface-variant" />
        <SectionLabel>Holdings</SectionLabel>
      </div>
      {balances.length === 0 ? (
        <p className="mt-1.5 text-[12px] text-on-surface-variant">
          This account holds nothing. Only non-zero holdings are stored, so this is a real zero
          rather than a gap in the data.
        </p>
      ) : (
        <div className="mt-1 divide-y divide-outline-variant">
          {balances.map((balance) => (
            <StatRow
              key={balance.asset}
              label={
                balance.locked > 0
                  ? `${balance.asset} · ${assetAmount(balance.locked)} held in orders`
                  : balance.asset
              }
              value={assetAmount(balance.total)}
            />
          ))}
        </div>
      )}
    </div>
  );
}

function PositionList({ positions }: { positions: PublicPosition[] }) {
  return (
    <div>
      <div className="flex items-center gap-1.5">
        <TrendingUp className="h-3.5 w-3.5 text-on-surface-variant" />
        <SectionLabel>Open positions</SectionLabel>
      </div>
      {positions.length === 0 ? (
        <p className="mt-1.5 text-[12px] text-on-surface-variant">Nothing open on this account.</p>
      ) : (
        <ul className="mt-2 flex flex-col gap-2">
          {positions.map((position) => (
            <li
              key={`${position.symbol}-${position.side}`}
              className="rounded-lg border border-outline-variant p-3"
            >
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0">
                  <p className="truncate text-[12px] font-medium text-on-surface">
                    {position.symbol}
                    <span
                      className={cn(
                        "ml-2 text-[11px] font-semibold uppercase",
                        position.side === "long" ? "text-secondary" : "text-destructive",
                      )}
                    >
                      {position.side}
                    </span>
                  </p>
                  <p className="data-mono mt-0.5 truncate text-[11px] text-on-surface-variant">
                    {assetAmount(position.quantity)}
                    {position.entryPrice !== null ? ` @ ${assetAmount(position.entryPrice)}` : ""}
                    {position.leverage !== null ? ` · ${position.leverage}x` : ""}
                  </p>
                </div>
                {position.unrealisedPnl !== null ? (
                  <p
                    className={cn(
                      "data-mono flex shrink-0 items-center gap-1 text-[12px]",
                      position.unrealisedPnl >= 0 ? "text-secondary" : "text-destructive",
                    )}
                  >
                    {position.unrealisedPnl >= 0 ? (
                      <TrendingUp className="h-3 w-3" />
                    ) : (
                      <TrendingDown className="h-3 w-3" />
                    )}
                    {assetAmount(position.unrealisedPnl)}
                  </p>
                ) : null}
              </div>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
