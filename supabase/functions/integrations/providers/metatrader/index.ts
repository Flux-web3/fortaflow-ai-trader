/**
 * The MetaTrader provider's public surface.
 *
 * Deliberately narrow. `providers/index.ts` needs the two modules; the sync engine needs
 * nothing else at all, because everything it uses reaches it through `ProviderAdapter`.
 * The mapping functions are exported because the tests exercise them directly — they are
 * pure functions over a payload and testing them through a fake transport would test the
 * transport — and because `docs/integrations/metatrader.md` refers to them by name.
 *
 * Not exported: `MetaApiClient`'s internals, the scalar coercion helpers, and the symbol
 * heuristics. They are implementation details of this directory and a caller reaching for
 * them is a caller who should be asking the adapter instead.
 */

export { MetaTraderAdapter, matchesConnection, mt4Module, mt5Module } from "./adapter.ts";
export {
  CREDITS,
  DEFAULT_REGION,
  MetaApiClient,
  PAGE_LIMIT,
  PROVISIONING_HOST,
  REGION_CREDENTIAL,
  TOKEN_CREDENTIAL,
  clientHost,
  historyCredits,
} from "./client.ts";
export {
  MT4_DESCRIPTOR,
  MT5_DESCRIPTOR,
  METATRADER_DESCRIPTORS,
} from "./descriptor.ts";

export type {
  MetaApiAccountInformation,
  MetaApiDeal,
  MetaApiOrder,
  MetaApiPosition,
  MetaApiProvisionedAccount,
  MetaApiServerTime,
  MetaApiSymbolSpecification,
  MetaTraderPlatform,
} from "./payloads.ts";
