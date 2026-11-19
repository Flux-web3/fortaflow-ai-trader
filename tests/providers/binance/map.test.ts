/**
 * The Binance mappers whose failure mode is a wrong number rather than an error.
 *
 * Every case here is one that type-checks either way and that a reviewer reading the
 * mapper would have to know Binance's payloads to catch: a sign applied twice, an
 * identity that collides, a fabricated leverage, a timestamp read as local time.
 * The payload fragments are the shapes captured from the live API, trimmed to the
 * fields the assertion is about.
 */

import { describe, expect, test } from "bun:test";

import {
  hasExposure,
  incomeExternalId,
  isoFromBinanceTime,
  permissionWarnings,
  toCoinmPosition,
  toFuturesBalance,
  toIncomeTransaction,
  toKeyPermissions,
  toMarginMode,
  toSpotBalance,
  toUsdmPosition,
  toWithdrawalTransaction,
} from "../../../supabase/functions/integrations/providers/binance/map.ts";
import type {
  ApiRestrictions,
  CoinmPositionRisk,
  IncomeRecord,
  UsdmPositionRisk,
  WithdrawRecord,
} from "../../../supabase/functions/integrations/providers/binance/payloads.ts";
import type { SymbolParts } from "../../../supabase/functions/integrations/core/types.ts";

/** A resolver that records what it was asked, so segment mix-ups are visible. */
const resolver = (kind: SymbolParts["kind"] = "perp") => ({
  parse: (symbol: string): SymbolParts => ({
    base: "BTC",
    quote: "USDT",
    kind,
    normalised: `BTC/USDT:${symbol}`,
  }),
});

describe("timestamps", () => {
  test("a withdrawal's space-separated time is read as UTC, not local", () => {
    // V8 parses "2019-10-12 11:12:02" as local time. On a machine in UTC+2 that is
    // two hours earlier than Binance meant, and nothing about the result looks wrong.
    expect(isoFromBinanceTime("2019-10-12 11:12:02")).toBe("2019-10-12T11:12:02.000Z");
  });

  test("epoch milliseconds still work", () => {
    expect(isoFromBinanceTime(1_570_878_722_000)).toBe("2019-10-12T11:12:02.000Z");
  });

  test("an absent time is null rather than 1970", () => {
    expect(isoFromBinanceTime(undefined)).toBeNull();
    expect(isoFromBinanceTime("")).toBeNull();
  });
});

describe("the income ledger", () => {
  const funding: IncomeRecord = {
    symbol: "BTCUSDT",
    incomeType: "FUNDING_FEE",
    income: "-0.00842000",
    asset: "USDT",
    time: 1_570_608_000_000,
    tranId: "9689322392",
    tradeId: "",
  };

  test("a funding payment keeps Binance's own sign", () => {
    // The one payload in the provider that arrives already signed. Negating it here as
    // well — which is right for `commission` — flips every funding payment.
    const row = toIncomeTransaction(funding, "usdm", resolver());
    expect(row.kind).toBe("funding");
    expect(row.amount).toBe(-0.00842);
  });

  test("the external id is namespaced by income type", () => {
    // `tranId` is unique only within an income type, so the commission and the realised
    // P&L of one fill can share it. Keyed on `tranId` alone, one of the two is lost.
    const commission: IncomeRecord = { ...funding, incomeType: "COMMISSION", income: "-0.019" };
    expect(incomeExternalId(funding)).not.toBe(incomeExternalId(commission));
    expect(incomeExternalId(funding)).toBe("FUNDING_FEE-9689322392");
  });

  test("a missing tranId falls back to fields Binance sent, not to a counter", () => {
    const { tranId: _drop, ...rest } = funding;
    expect(incomeExternalId(rest as IncomeRecord)).toBe(
      "FUNDING_FEE-1570608000000-BTCUSDT-USDT--0.00842000",
    );
  });

  test("a symbol-less funding row degrades to adjustment instead of claiming a market", () => {
    // `funding` requires a symbol. An empty one would join against no instrument, so the
    // money stays in the ledger under a kind that does not promise one.
    const row = toIncomeTransaction({ ...funding, symbol: "" }, "usdm", resolver());
    expect(row.kind).toBe("adjustment");
    expect(row.amount).toBe(-0.00842);
  });

  test("Binance's own misspelling of the settlement type is matched, not corrected", () => {
    const row = toIncomeTransaction(
      { ...funding, incomeType: "DELIVERED_SETTELMENT" },
      "usdm",
      resolver(),
    );
    expect(row.kind).toBe("fee");
  });

  test("an income type nobody has seen becomes an adjustment rather than being dropped", () => {
    const row = toIncomeTransaction(
      { ...funding, incomeType: "SOMETHING_NEW" },
      "usdm",
      resolver(),
    );
    expect(row.kind).toBe("adjustment");
    expect(row.amount).toBe(-0.00842);
  });
});
