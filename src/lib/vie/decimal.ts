/**
 * VIE v1 exact decimals (FFB-092 §2).
 *
 * Provider prices and quantities arrive as decimal strings ("0.01634790"). Parsing them to a
 * float at the boundary loses digits silently, so the contract keeps them as validated
 * strings. The two operations the contract itself needs, equality and the quote-turnover
 * product, are done exactly with BigInt. Everything statistical stays in the TypeScript
 * Quant Engine, which receives numbers only at the explicit engine bridge (`bridge.ts`).
 */

/** A canonical decimal string: optional "-", no leading zeros, optional fraction. */
export type Decimal = string & { readonly __decimal: unique symbol };

const DECIMAL = /^-?(0|[1-9]\d*)(\.\d+)?$/;
/** Guards BigInt work against absurd inputs (a 10 MB "number"). */
const MAX_DECIMAL_LENGTH = 64;

export class DecimalError extends Error {
  constructor(readonly input: unknown) {
    super(`Not a decimal string: ${JSON.stringify(input)?.slice(0, 80)}`);
    this.name = "DecimalError";
  }
}

export function isDecimal(value: unknown): value is Decimal {
  return typeof value === "string" && value.length <= MAX_DECIMAL_LENGTH && DECIMAL.test(value);
}

/** Validates without rewriting: the provider's own spelling (trailing zeros) is preserved. */
export function decimal(value: unknown): Decimal {
  if (!isDecimal(value)) throw new DecimalError(value);
  return value;
}

/** `decimal()` that answers null instead of throwing; null always means missing, never zero. */
export function decimalOrNull(value: unknown): Decimal | null {
  return isDecimal(value) ? value : null;
}

interface Scaled {
  units: bigint;
  scale: number;
}

function scaled(d: Decimal): Scaled {
  const negative = d.startsWith("-");
  const body = negative ? d.slice(1) : d;
  const [whole = "0", fraction = ""] = body.split(".");
  const units = BigInt(whole + fraction);
  return { units: negative ? -units : units, scale: fraction.length };
}

function format({ units, scale }: Scaled): Decimal {
  const negative = units < 0n;
  const digits = (negative ? -units : units).toString().padStart(scale + 1, "0");
  let out = scale === 0 ? digits : `${digits.slice(0, -scale)}.${digits.slice(-scale)}`;
  if (scale > 0) out = out.replace(/0+$/, "").replace(/\.$/, "");
  return decimal(negative && out !== "0" ? `-${out}` : out);
}

/** Canonical form for comparison: "1.500" and "1.5" normalise to the same value. */
export function normalise(d: Decimal): Decimal {
  return format(scaled(d));
}

export function decimalEquals(a: Decimal, b: Decimal): boolean {
  return normalise(a) === normalise(b);
}

/** -1, 0 or 1, exactly. */
export function compareDecimal(a: Decimal, b: Decimal): -1 | 0 | 1 {
  const x = scaled(a);
  const y = scaled(b);
  const scale = Math.max(x.scale, y.scale);
  const xu = x.units * 10n ** BigInt(scale - x.scale);
  const yu = y.units * 10n ** BigInt(scale - y.scale);
  return xu === yu ? 0 : xu < yu ? -1 : 1;
}

/** Exact product of any number of decimals. */
export function multiply(...factors: Decimal[]): Decimal {
  let acc: Scaled = { units: 1n, scale: 0 };
  for (const f of factors) {
    const s = scaled(f);
    acc = { units: acc.units * s.units, scale: acc.scale + s.scale };
  }
  return format(acc);
}

export const isZero = (d: Decimal): boolean => scaled(d).units === 0n;
export const isPositive = (d: Decimal): boolean => scaled(d).units > 0n;

/** The single, explicit place a contract decimal becomes a float (engine boundary only). */
export const toEngineNumber = (d: Decimal): number => {
  const value = Number(d);
  if (!Number.isFinite(value)) throw new DecimalError(d);
  return value;
};
