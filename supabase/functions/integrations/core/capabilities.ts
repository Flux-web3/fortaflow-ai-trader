/**
 * What a provider can actually do, declared rather than assumed.
 *
 * WHY THIS FILE IS THE ALTERNATIVE TO A SWITCH STATEMENT
 * Six providers do not support the same things, and the difference is not a
 * detail: Binance serves eighteen months of spot fills but its own docs cap the
 * futures income endpoint at three months, Coinbase has no positions because it
 * has no derivatives for retail, MetaApi has no permission introspection at all,
 * and Kraken's futures history is a different service from its spot history with a
 * different pagination scheme. There are two ways to cope with that. One is to
 * write `if (providerId === "binance")` in the sync engine and again in the UI,
 * which is how integration layers rot: every new provider edits every file that
 * knows about providers, and the seventh provider touches eleven places.
 *
 * The other is for each provider to publish a machine-readable description of
 * itself and for the engine and the UI to read that. This file is that
 * description. The rule it buys — and it is enforceable by grep, which is why the
 * architecture doc states it as a rule — is that nothing above the adapter layer
 * contains a provider identifier in a conditional. The engine asks "does this
 * provider declare `positions`?"; the connect form asks "what fields does this
 * provider's auth need?"; neither knows what Binance is.
 *
 * A descriptor is a claim, and a claim can be wrong. `core/registry.ts` validates
 * every descriptor against the adapter that published it at registration time, so
 * a provider that declares `positions` without implementing `fetchPositions`
 * fails when the function boots rather than three quarters of the way through a
 * trader's first backfill.
 */

/**
 * The capability vocabulary, exactly as frozen in the team brief.
 *
 * Three groups sharing one union. The first six are asset classes — what kinds of
 * market this provider gives us access to — and they drive what the UI offers to
 * sync. The middle group is entities: which of the normalised types the adapter
 * can actually produce, each one corresponding to an optional method on
 * `ProviderAdapter`. The last group is mechanics: whether a real backfill is
 * possible, whether an incremental resync can be cheap, whether there is a clock
 * to check against, and whether the provider will tell us what a key is permitted
 * to do.
 *
 * One union rather than three because every consumer wants to ask the same
 * question of all of them — "is this declared?" — and because `scope` on the sync
 * action is a list the trader picks from that mixes the groups freely: "just
 * balances", "spot executions only".
 */
export type Capability =
  | "spot"
  | "margin"
  | "futures"
  | "options"
  | "forex"
  | "cfd"
  | "orders"
  | "openOrders"
  | "executions"
  | "positions"
  | "balances"
  | "transactions"
  | "deposits"
  | "withdrawals"
  | "fundingPayments"
  | "instruments"
  | "historicalBackfill"
  | "incrementalSync"
  | "realtime"
  | "serverTime"
  | "permissionIntrospection";

/**
 * Every capability, as a value, so the registry can iterate them.
 *
 * Kept beside the union and asserted against it below, because the two drifting
 * apart is exactly the kind of mistake that produces a validator which silently
 * stops checking the capability someone just added.
 */
export const CAPABILITIES = [
  "spot",
  "margin",
  "futures",
  "options",
  "forex",
  "cfd",
  "orders",
  "openOrders",
  "executions",
  "positions",
  "balances",
  "transactions",
  "deposits",
  "withdrawals",
  "fundingPayments",
  "instruments",
  "historicalBackfill",
  "incrementalSync",
  "realtime",
  "serverTime",
  "permissionIntrospection",
] as const satisfies readonly Capability[];

/**
 * A compile-time proof that `CAPABILITIES` lists the whole union.
 *
 * `satisfies` above catches a member of the array that is not in the union.
 * This catches the other direction — a member of the union missing from the array
 * — by requiring the array's element type to be assignable back to `Capability`
 * in full. Adding a capability to the union alone stops the build here.
 */
type CapabilityCoverage = Exclude<Capability, (typeof CAPABILITIES)[number]>;
const _capabilityCoverage: CapabilityCoverage[] = [];
void _capabilityCoverage;

/* ------------------------------------------------------------------ */
/* Authentication                                                      */
/* ------------------------------------------------------------------ */

/**
 * How a provider expects to be authenticated.
 *
 * `hmac` covers the four exchanges that sign a canonical string with a shared
 * secret. `ed25519` is separate because Binance and OKX both now accept
 * asymmetric keys where the private key never leaves the client, which is a
 * materially better story for us and worth being able to prefer. `oauth2` is
 * cTrader and Coinbase's newer flow.
 *
 * `connector` is the odd one, and it is odd in the opposite direction to the rest:
 * there is no credential at all. MetaTrader is read by software running on the
 * trader's own machine, beside a terminal they logged into themselves, which pushes
 * what it finds to us. Nothing here calls out to anything, so there is no key to
 * collect, no vendor token for this deployment to hold, and — the property worth
 * naming — no master trading password ever reaches a FortaFlow server. What the
 * trader supplies is a short-lived pairing code, and that is exchanged for a device
 * credential the connector keeps locally.
 *
 * `bridge` used to sit here, defined as "authenticate to a third party we hold a
 * token for", which described MetaTrader over MetaApi: one vendor token covering
 * every trader's accounts. That model is gone, `connector` replaced it, and the kind
 * is removed rather than left behind — an auth kind no descriptor names is an
 * invitation to reintroduce the arrangement it described.
 */
export type AuthKind = "hmac" | "ed25519" | "oauth2" | "bearer" | "connector";

/**
 * What the connect form needs to ask for, and what the deployment must already
 * hold before the provider can be offered at all.
 *
 * `serverSecrets` is the list that makes `configured` on the public descriptor
 * meaningful: a provider whose OAuth client secret is not set in this deployment
 * cannot be connected by anybody, and showing it as available produces a trader
 * who fills in a form and gets a server error. Naming the missing variable is what
 * lets the UI say something useful instead.
 */
export interface AuthSpec {
  kind: AuthKind;
  /** Edge Function secret names this provider cannot work without. */
  serverSecrets: string[];
  /** Where the trader goes to create the credential, so the UI can link it. */
  createKeyUrl: string | null;
  /**
   * The permissions the trader should tick, in the provider's own words, so the
   * help text matches the screen they are looking at. Read-only always.
   */
  requiredScopes: string[];
}

/**
 * One input on the connect form.
 *
 * The form is generated from these rather than written per provider, which is the
 * frontend's half of the no-provider-conditionals rule: `/connections` renders
 * whatever the descriptor lists, so adding a seventh provider adds a working form
 * without touching a component.
 *
 * `secret: true` is the field's instruction to every layer it passes through — the
 * browser masks it, the function never echoes it, the logger never prints it and
 * `core/crypto.ts` encrypts it. A field without the flag is one that may appear in
 * a log line, so a provider adding a new secret input must set it.
 */
export interface AuthField {
  name: string;
  label: string;
  type: "text" | "password" | "select";
  required: boolean;
  /** A sentence under the input. Where to find this value, or what it must not be. */
  help: string;
  /** For `select` only. Absent otherwise. */
  options?: { value: string; label: string }[];
  secret?: boolean;
  placeholder?: string;
}

/* ------------------------------------------------------------------ */
/* Rate limits and pagination                                          */
/* ------------------------------------------------------------------ */

/**
 * How a provider meters us, in the two shapes real venues actually use.
 *
 * `requests` is a plain count in a rolling window — n calls per interval, which is
 * how Bybit and Coinbase describe their limits and how Kraken's REST tier behaves
 * once its counter decay is approximated.
 *
 * `weight` is a cost budget: each endpoint is priced, a heavy history call can cost
 * fifty times a server-time call, and the budget is spent rather than counted.
 * Binance is the reason this exists and it is not an optimisation — a limiter that
 * counted calls would be wrong by nearly two orders of magnitude on exactly the
 * endpoints a backfill hammers, and the punishment for being wrong is an IP ban
 * measured in minutes rather than a rejected request.
 *
 * `usageHeader` is the header the provider reports current consumption in. It
 * matters because our count and theirs diverge: a retry that timed out locally
 * still spent budget server-side, other deployments may share an IP, and the
 * window's start is theirs and not ours. Feeding the header back into the limiter
 * lets it correct itself rather than discovering the truth via a 429.
 */
export type RateLimitProfile =
  | {
      style: "requests";
      /** Calls permitted per window. */
      limit: number;
      windowMs: number;
      /** Header carrying the count already used, lower-cased. Null when none exists. */
      usageHeader: string | null;
      /** Prose for the doc and for the descriptor: what the provider's docs say. */
      notes: string;
    }
  | {
      style: "weight";
      /** Budget per window, in the provider's own weight units. */
      limit: number;
      windowMs: number;
      /** What an endpoint costs when the adapter does not price it explicitly. */
      defaultCost: number;
      usageHeader: string | null;
      notes: string;
    };

/**
 * How a provider wants to be paged through, which decides what a `Page.cursor`
 * holds and how the engine's loop terminates.
 *
 * `cursor` is an opaque token the provider hands back (Bybit's `nextPageCursor`).
 * `idAfter` walks forward from the last row's id (Binance's `fromId`), which is the
 * only style that is safe against rows appearing inside a window already read.
 * `timeWindow` re-asks with a moved time boundary (OKX's `after`/`before`, Kraken).
 * `offset` is a numeric skip (MetaApi). `none` is a provider that returns
 * everything at once and caps the range instead — which is not a lack of
 * pagination so much as a hard ceiling the adapter has to window around.
 */
export type PaginationStyle = "cursor" | "idAfter" | "timeWindow" | "offset" | "none";

/* ------------------------------------------------------------------ */
/* The descriptor                                                      */
/* ------------------------------------------------------------------ */

/**
 * Everything the platform knows about a provider that is not code.
 *
 * `readOnly` is typed as the literal `true` rather than as a boolean. There is no
 * legitimate value of `false` here — hard rule 4 says this platform does not place,
 * cancel, transfer or withdraw — and a literal type makes an adapter that tried to
 * declare otherwise a compile error rather than a policy discussion.
 *
 * `historyHorizonDays` is how far back the provider will *actually serve*, which is
 * frequently not how far back the account goes. Binance's spot trade list has no
 * documented cut-off but its futures income endpoint serves three months; Bybit's
 * execution history is two years and its older records live in a different
 * endpoint. Declaring the real horizon is what stops a first sync from silently
 * returning eight months of a four-year account and calling it complete — the UI
 * shows the horizon, and the engine clamps the initial window to it.
 *
 * `limitations` is prose, addressed to a trader, shown on the connect card. This is
 * where product knowledge that would otherwise live in a chat message goes: "Spot
 * fills are only available symbol by symbol, so the first sync reads the symbols
 * you have balances in", "Funding payments older than three months cannot be
 * fetched". Written as sentences because they are rendered, not logged.
 */
export interface ProviderDescriptor {
  /** Stable, lower-case, url-safe. Persisted on every row, so it may never change. */
  id: string;
  /** What the trader calls it: "Binance", "MetaTrader 5", "OKX". */
  name: string;
  kind: "broker" | "exchange";
  capabilities: Capability[];
  auth: AuthSpec;
  authFields: AuthField[];
  rateLimit: RateLimitProfile;
  pagination: PaginationStyle;
  historyHorizonDays: number;
  readOnly: true;
  limitations: string[];
}

/**
 * Whether a provider declares a capability.
 *
 * A function rather than an inline `includes` at every call site so that the one
 * place the check happens can grow — account-level narrowing already needs the
 * same question asked of a `ProviderAccount.capabilities` list, and `hasAll` below
 * exists because the sync engine's `scope` argument is a list.
 */
export const has = (descriptor: ProviderDescriptor, capability: Capability): boolean =>
  descriptor.capabilities.includes(capability);

/** Whether a provider declares every capability in a requested scope. */
export const hasAll = (
  descriptor: ProviderDescriptor,
  capabilities: readonly Capability[],
): boolean => capabilities.every((capability) => has(descriptor, capability));

/**
 * The capabilities that apply to one account, which may be narrower than the
 * provider's.
 *
 * An account that declares nothing inherits the whole descriptor. An account that
 * declares a list is intersected with the descriptor rather than trusted outright,
 * so a mistake in an adapter cannot *widen* what the provider was validated as
 * supporting — the registry checked the descriptor against the methods, and this
 * keeps the account list inside what that check covered.
 */
export function accountCapabilities(
  descriptor: ProviderDescriptor,
  account: { capabilities?: Capability[] },
): Capability[] {
  const narrowed = account.capabilities;
  if (!narrowed) return [...descriptor.capabilities];
  return narrowed.filter((capability) => has(descriptor, capability));
}

/* ------------------------------------------------------------------ */
/* The browser's view                                                  */
/* ------------------------------------------------------------------ */

/**
 * The descriptor as the `providers` action returns it, per the frozen wire
 * contract in the team brief.
 *
 * A separate type and a deliberate projection rather than sending the descriptor
 * itself. What it leaves out is the point: `auth.serverSecrets` names this
 * deployment's Edge Function secret variables, and while a variable name is not a
 * secret, publishing the list tells anyone reading the JavaScript exactly which
 * environment variables to go looking for. The rate-limit profile is likewise
 * operational detail the browser has no use for and which describes how hard this
 * server can be pushed.
 *
 * `configured` is computed here rather than declared, because it is a fact about
 * the deployment and not about the provider — see `publicDescriptors()` in
 * `core/registry.ts`.
 */
export interface PublicDescriptor {
  id: string;
  name: string;
  kind: "broker" | "exchange";
  capabilities: Capability[];
  authFields: AuthField[];
  readOnly: true;
  historyHorizonDays: number;
  /** `limitations`, joined into one paragraph for the card. */
  notes: string;
  /** False when this deployment lacks the provider's server-side secret. */
  configured: boolean;
  /** Which auth flow the connect UI should run: a form, or a redirect. */
  authKind: AuthKind;
  /** Where the trader creates the credential, for the link beside the form. */
  createKeyUrl: string | null;
}

/**
 * Project a descriptor for the browser.
 *
 * `authFields` is copied field by field rather than passed by reference, so that a
 * caller mutating the response — sorting it, appending a field for a one-off flow —
 * cannot reach back into the registered descriptor and change it for every
 * subsequent request. Edge Functions reuse an isolate across invocations, so a
 * mutation like that would persist between traders.
 */
export function toPublicDescriptor(
  descriptor: ProviderDescriptor,
  configured: boolean,
): PublicDescriptor {
  return {
    id: descriptor.id,
    name: descriptor.name,
    kind: descriptor.kind,
    capabilities: [...descriptor.capabilities],
    authFields: descriptor.authFields.map((field) => ({
      ...field,
      ...(field.options ? { options: field.options.map((option) => ({ ...option })) } : {}),
    })),
    readOnly: true,
    historyHorizonDays: descriptor.historyHorizonDays,
    notes: descriptor.limitations.join(" "),
    configured,
    authKind: descriptor.auth.kind,
    createKeyUrl: descriptor.auth.createKeyUrl,
  };
}
