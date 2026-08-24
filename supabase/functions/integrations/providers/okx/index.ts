/**
 * The OKX V5 module, as the registry consumes it.
 *
 * One export, `okxModule`, pairing the descriptor with a synchronous factory. Everything else
 * here is re-exported for tests rather than for the registry — the registry needs the pair and
 * nothing more.
 */

import type { ProviderModule } from "../../core/adapter.ts";
import { OKX_DESCRIPTOR } from "./descriptor.ts";
import { okxModule } from "./adapter.ts";

export { okxModule };
export const descriptor: ProviderModule["descriptor"] = OKX_DESCRIPTOR;

export {
  API_KEY_CREDENTIAL,
  API_SECRET_CREDENTIAL,
  OKX_DESCRIPTOR,
  PASSPHRASE_CREDENTIAL,
  PROVIDER_ID,
} from "./descriptor.ts";
export { OkxAdapter, createOkxAdapter, permissionWarnings } from "./adapter.ts";
export { OkxClient, epochMs, pageLimit } from "./client.ts";
export { ENDPOINTS, HISTORY_HORIZON_DAYS, OKX_BASE_URL } from "./endpoints.ts";
export { mapOkxError, unwrap } from "./errors.ts";
export { canonicalQuery, okxTimestamp, signRequest } from "./sign.ts";
export { OkxSymbolTable, SUPPORTED_INST_TYPES, parseInstId, toInstrument } from "./symbols.ts";
export default okxModule;
