/**
 * SPR-08 (FFB-015): CSV import identity, mirrored from migration 0027.
 *
 * The DATABASE computes the identity that is stored (import_journal_batch recomputes it
 * from the raw cells; a client-sent fingerprint is never accepted). This copy exists so the
 * import screen can show identity before the server preview, and so both implementations
 * are tested against the same vectors (tests/journalAttribution/fingerprint.test.ts and
 * tests/sql/journal_attribution.sql E0).
 *
 *   row hash     SHA-256 hex of  <cell count> U+001F <cell 1> U+001E ... <cell n>
 *                each cell trimmed of leading/trailing space, tab, CR, LF
 *   source key   'ticket|' + account + '|' + ticket      when a ticket cell is present
 *                'row|'    + account + '|' + row hash      otherwise
 *                (account and ticket: spaces trimmed, lower-cased)
 *   occurrence   rank of the row among rows with the SAME key in the file, by line
 *   fingerprint  SHA-256 hex of 'jfp1|' + key + '|' + occurrence [+ '|override|' + batch id]
 *
 * WHAT THIS CAN AND CANNOT DISTINGUISH (docs/journal/attribution.md §CSV identity):
 *   - same file again, renamed copy, reordered rows, an overlapping export with the same
 *     columns: same keys and occurrences, so the same fingerprints -> not re-imported;
 *   - two genuinely identical trades in one file: occurrences 1 and 2 -> both imported;
 *   - WITHOUT a ticket, a re-export whose columns or formatting changed produces new row
 *     hashes: identity cannot link it to the earlier import. The server then falls back to
 *     an explicit trader decision (exact value match, or a new row inside a period an
 *     earlier batch already covered). It never deduplicates on values by itself.
 *
 * No "@/" imports: type-checked and unit-tested directly.
 */

export const FINGERPRINT_VERSION = "jfp1";

const UNIT_SEPARATOR = "\u001f";
const RECORD_SEPARATOR = "\u001e";
const EDGE_WHITESPACE = /^[ \t\r\n]+|[ \t\r\n]+$/g;
const EDGE_SPACES = /^ +| +$/g;

const encoder = new TextEncoder();

function hex(buffer: ArrayBuffer): string {
  return Array.from(new Uint8Array(buffer), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export async function sha256Hex(input: string | Uint8Array): Promise<string> {
  const bytes = typeof input === "string" ? encoder.encode(input) : input;
  // A copy into a fresh ArrayBuffer: subtle.digest refuses views over shared buffers.
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return hex(await crypto.subtle.digest("SHA-256", copy.buffer));
}

/** The exact text that is hashed for one row. */
export function canonicalRow(cells: readonly string[]): string {
  return (
    String(cells.length) +
    UNIT_SEPARATOR +
    cells.map((cell) => cell.replace(EDGE_WHITESPACE, "")).join(RECORD_SEPARATOR)
  );
}

/** True when a cell would make the canonical form ambiguous; the server refuses such rows. */
export function hasSeparatorControl(cells: readonly string[]): boolean {
  return cells.some((cell) => cell.includes(UNIT_SEPARATOR) || cell.includes(RECORD_SEPARATOR));
}

export function rowSourceHash(cells: readonly string[]): Promise<string> {
  return sha256Hex(canonicalRow(cells));
}

/** Account labels and tickets as the server normalises them (btrim of spaces, lower()). */
export function normaliseIdentityText(text: string): string {
  return text.replace(EDGE_SPACES, "").toLowerCase();
}

export function sourceKey(accountLabel: string, ticket: string | null, rowHash: string): string {
  const account = normaliseIdentityText(accountLabel);
  const normalisedTicket = ticket === null ? "" : normaliseIdentityText(ticket);
  return normalisedTicket !== ""
    ? `ticket|${account}|${normalisedTicket}`
    : `row|${account}|${rowHash}`;
}

export function importFingerprint(
  key: string,
  occurrence: number,
  override?: string | null,
): Promise<string> {
  return sha256Hex(
    `${FINGERPRINT_VERSION}|${key}|${occurrence}${override ? `|override|${override}` : ""}`,
  );
}

/**
 * Occurrence of each row among rows with the same key, counted in line order. Rows that
 * share a key are identical, so the multiset of (key, occurrence) does not depend on the
 * order of the file.
 */
export function assignOccurrences(
  rows: ReadonlyArray<{ rowNumber: number; key: string }>,
): Map<number, number> {
  const seen = new Map<string, number>();
  const result = new Map<number, number>();
  for (const row of [...rows].sort((a, b) => a.rowNumber - b.rowNumber)) {
    const k = (seen.get(row.key) ?? 0) + 1;
    seen.set(row.key, k);
    result.set(row.rowNumber, k);
  }
  return result;
}

/** SHA-256 of the uploaded bytes: the FILE's identity, independent of its name. */
export function fileSha256(bytes: Uint8Array): Promise<string> {
  return sha256Hex(bytes);
}
