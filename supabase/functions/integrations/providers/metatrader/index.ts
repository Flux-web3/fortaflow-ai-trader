/**
 * The MetaTrader provider's public surface.
 *
 * Deliberately narrow. `providers/index.ts` needs `mt5Module`; the sync engine needs nothing
 * at all, because everything it uses reaches it through `ProviderAdapter`. The mapping
 * functions and payload guards are exported because the tests exercise them directly — they
 * are pure functions over a payload, and testing them through a fake transport would test
 * the transport — and because `docs/integrations/metatrader.md` refers to them by name.
 *
 * WHAT USED TO BE HERE
 * This file re-exported `MetaApiClient` and eight `MetaApi*` payload interfaces. All of them
 * are gone: the client because there is no vendor to call, and the payload types because the
 * wire format is now the connector's, keyed to MetaQuotes' own field names rather than
 * MetaApi's rewriting of them. `matchesConnection` is gone too, and its absence is the one
 * worth knowing — it filtered a vendor account list that contained every FortaFlow trader's
 * accounts, and there is no such list any more.
 *
 * Not exported: the scalar coercion helpers in `scalars.ts` and the symbol heuristics in
 * `symbols.ts`. They are implementation details of this directory, and a caller reaching for
 * them is a caller who should be asking the adapter instead. `trades.ts` is likewise absent
 * — it is round-turn pairing logic salvaged from the layer being deleted, and nothing calls
 * it yet, so exporting it would advertise a capability that has no caller.
 */

export { MetaTraderAdapter, mt4Module, mt5Module } from "./adapter.ts";
export type { MetaTraderPlatform } from "./adapter.ts";
export { MT4_DESCRIPTOR, MT5_DESCRIPTOR, METATRADER_DESCRIPTORS } from "./descriptor.ts";

export {
  asConnectorAccount,
  asConnectorBatch,
  asConnectorDeal,
  asConnectorDeals,
  asConnectorOrder,
  asConnectorOrders,
  asConnectorPosition,
  asConnectorPositions,
} from "./payloads.ts";

export type {
  ConnectorAccount,
  ConnectorBatch,
  ConnectorDeal,
  ConnectorOrder,
  ConnectorPosition,
  Mt5DealEntry,
  Mt5DealType,
  Mt5OrderState,
  Mt5OrderType,
  Mt5PositionType,
} from "./payloads.ts";
