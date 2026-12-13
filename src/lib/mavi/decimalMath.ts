/**
 * Exact decimal operations MAVI needs beyond the VIE contract's `multiply`/`compare`:
 * subtraction, addition, division to an explicit scale (quote inversion, currency
 * conversion) and step arithmetic (tick and quantity step).
 *
 * Kept in MAVI rather than added to `vie/decimal.ts` so the crypto VIE contract module is
 * not touched (FFB-105 AC-13). Inputs and outputs are the same `Decimal` strings.
 */
import { decimal, type Decimal } from "../vie/decimal";

interface Scaled {
  units: bigint;
  scale: number;
}

function parse(d: Decimal): Scaled {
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

function align(a: Scaled, b: Scaled): [bigint, bigint, number] {
  const scale = Math.max(a.scale, b.scale);
  return [
    a.units * 10n ** BigInt(scale - a.scale),
    b.units * 10n ** BigInt(scale - b.scale),
    scale,
  ];
}

export function add(a: Decimal, b: Decimal): Decimal {
  const [x, y, scale] = align(parse(a), parse(b));
  return format({ units: x + y, scale });
}

export function subtract(a: Decimal, b: Decimal): Decimal {
  const [x, y, scale] = align(parse(a), parse(b));
  return format({ units: x - y, scale });
}

export class DivisionError extends Error {
  override name = "DivisionError";
}

/**
 * a / b rounded half-to-even at `scale` fractional digits. The scale is always explicit:
 * an inverted quote or a converted amount has no natural precision, so the caller states it.
 */
export function divideToScale(a: Decimal, b: Decimal, scale: number): Decimal {
  if (!Number.isInteger(scale) || scale < 0 || scale > 30) {
    throw new DivisionError(`scale must be an integer 0..30, got ${scale}`);
  }
  const x = parse(a);
  const y = parse(b);
  if (y.units === 0n) throw new DivisionError("division by zero");
  // a/b = (xu / 10^xs) / (yu / 10^ys) = xu * 10^ys / (yu * 10^xs); scale to 10^scale.
  let num = x.units * 10n ** BigInt(y.scale + scale);
  let den = y.units * 10n ** BigInt(x.scale);
  if (den < 0n) {
    num = -num;
    den = -den;
  }
  const negative = num < 0n;
  const absNum = negative ? -num : num;
  let q = absNum / den;
  const r = absNum % den;
  // Half-to-even.
  if (r * 2n > den || (r * 2n === den && q % 2n === 1n)) q += 1n;
  return format({ units: negative ? -q : q, scale });
}

/** True when `value` is an exact multiple of `step` (step > 0). */
export function isMultipleOf(value: Decimal, step: Decimal): boolean {
  const [v, s] = align(parse(value), parse(step));
  if (s <= 0n) throw new DivisionError("step must be positive");
  return v % s === 0n;
}

/** Largest multiple of `step` that is ≤ value (toward −∞). */
export function floorToStep(value: Decimal, step: Decimal): Decimal {
  const [v, s, scale] = align(parse(value), parse(step));
  if (s <= 0n) throw new DivisionError("step must be positive");
  let q = v / s;
  if (v % s !== 0n && v < 0n) q -= 1n;
  return format({ units: q * s, scale });
}

/** Number of fractional digits needed to express `d` exactly (after normalisation). */
export function fractionDigits(d: Decimal): number {
  return format(parse(d)).split(".")[1]?.length ?? 0;
}
