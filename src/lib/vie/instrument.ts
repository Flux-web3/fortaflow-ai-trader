/**
 * VIE v1 instrument identity (FFB-092 §2).
 *
 * Identity is venue-qualified and product-qualified. BTCUSDT on Binance spot, Binance
 * USDⓈ-M and Bybit linear are three instruments, because their prices, volumes and rights
 * differ. Nothing here guesses: a symbol absent from the catalogue is `UnknownSymbol`.
 */
import { decimal, type Decimal, isPositive, multiply } from "./decimal";

/** Crypto exchanges, plus "fx_otc": over-the-counter FX, which has no single exchange. */
export const VENUES = ["binance", "bybit", "okx", "fx_otc"] as const;
export type VenueId = (typeof VENUES)[number];
export const PRODUCT_TYPES = ["spot", "linear_perpetual", "inverse_perpetual", "fx_spot"] as const;
/** Venue/product pairs that are meaningful: FX spot only on fx_otc; crypto products never on it. */
export const isValidVenueProduct = (venue: string, productType: string): boolean =>
  venue === "fx_otc" ? productType === "fx_spot" : productType !== "fx_spot";
export type ProductType = (typeof PRODUCT_TYPES)[number];
export type QuantityUnit = "base" | "contracts";
export type NotionalRule = "price_x_quantity" | "price_x_quantity_x_multiplier" | "unsupported";

export interface CanonicalInstrument {
  /** `${venue}:${productType}:${venueInstrumentId}`; never a bare ticker. */
  id: string;
  venue: VenueId;
  productType: ProductType;
  /** Exactly as the venue publishes it. */
  venueInstrumentId: string;
  baseAsset: string;
  quoteAsset: string;
  settlementAsset: string;
  /** null for spot; required (>0) for perpetuals. */
  contractMultiplier: Decimal | null;
  quantityUnit: QuantityUnit;
  priceDecimals: number;
  quantityDecimals: number;
  tickSize: Decimal;
  minQuantity: Decimal;
  notional: NotionalRule;
  symbolMapVersion: string;
  metadataVersion: string;
  effectiveFrom: string;
  status: "supported" | "unsupported";
}

export class UnknownSymbol extends Error {
  constructor(
    readonly venue: string,
    readonly productType: string,
    readonly symbol: string,
  ) {
    super(`Unknown instrument ${venue}:${productType}:${symbol}; symbols are never guessed.`);
    this.name = "UnknownSymbol";
  }
}

export class UnsupportedContract extends Error {
  constructor(
    readonly instrumentId: string,
    reason: string,
  ) {
    super(`${instrumentId}: ${reason}`);
    this.name = "UnsupportedContract";
  }
}

export class InstrumentError extends Error {
  override name = "InstrumentError";
}

export const instrumentId = (venue: VenueId, productType: ProductType, symbol: string): string =>
  `${venue}:${productType}:${symbol}`;

const SYMBOL = /^[A-Z0-9][A-Z0-9_\-.]{0,39}$/;
const ASSET = /^[A-Z0-9]{1,20}$/;

export interface ParsedInstrumentId {
  venue: VenueId;
  productType: ProductType;
  venueInstrumentId: string;
}

/** Parse only the canonical venue:product:symbol identity; never infer a missing dimension. */
export function parseInstrumentId(id: string): ParsedInstrumentId | null {
  const parts = id.split(":");
  if (parts.length !== 3) return null;
  const [venue, productType, venueInstrumentId] = parts;
  if (!(VENUES as readonly string[]).includes(venue ?? "")) return null;
  if (!(PRODUCT_TYPES as readonly string[]).includes(productType ?? "")) return null;
  if (!venueInstrumentId || !SYMBOL.test(venueInstrumentId)) return null;
  return {
    venue: venue as VenueId,
    productType: productType as ProductType,
    venueInstrumentId,
  };
}

export type InstrumentInput = Omit<CanonicalInstrument, "id" | "notional" | "status">;

/** Builds and validates an instrument; every rule in FFB-092 §2 is checked here. */
export function defineInstrument(input: InstrumentInput): CanonicalInstrument {
  const { venue, productType, venueInstrumentId: sym } = input;
  if (!(VENUES as readonly string[]).includes(venue)) throw new InstrumentError(`venue ${venue}`);
  if (!(PRODUCT_TYPES as readonly string[]).includes(productType)) {
    throw new InstrumentError(`product type ${productType}`);
  }
  if (!SYMBOL.test(sym)) throw new InstrumentError(`venue symbol ${JSON.stringify(sym)}`);
  for (const asset of [input.baseAsset, input.quoteAsset, input.settlementAsset]) {
    if (!ASSET.test(asset)) throw new InstrumentError(`asset ${JSON.stringify(asset)}`);
  }
  decimal(input.tickSize);
  decimal(input.minQuantity);
  const id = instrumentId(venue, productType, sym);

  if (!isValidVenueProduct(venue, productType)) {
    throw new InstrumentError(
      `${id}: ${productType} is not offered on ${venue} (FX spot is fx_otc only; crypto products never are)`,
    );
  }

  if (productType === "fx_spot") {
    if (input.contractMultiplier !== null)
      throw new InstrumentError(`${id}: FX spot has no multiplier`);
    if (input.quantityUnit !== "base")
      throw new InstrumentError(`${id}: FX quantity is base currency`);
    if (input.settlementAsset !== input.quoteAsset) {
      throw new InstrumentError(`${id}: FX spot P&L settles in the quote currency`);
    }
    if (input.baseAsset === input.quoteAsset) throw new InstrumentError(`${id}: base equals quote`);
    return { ...input, id, notional: "price_x_quantity", status: "supported" };
  }

  if (productType === "spot") {
    if (input.contractMultiplier !== null)
      throw new InstrumentError(`${id}: spot has no multiplier`);
    if (input.quantityUnit !== "base") throw new InstrumentError(`${id}: spot quantity is base`);
    if (input.settlementAsset !== input.quoteAsset) {
      throw new InstrumentError(`${id}: spot settles in the quote asset`);
    }
    return { ...input, id, notional: "price_x_quantity", status: "supported" };
  }

  if (input.contractMultiplier === null || !isPositive(input.contractMultiplier)) {
    throw new InstrumentError(`${id}: a perpetual requires a positive contract multiplier`);
  }
  if (productType === "linear_perpetual") {
    if (input.settlementAsset === input.baseAsset) {
      throw new InstrumentError(`${id}: a linear perpetual does not settle in the base asset`);
    }
    return { ...input, id, notional: "price_x_quantity_x_multiplier", status: "supported" };
  }
  // Inverse: parses, so it can be recognised and refused, but no turnover semantics exist.
  if (input.settlementAsset !== input.baseAsset) {
    throw new InstrumentError(`${id}: an inverse perpetual settles in the base asset`);
  }
  return { ...input, id, notional: "unsupported", status: "unsupported" };
}

/**
 * Quote-currency turnover of one fill: the primary comparable measure (FFB-092 §4).
 * Exact. Throws for inverse and any instrument whose notional semantics are unknown.
 */
export function quoteNotional(
  inst: CanonicalInstrument,
  price: Decimal,
  quantity: Decimal,
): Decimal {
  switch (inst.notional) {
    case "price_x_quantity":
      return multiply(price, quantity);
    case "price_x_quantity_x_multiplier":
      if (inst.contractMultiplier === null) {
        throw new UnsupportedContract(inst.id, "multiplier missing");
      }
      return multiply(price, quantity, inst.contractMultiplier);
    case "unsupported":
      throw new UnsupportedContract(inst.id, "turnover is not defined for this contract type");
  }
}

/** A read-only catalogue: the only way a venue symbol becomes an instrument. */
export class InstrumentCatalog {
  private readonly byId = new Map<string, CanonicalInstrument>();

  constructor(instruments: readonly CanonicalInstrument[]) {
    for (const inst of instruments) {
      if (this.byId.has(inst.id)) throw new InstrumentError(`duplicate instrument ${inst.id}`);
      this.byId.set(inst.id, inst);
    }
  }

  resolve(venue: VenueId, productType: ProductType, symbol: string): CanonicalInstrument {
    const found = this.byId.get(instrumentId(venue, productType, symbol));
    if (!found) throw new UnknownSymbol(venue, productType, symbol);
    return found;
  }

  get(id: string): CanonicalInstrument | undefined {
    return this.byId.get(id);
  }

  get size(): number {
    return this.byId.size;
  }
}
