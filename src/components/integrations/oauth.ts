/**
 * The one OAuth redirect URI, built in one place.
 *
 * OAuth requires the `redirect_uri` sent when authorisation starts and the one sent
 * when the code is redeemed to be identical, byte for byte. Two call sites building
 * that string independently is a bug that only shows up against a real provider, as a
 * `redirect_uri_mismatch` nobody can reproduce locally.
 *
 * The provider id rides in the query on purpose. A provider redirects back with only
 * `code` and `state`, but the wire contract's `oauth-callback` needs `providerId` to
 * know which adapter should redeem the code — so the id has to survive the round trip
 * somewhere. It is not a secret and it is not trusted: a tampered value simply fails
 * redemption server-side, where the state check and the user's JWT are the things that
 * actually guard the exchange.
 */
export function oauthRedirectUri(providerId: string): string {
  return `${window.location.origin}/accounts/oauth?provider=${encodeURIComponent(providerId)}`;
}
