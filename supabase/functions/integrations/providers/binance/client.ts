/**
 * The one place a Binance request is issued from: host selection, weight accounting,
 * signing and error translation.
 *
 * The adapter above it names endpoints and parameters; nothing above this file knows
 * that Binance signs a query string, that its three product lines live on three
 * hostnames, or that its rate limit is denominated in weight rather than in requests.
 *
 * THREE HOSTS, ONE KEY
 * `api.binance.com` serves spot and the wallet (`/api/v3`, `/sapi/v1`),
 * `fapi.binance.com` serves USD-M futures and `dapi.binance.com` serves COIN-M. They
 * are separate deployments with separate rate-limit budgets and, as `payloads.ts`
 * records, genuinely different response shapes for the same concepts. One API key
 * reads all three, so a Binance connection is one credential and three accounts.
 *
 * WHY THE WEIGHT IS PASSED AND THE HEADER IS READ
 * Binance's limit is 6000 weight per minute on spot and 2400 on USD-M — both read
 * from the live `rateLimits` array in `exchangeInfo` rather than from memory — and the
 * endpoints FortaFlow uses cost between 1 and 40 each. Counting requests instead of
 * weight would either crawl (if it assumed 40) or earn a 418 ban (if it assumed 1).
 * Every response also carries `x-mbx-used-weight-1m`, which is the exchange's own
 * running total; feeding it back to the limiter is what keeps a second concurrent job
 * on the same key from being invisible to us.
 */

import { badRequest, fromHttpStatus, IntegrationError, rateLimited } from "../../core/errors.ts";
import type { HttpRequest } from "../../core/adapter.ts";
import type { BinanceSegment } from "./symbols.ts";

/** Production hosts. */
export const BINANCE_HOSTS: Record<BinanceSegment, string> = {
  spot: "https://api.binance.com",
  usdm: "https://fapi.binance.com",
  coinm: "https://dapi.binance.com",
};

/**
 * Testnet hosts, all three verified to answer `/time` on 2026-08-22.
 *
 * Spot testnet is on an entirely different domain (`binance.vision`) while both
 * futures testnets share `testnet.binancefuture.com` and are told apart only by the
 * `/fapi` or `/dapi` prefix. Worth having because a trader connecting a testnet key
 * to check the integration should not have to be told it is unsupported — and because
 * `/sapi/v1` does not exist on testnet at all, which is why permission introspection
 * degrades rather than fails there.
 */
export const BINANCE_TESTNET_HOSTS: Record<BinanceSegment, string> = {
  spot: "https://testnet.binance.vision",
  usdm: "https://testnet.binancefuture.com",
  coinm: "https://testnet.binancefuture.com",
};

/** The provider id, in one place so the descriptor and the errors cannot disagree. */
export const BINANCE_ID = "binance";

/**
 * Binance error codes that mean something more specific than the HTTP status does.
 *
 * The status is often 400 for all of them, so the body is where the useful
 * distinction lives: `-2015` and `-1022` both arrive as HTTP 401 or 400 depending on
 * the surface, and the difference between "this key is not allowed to read futures"
 * and "our signature was wrong" is the difference between advice the trader can act
 * on and advice that wastes their time.
 */
export interface BinanceErrorBody {
  code?: number;
  msg?: string;
}

const isErrorBody = (body: unknown): body is BinanceErrorBody =>
  typeof body === "object" && body !== null && "code" in body;

/**
 * A Binance `{code, msg}` refusal → an `IntegrationError` with the right kind.
 *
 * Exported so it can be tested against the exact bodies the live API returns, which
 * were collected while probing endpoint existence: `-1102` for a missing signature,
 * `-2014` for a malformed key, `-1121` for an unknown symbol.
 */
export function toIntegrationError(
  status: number,
  body: unknown,
  retryAfterMs?: number,
): IntegrationError {
  const code = isErrorBody(body) ? body.code : undefined;
  const msg = isErrorBody(body) ? body.msg : undefined;
  const options = {
    providerId: BINANCE_ID,
    providerCode: code === undefined ? undefined : String(code),
  };

  switch (code) {
    case -1003:
      // "Too many requests; current limit is %s requests per minute." Binance does not
      // send Retry-After with this one, so the floor is the remainder of the minute.
      return rateLimited(retryAfterMs ?? 60_000, undefined, options);
    case -1021:
      // "Timestamp for this request was 1000ms ahead of the server's time." Retryable,
      // because `verify()` re-measures the offset and the next attempt then succeeds.
      return new IntegrationError(
        "network",
        "Our clock and Binance's disagree by more than the request window allowed. The next attempt re-measures the difference and should go through.",
        { ...options, retryable: true },
      );
    case -1022:
      // A wrong signature is our fault, not the trader's, and must not be reported as
      // a rejected credential: telling someone their key is invalid when our HMAC is
      // broken sends them to delete a perfectly good key.
      return badRequest("Binance rejected the request signature.", options);
    case -2008:
    case -2014:
      return new IntegrationError(
        "auth",
        "Binance does not recognise this API key. Check it was copied in full and has not been deleted at Binance.",
        options,
      );
    case -2015:
      // Deliberately three possibilities in one sentence, because Binance genuinely
      // does not say which: the same code covers a deleted key, an IP allow-list that
      // excludes us, and a key without the permission for this product line.
      return new IntegrationError(
        "permission",
        "Binance refused this read. That code covers three causes and it does not say which: the key may lack the permission for this product (Futures reads need Enable Futures), it may be restricted to IP addresses that do not include ours, or it may have been deleted.",
        options,
      );
    case -1099:
      return new IntegrationError(
        "permission",
        "Binance says this record is not visible to this key.",
        options,
      );
    default:
      break;
  }

  // The -11xx family is Binance telling us our own request was malformed. Their
  // wording ("Illegal characters found in parameter 'startTime'") is the most useful
  // thing available for a bug report, and `badRequest` redacts before it is shown.
  if (code !== undefined && code <= -1100 && code > -1200) {
    return badRequest(`Binance rejected the request: ${msg ?? `code ${code}`}`, options);
  }
  if (status === 403) {
    // Binance's own documentation: 403 is the web application firewall, not a
    // permission. Reading it as a permission problem would have the trader editing
    // key settings that were never the cause.
    return rateLimited(
      retryAfterMs ?? 60_000,
      "Binance's firewall rejected the request outright. This clears on its own; the sync will resume.",
      options,
    );
  }
  return fromHttpStatus(status, { ...options, retryAfterMs, providerMessage: msg, body });
}
