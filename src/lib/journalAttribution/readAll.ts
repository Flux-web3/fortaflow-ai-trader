/**
 * Reads every row of a query, a page at a time.
 *
 * PostgREST caps each response (max_rows, 1000 here) and says nothing when it does, while
 * one import may add 5000 trades. A capped read would report attributed trades as "not
 * attributed" and undercount a version's trades. Pages are keyed by id and the read ends
 * only on an EMPTY page, so it is right whatever cap the server uses.
 */
export async function readAllRows<T extends { id: string }>(
  page: (afterId: string | null) => Promise<T[]>,
): Promise<T[]> {
  const out: T[] = [];
  let after: string | null = null;
  for (;;) {
    const rows = await page(after);
    if (rows.length === 0) return out;
    out.push(...rows);
    const last: string = rows[rows.length - 1]!.id;
    if (after !== null && last <= after) throw new Error("pages must be ordered by id");
    after = last;
  }
}
