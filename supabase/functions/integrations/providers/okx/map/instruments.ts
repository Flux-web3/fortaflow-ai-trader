/**
 * `GET /api/v5/public/instruments` → `Instrument[]`.
 *
 * A thin file on purpose. The work of turning an OKX instrument row into an `Instrument` —
 * splitting `instId`, deciding the kind, counting the decimals in `tickSz` and `lotSz`,
 * resolving the base and quote for a derivative whose `baseCcy` is empty — already lives in
 * `../symbols.ts`, next to the `parseInstId` fallback it has to agree with. Duplicating any
 * of it here would create a second answer to "what market is this", and the two would
 * eventually disagree on a delisted contract.
 *
 * WHAT THIS FILE ADDS: THE FILTER.
 * Rows with no `instId` cannot be keyed, and OPTION rows cannot be represented —
 * `SymbolParts` has no field for a strike or a call/put leg, so an option would be stored
 * as a market whose identity is a guess. `SUPPORTED_INST_TYPES` is the list of what this
 * adapter reads and the descriptor declares no `options` capability to match. Dropping
 * them here rather than at the call site keeps the two facts in one place.
 */

import type { Instrument } from "../../../core/types.ts";
import type { OkxInstrumentRow, OkxInstType } from "../symbols.ts";
import { SUPPORTED_INST_TYPES, toInstrument } from "../symbols.ts";

const SUPPORTED: ReadonlySet<string> = new Set<string>(SUPPORTED_INST_TYPES);

/** True for the instrument types this adapter can represent without losing information. */
export const isSupportedInstType = (instType: string | undefined): boolean =>
  typeof instType === "string" && SUPPORTED.has(instType.toUpperCase());

/** The instrument types to ask OKX for, since `instType` is a required parameter. */
export const instTypesToFetch = (): readonly OkxInstType[] => SUPPORTED_INST_TYPES;

/**
 * Every representable row as an `Instrument`.
 *
 * Rows whose `instType` is absent are kept: `/public/instruments` is queried one
 * `instType` at a time, so the caller already knows which it asked for, and a row that
 * omitted the echo is still a real market. Only an explicitly unsupported type is dropped.
 */
export function toInstruments(rows: readonly OkxInstrumentRow[] | undefined): Instrument[] {
  const instruments: Instrument[] = [];
  for (const row of rows ?? []) {
    if (!row?.instId) continue;
    if (row.instType !== undefined && !isSupportedInstType(row.instType)) continue;
    instruments.push(toInstrument(row));
  }
  return instruments;
}
