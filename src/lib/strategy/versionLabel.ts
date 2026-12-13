/**
 * Strategy version labels: the one rule (FFB-006, migration 0023 G9).
 *
 * Canonical form is `MAJOR.MINOR`, each part `0` or 1–9 digits without a leading zero
 * ("1.0", "1.10", "12.3"). The single accepted legacy spelling is the same with one
 * leading lowercase "v" ("v1.0"): migration 0001's column defaults wrote it, and saved
 * version rows never carry it. Anything else ("vv1.0", "V1.0", "1.01", "1") is malformed:
 * it is never rewritten into something that looks valid.
 *
 * The database implements the identical rule in `public.strategy_version_label()`.
 * Labels are canonicalised once, where rows become domain objects (`supabase/rows.ts`),
 * so everything in the app compares and displays canonical labels; the UI adds the "v".
 */

const PART = "(?:0|[1-9][0-9]{0,8})";
const CANONICAL = new RegExp(`^${PART}\\.${PART}$`);
const LEGACY = new RegExp(`^v(${PART}\\.${PART})$`);

/** "1.0" for "1.0" or "v1.0"; null for anything malformed. */
export function canonicalVersion(label: string | null | undefined): string | null {
  if (typeof label !== "string") return null;
  if (CANONICAL.test(label)) return label;
  const legacy = LEGACY.exec(label);
  return legacy ? legacy[1]! : null;
}

/** Same version under the rule. Two malformed labels are never "the same version". */
export function sameVersion(a: string | null | undefined, b: string | null | undefined): boolean {
  const ca = canonicalVersion(a);
  return ca !== null && ca === canonicalVersion(b);
}

/** "v1.0" for display. A malformed label is shown as stored, never given a second "v". */
export function formatVersion(label: string | null | undefined): string {
  const canonical = canonicalVersion(label);
  return canonical ? `v${canonical}` : String(label ?? "");
}

/** Numeric order (1.9 < 1.10). Malformed labels sort after every well-formed one. */
export function compareVersions(a: string, b: string): number {
  const ca = canonicalVersion(a);
  const cb = canonicalVersion(b);
  if (!ca || !cb) return ca ? -1 : cb ? 1 : 0;
  const [amaj, amin] = ca.split(".").map(Number) as [number, number];
  const [bmaj, bmin] = cb.split(".").map(Number) as [number, number];
  return amaj - bmaj || amin - bmin;
}

export type CurrentVersion<T> =
  { ok: true; row: T } | { ok: false; reason: "malformed" | "missing" | "ambiguous" };

/**
 * The version row the strategy is currently at, found by label under the rule — never
 * by position in the history. A malformed label, no matching row, or two rows answering
 * to the same label is reported, not resolved by guessing.
 */
export function currentVersionRow<T extends { version: string }>(strategy: {
  version: string;
  versions: readonly T[];
}): CurrentVersion<T> {
  const label = canonicalVersion(strategy.version);
  if (!label) return { ok: false, reason: "malformed" };
  const rows = strategy.versions.filter((v) => canonicalVersion(v.version) === label);
  if (rows.length === 0) return { ok: false, reason: "missing" };
  if (rows.length > 1) return { ok: false, reason: "ambiguous" };
  return { ok: true, row: rows[0]! };
}
