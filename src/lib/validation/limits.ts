/**
 * Size policy for Zod collection schemas (GHSA-mrhx-c7xc-m3w5).
 *
 * STATUS: PROPOSAL, pending owner sign-off. The numbers below are derived from caps this
 * codebase already enforces, not from any new product decision. Changing one is a
 * policy change: `tests/architecture/zod-bounds.test.ts` pins them, so the edit shows up
 * in review as a test change and not only as a constant.
 *
 * WHY A COLLECTION NEEDS A BOUND AT ALL
 * Zod reports one issue per failing element. Measured on zod 4.6.7 with 1,000,000
 * failing elements, each retained issue costs 184 bytes (array, set, map, rest tuple)
 * to 203 bytes (record, object catchall) after garbage collection, and about 460 bytes
 * while the parse is still running. An unbounded `z.array(z.string())` therefore turns a
 * 1,000,000-element input into ~460 MB of issues. With a leading `.max(n)` Zod rejects the
 * oversized input with a single `too_big` issue before any element is parsed, so the
 * worst case falls to n issues.
 *
 * THE RULE THE GUARD ENFORCES
 * Every array, set and map schema carries a size bound in the same expression chain
 * that creates it, before any other check. The bound is either a non-negative integer
 * literal no larger than {@link ZOD_COLLECTION_CEILING}, or one of the constants
 * exported from this file. Nested collections multiply: the product of the bounds along
 * a nesting path (summed across sibling collections) must also stay within the ceiling.
 * Local constants are refused on purpose — a bound that lives next to the schema can be
 * raised without anyone reviewing the memory it buys.
 *
 * Only plain numeric literals belong in this file: the guard reads it as source text and
 * refuses anything it would have to evaluate.
 */

/**
 * The most element slots one schema may accept, across every level of nesting.
 *
 * WHY 10,000 (proposal)
 * At ~460 bytes per issue the worst case is 10,000 x 460 B ≈ 4.6 MB for one parse
 * (≈ 2 MB retained). That is under a third of the 16 MiB the connector ingest endpoint
 * already agrees to buffer for a single request (`MAX_BODY_BYTES` in
 * supabase/functions/connector/index.ts), the largest per-request memory commitment this
 * codebase makes today. It is also ten times {@link MAX_BATCH_ROWS}, which leaves room for
 * one level of nesting under a full batch (1,000 rows x 10 entries) without a review.
 *
 * For scale, the bounds the guard rejects: `.max(1e9)` is ~460 GB of issues in the worst
 * case, and `Number.MAX_SAFE_INTEGER` is no bound at all.
 */
export const ZOD_COLLECTION_CEILING = 10_000;

/**
 * The largest batch of rows any single read or import handles.
 *
 * Mirrors the caps already in force — `MAX_ROWS` in src/lib/services/providerService.ts
 * (one read), `MAX_IMPORT` in src/lib/services/providerJournalService.ts (one journal
 * import) and Binance's 1,000-row page in
 * supabase/functions/integrations/providers/binance/adapter.ts. A schema that validates a
 * batch of those rows should use this rather than restate the number.
 */
export const MAX_BATCH_ROWS = 1000;
