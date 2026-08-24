/**
 * Coinbase Advanced Trade, as the registry and the connect form see it.
 *
 * WHICH COINBASE THIS IS
 * Advanced Trade on `api.coinbase.com/api/v3/brokerage`, authenticated with a CDP API
 * key. It is *not* Coinbase Exchange/Pro (`api.exchange.coinbase.com`, a different
 * product with HMAC `CB-ACCESS-*` headers and a passphrase), and it is not the Coinbase
 * App v2 API (`api.coinbase.com/v2`). All three are reachable with a Coinbase login and
 * only this one is what a retail trader means by "my Coinbase account".
 *
 * WHY THE CREDENTIAL FIELDS ARE A NAME AND A PEM AND NOT A KEY AND A SECRET
 * A CDP key is an asymmetric keypair. The trader downloads a JSON file containing a key
 * *id* and a *private key*, and the private key is either a base64 Ed25519 blob or an EC
 * PEM depending on which signature algorithm they chose. Nothing about that fits the
 * `apiKey`/`apiSecret` pair the other exchanges use, which is exactly why `authFields`
 * is per-provider data rather than a shared shape: the connect form renders these two
 * inputs, with this help text, without a single Coinbase conditional in the frontend.
 *
 * The algorithm is deliberately *not* a third field. It is inferable from the key
 * material — PEM armour means ES256, base64 means Ed25519 — and `jwt.ts` infers it. A
 * select box asking a trader to classify their own private key is a support ticket.
 */

import type { ProviderDescriptor } from "../../core/capabilities.ts";
import type { AuthField, AuthSpec, RateLimitProfile } from "../../core/capabilities.ts";

export const PROVIDER_ID = "coinbase";

/** The one host Advanced Trade lives on. No sandbox: see `limitations`. */
export const BASE_URL = "https://api.coinbase.com";

/** The credential field names, exported so `client.ts` and the form cannot drift apart. */
export const KEY_ID_CREDENTIAL = "keyId";
export const PRIVATE_KEY_CREDENTIAL = "privateKey";

const AUTH: AuthSpec = {
  // `ed25519` rather than a hypothetical `jwt`, because it names the algorithm Coinbase
  // recommends and issues by default. ES256 keys are accepted by the signer too; the
  // descriptor names the common case rather than enumerating both.
  kind: "ed25519",
  // Nothing server-held. Unlike MetaApi, every credential belongs to the trader.
  serverSecrets: [],
  createKeyUrl: "https://portal.cdp.coinbase.com/access/api",
  // View only. FortaFlow reads; it never trades and never transfers. Asking for more
  // would be asking a trader to carry a risk that buys them nothing.
  requiredScopes: ["view"],
};

const FIELDS: AuthField[] = [
  {
    name: KEY_ID_CREDENTIAL,
    label: "API key ID",
    type: "text",
    required: true,
    help:
      "From the key file Coinbase gave you — the shorter value, labelled id or name. " +
      "It may be a plain UUID or start with organizations/.",
    placeholder: "organizations/…/apiKeys/…",
  },
  {
    name: PRIVATE_KEY_CREDENTIAL,
    label: "Private key",
    type: "password",
    required: true,
    // Both formats named, because a trader looking at one of them needs to recognise
    // that this is the field it goes in. The BEGIN/END instruction is here because
    // pasting only the middle of a PEM is the single most common connect failure.
    help:
      "The private key from the same file. Either the long base64 value (Ed25519) or " +
      "the whole block beginning -----BEGIN EC PRIVATE KEY-----, including that line " +
      "and the END line. Give the key View permission only — FortaFlow never trades.",
    secret: true,
  },
];

/**
 * 10,000 requests per hour per API key, which is what Coinbase documents.
 *
 * Expressed as 166 per minute rather than 10,000 per hour, and the two are the same
 * sustained rate. The reason for the smaller window is the shape of the limiter: it is a
 * token bucket whose capacity is the window's allowance, so `10000/hour` would authorise
 * an opening burst of ten thousand requests and only then start pacing. A backfill would
 * take that burst, and the throttle that actually bites first is Coinbase's per-second
 * one, which this file cannot cite a documented figure for. A minute-wide bucket spends
 * the same budget over an hour while keeping the burst to something a per-second limiter
 * on their side will tolerate.
 *
 * No usage header: Coinbase publishes none, so the local count is all there is and
 * `penalise()` on a 429 is the only correction available.
 */
const RATE_LIMIT: RateLimitProfile = {
  style: "requests",
  limit: 166,
  windowMs: 60_000,
  usageHeader: null,
  notes:
    "Coinbase documents 10,000 requests per hour per API key. Encoded as 166 per minute " +
    "— the same sustained rate with a bounded burst, because Coinbase also applies an " +
    "undocumented per-second throttle that a 10,000-request burst would trip.",
};

/**
 * How far back a first sync reaches.
 *
 * Two years. Coinbase does not document a retention limit on `/orders/historical/fills`,
 * and the endpoint's window parameters accept any range, so this is a budget rather than
 * a boundary: it is how much history is worth spending a trader's first backfill on. The
 * cursor is durable, so a trader who needs more can be given more without a schema
 * change.
 */
const HORIZON_DAYS = 730;

export const COINBASE_DESCRIPTOR: ProviderDescriptor = {
  id: PROVIDER_ID,
  name: "Coinbase",
  kind: "exchange",
  capabilities: [
    "spot",
    "futures",
    "orders",
    "openOrders",
    "executions",
    "balances",
    "positions",
    "instruments",
    "historicalBackfill",
    "incrementalSync",
    "serverTime",
    "permissionIntrospection",
  ],
  auth: AUTH,
  authFields: FIELDS,
  rateLimit: RATE_LIMIT,
  pagination: "cursor",
  historyHorizonDays: HORIZON_DAYS,
  readOnly: true,
  limitations: [
    // Each of these is a thing a trader or a future maintainer would otherwise discover
    // as a missing number on a dashboard.
    "Transaction history — deposits, withdrawals and transfers — is not available from " +
      "the Advanced Trade API. Those records live in the separate Coinbase App v2 API, " +
      "so deposits and withdrawals are not synced and a balance will not always " +
      "reconcile against fills alone.",
    "A CDP API key is scoped to the portfolio it was created under, so a trader with " +
      "several portfolios may need one connection per portfolio. Portfolios the key can " +
      "see are each synced as their own account.",
    "There is no sandbox for Advanced Trade. A connection is always against live data, " +
      "which is safe here only because every call this adapter makes is a read.",
    "Coinbase is moving its international derivatives (INTX) product to a Deribit-powered " +
      "gateway during 2026 and has marked the existing INTX endpoints deprecated. " +
      "Perpetual positions are read from the portfolio breakdown rather than from those " +
      "endpoints, and futures coverage should be treated as best-effort.",
    "Funding payments on perpetuals are not exposed as a readable ledger, so funding " +
      "cost is absent from realised-PnL figures for perpetual positions.",
  ],
};
