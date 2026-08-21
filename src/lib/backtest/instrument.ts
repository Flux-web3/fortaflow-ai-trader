/**
 * What one pip is worth, and what a round turn costs.
 *
 * The engine needs both before it can place a single stop. "Stop 20 pips below
 * entry" is meaningless without knowing that a pip is 0.0001 on EUR/USD, 0.01 on
 * USD/JPY and 1.0 on the Nasdaq — and a backtest that assumes one of those for all
 * three is out by a factor of a hundred, which turns a losing strategy into a
 * winning one on paper.
 *
 * ON THE COST NUMBERS BELOW
 * They are typical retail values for a decent broker, not the trader's own. Nobody
 * has told this app what their spread is, so it estimates — and the estimate is
 * deliberately pessimistic, because a backtest that flatters the strategy is the
 * failure mode that costs traders money. Every result carries the figures it used
 * (see `describeCosts`) so the number is visible rather than buried.
 *
 * The better version of this reads the trader's actual fills from their connected
 * MetaTrader or cTrader history and calibrates per instrument. The data is already
 * being synced for the journal; nothing here has to change for that to slot in.
 */

/** Instrument classes, which is the granularity costs and pip sizes vary at. */
export type AssetClass = "forex" | "forex-jpy" | "metal" | "index" | "crypto" | "equity";

export interface InstrumentSpec {
  assetClass: AssetClass;
  /** Price increment one "pip" refers to for this instrument. */
  pipSize: number;
  /** Round-trip spread cost, in price units, paid on entry and again on exit. */
  spread: number;
  /** Adverse fill beyond the intended price, in price units, applied per side. */
  slippage: number;
  /**
   * Commission as a fraction of notional, per side.
   *
   * Zero for the spread-only instruments most retail CFD accounts use, non-zero for
   * crypto where the exchange charges a taker fee that dwarfs the spread.
   */
  commissionRate: number;
  /** Decimal places to quote at, so results read like a platform rather than a float dump. */
  precision: number;
}

const JPY_PAIR = /^[A-Z]{3}JPY$/;
const CRYPTO = /^(BTC|ETH|SOL|XRP|ADA|DOGE|AVAX|LINK|DOT|MATIC|LTC|BNB)/;
const INDEX = /^(US100|NAS100|NAS|US500|SPX500|US30|GER40|DE40|UK100|JP225|\^)/;
const METAL = /^XA[UG]/;

const normalise = (instrument: string) => instrument.toUpperCase().replace(/[^A-Z0-9^]/g, "");

/**
 * The spec for an instrument, inferred from its name.
 *
 * Inference rather than a lookup table because traders type whatever their broker
 * shows — "EURUSD", "EUR/USD", "EURUSD.pro", "GOLD". A table would miss the
 * variants; the patterns catch the class, and the class is what the numbers depend
 * on. An unrecognised name falls through to the forex defaults, which are the
 * tightest costs here — so the note in the header about being pessimistic does not
 * hold for an instrument we failed to classify, and `classified` says which case
 * this was.
 */
export function instrumentSpec(instrument: string): InstrumentSpec & { classified: boolean } {
  const key = normalise(instrument);

  if (METAL.test(key)) {
    // Gold quotes to two decimals and a 25-cent spread is a fair retail figure.
    return {
      assetClass: "metal",
      pipSize: 0.01,
      spread: 0.25,
      slippage: 0.05,
      commissionRate: 0,
      precision: 2,
      classified: true,
    };
  }

  if (INDEX.test(key)) {
    return {
      assetClass: "index",
      pipSize: 1,
      spread: 1,
      slippage: 0.3,
      commissionRate: 0,
      precision: 2,
      classified: true,
    };
  }

  if (CRYPTO.test(key)) {
    // Crypto costs scale with price, so the fixed fields are useless here and the
    // work is done by commissionRate. 0.075% per side is Binance's standard taker
    // fee; the spread and slippage are set from a mid-cap-liquidity assumption at a
    // notional BTC price and are the weakest numbers in this file.
    return {
      assetClass: "crypto",
      pipSize: 1,
      spread: 2,
      slippage: 1,
      commissionRate: 0.00075,
      precision: 2,
      classified: true,
    };
  }

  if (JPY_PAIR.test(key)) {
    return {
      assetClass: "forex-jpy",
      pipSize: 0.01,
      spread: 0.012,
      slippage: 0.003,
      commissionRate: 0,
      precision: 3,
      classified: true,
    };
  }

  if (/^[A-Z]{6}$/.test(key)) {
    return {
      assetClass: "forex",
      pipSize: 0.0001,
      spread: 0.00012,
      slippage: 0.00003,
      commissionRate: 0,
      precision: 5,
      classified: true,
    };
  }

  if (/^[A-Z]{1,5}$/.test(key)) {
    // Equities: a cent spread and a per-side commission expressed as a rate, which
    // is close enough to the flat-fee reality at typical retail position sizes.
    return {
      assetClass: "equity",
      pipSize: 0.01,
      spread: 0.02,
      slippage: 0.01,
      commissionRate: 0.0005,
      precision: 2,
      classified: true,
    };
  }

  return {
    assetClass: "forex",
    pipSize: 0.0001,
    spread: 0.00012,
    slippage: 0.00003,
    commissionRate: 0,
    precision: 5,
    classified: false,
  };
}

/** One sentence naming the costs a run used, for display alongside the result. */
export function describeCosts(instrument: string, spec: InstrumentSpec): string {
  const pips = (value: number) => (value / spec.pipSize).toFixed(1);
  const commission =
    spec.commissionRate > 0
      ? `, plus ${(spec.commissionRate * 100).toFixed(3)}% commission per side`
      : "";
  return (
    `Costs modelled on ${instrument}: ${pips(spec.spread)} pip spread and ` +
    `${pips(spec.slippage)} pip slippage per side${commission}. ` +
    `These are typical retail figures, not your broker's actual pricing.`
  );
}
