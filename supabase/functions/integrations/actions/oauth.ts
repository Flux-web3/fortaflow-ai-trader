/**
 * The two OAuth actions, and an honest account of why they refuse.
 *
 * WHAT THIS FILE IS
 * `integrationService.oauthUrl()` and `integrationService.oauthCallback()` exist in the
 * frontend and are reachable from the connect screen. Without handlers for them, calling
 * either gets the router's "that is not something this function does" — a 400 that reads
 * like a broken deployment and tells a trader nothing. These handlers give the real
 * answer instead: this build has no provider that authorises by redirect, and the one you
 * asked for signs its requests with a key you paste into a form.
 *
 * WHY THE REDIRECT IS NOT BUILT
 * Not one registered provider declares `kind: "oauth2"`. Binance, OKX and Kraken are
 * `hmac`, Coinbase is `ed25519`, MetaTrader is `bridge`. Building an authorize URL
 * anyway would mean choosing an endpoint, a client-id parameter name and a scope list
 * for a provider that does not exist here — inventing a provider API, which is the one
 * thing the brief rules out outright. So the flow is absent rather than guessed, and this
 * file records precisely what its absence consists of.
 *
 * WHAT ADDING IT ACTUALLY REQUIRES — four things, none of them in this file
 *   1. `core/adapter.ts`: two optional methods on `ProviderAdapter`, `authorizeUrl(...)`
 *      and `redeemCode(...)`. Optional so the five key-based providers are unaffected,
 *      and on the adapter rather than in the descriptor because the endpoint and the
 *      parameter names are provider knowledge — putting them in `AuthSpec` would move
 *      provider detail into `core/`, which is the coupling the registry exists to prevent.
 *   2. A migration: an OAuth grant is not a static secret. It expires, and refreshing it
 *      writes a new one, so `provider_credentials` needs the refresh token sealed
 *      alongside the access token and an expiry the sync engine can read *before* a call
 *      rather than discovering through a 401 mid-backfill.
 *   3. State signing, in this file. See `MINTING STATE` below.
 *   4. `providers/index.ts`: a check in `validateModule` that a descriptor claiming
 *      `oauth2` implements both methods — the same reasoning as the capability check it
 *      already performs. A descriptor may not claim a flow the adapter cannot run.
 *
 * MINTING STATE — why this is deliberately not written speculatively
 * The frontend passes `state` back untouched and says why: "It was minted server-side and
 * only the function holds what it should equal; a browser-side comparison against
 * something the browser itself stored proves nothing an attacker who can write that
 * storage could not also forge." That is correct, and it means the server half has to be
 * a MAC over a payload with an expiry, keyed by a secret held only here — not a random
 * value in a table, which costs a write and a read on a path that has neither.
 *
 * It is not written yet because writing it now means choosing a key, and the only
 * server-held secrets this deployment has are the service-role key and the credential
 * encryption key. Both would work and both are wrong: reusing a key across two
 * cryptographic purposes is how a weakness in one becomes a compromise of the other, and
 * the right answer is a variable of its own, introduced together with the provider that
 * needs it. A hundred lines of unexercised HMAC guarding a flow that cannot run is not
 * security; it is a claim of security, which is worse than the refusal below.
 */

import { IntegrationError } from "../core/errors.ts";
import { providers } from "../providers/index.ts";
import type { RuntimeContext } from "../runtime.ts";
import { requireString } from "./validate.ts";

/**
 * Why this provider cannot be connected by redirect, in a sentence the UI can act on.
 *
 * Three different situations, three different sentences, because the frontend does
 * different things with them. An unknown id is a stale connection from an older build. A
 * key-based provider means "show the form" — which the connect screen can do immediately,
 * since the descriptor it already fetched carries the fields. And a provider that really
 * does declare `oauth2` reaching here is our bug, not the trader's, so it says so.
 *
 * `notSupported` rather than `badRequest`: `index.ts` maps both to 400, but the kind
 * travels to the browser and "this provider does not do that" is a different thing for a
 * client to handle than "your request was malformed".
 */
function refuse(providerId: string): never {
  if (!providers.has(providerId)) {
    throw new IntegrationError(
      "notSupported",
      `FortaFlow does not support a provider called "${providerId}". If it was connected ` +
        `by an older version, that connection needs to be removed.`,
      { providerId, retryable: false },
    );
  }

  const descriptor = providers.descriptor(providerId);
  if (descriptor.auth.kind !== "oauth2") {
    throw new IntegrationError(
      "notSupported",
      `${descriptor.name} is not connected by signing in. It uses an API key you create ` +
        `in your ${descriptor.name} account and paste into FortaFlow, so there is no ` +
        `redirect step — fill in the connect form instead.`,
      { providerId, retryable: false },
    );
  }

  throw new IntegrationError(
    "notSupported",
    `${descriptor.name} needs to be connected by signing in, and this build of FortaFlow ` +
      `cannot complete that yet. Nothing is wrong with your account. Please let us know ` +
      `you hit this.`,
    { providerId, retryable: false },
  );
}

/**
 * Where to send the trader to authorise a provider.
 *
 * Validates its input before refusing, on purpose. A caller that forgot `redirectUri`
 * should be told that, not told the provider is unsupported — otherwise the day the first
 * OAuth provider lands, a caller with a genuine mistake gets a message that sends them
 * looking in the wrong place entirely.
 */
export function oauthUrlAction(
  ctx: RuntimeContext & { body: Record<string, unknown> },
): Promise<never> {
  const providerId = requireString(ctx.body, "providerId");
  requireString(ctx.body, "redirectUri");
  ctx.log.info("oauth authorize requested for a provider that does not use it", { providerId });
  return Promise.resolve(refuse(providerId));
}

/**
 * Redeem the code a provider sent back.
 *
 * Requires `state` even though nothing can currently check it, because the field is not
 * optional in the flow this handler is a placeholder for: a callback without state is a
 * CSRF-able callback, and a handler that accepted one now would make it easy for the
 * implementation to inherit that. Failing on the missing field keeps the requirement
 * visible at the boundary where it belongs.
 */
export function oauthCallbackAction(
  ctx: RuntimeContext & { body: Record<string, unknown> },
): Promise<never> {
  const providerId = requireString(ctx.body, "providerId");
  requireString(ctx.body, "code");
  requireString(ctx.body, "redirectUri");
  requireString(ctx.body, "state");
  // The code itself is never logged. It is single-use and short-lived, but it is a bearer
  // credential until it is redeemed or expires, and a log aggregator keeps it far longer.
  ctx.log.info("oauth callback for a provider that does not use it", { providerId });
  return Promise.resolve(refuse(providerId));
}
