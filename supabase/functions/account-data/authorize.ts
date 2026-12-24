/**
 * Is this the person, here, now? Deleting an account cannot be undone, so a session is not
 * enough: it can be weeks old, on a shared computer, or stolen.
 *
 * The token must come from a sign-in in the last five minutes. `amr` holds when the person really
 * signed in; renewing a session keeps the old time, so a stolen session cannot make itself recent.
 *
 * Only for claims of a token the auth server has just accepted: nothing here checks a signature.
 */
export const RECENT_SECONDS = 5 * 60;
/** Clocks differ a little. A time further ahead than this is not believed. */
const SKEW_SECONDS = 30;
/** How the app signs people in. An emailed link or code proves access to a mailbox, not this. */
const FIRST = ["password", "oauth"];
const SECOND = ["totp", "phone", "webauthn"];

type Claims = Record<string, unknown>;

export function claimsOf(jwt: string): Claims {
  const part = (jwt.split(".")[1] ?? "").replace(/-/g, "+").replace(/_/g, "/");
  const bytes = Uint8Array.from(atob(part), (c) => c.charCodeAt(0));
  const claims: unknown = JSON.parse(new TextDecoder().decode(bytes));
  if (claims === null || typeof claims !== "object") throw new Error("the token has no claims");
  return claims as Claims;
}

export function signedInRecently(
  claims: Claims,
  user: { id: string; factors?: { status: string }[] },
  nowSeconds: number,
): boolean {
  if (claims["sub"] !== user.id || typeof claims["session_id"] !== "string") return false;
  if (claims["is_anonymous"] === true || !Array.isArray(claims["amr"])) return false;
  const proofs = claims["amr"] as unknown[];
  const recent = (methods: string[]) =>
    proofs.some((proof) => {
      const { method, timestamp } = (proof ?? {}) as { method?: unknown; timestamp?: unknown };
      if (typeof method !== "string" || typeof timestamp !== "number") return false;
      const age = nowSeconds - timestamp;
      return methods.includes(method) && age <= RECENT_SECONDS && age >= -SKEW_SECONDS;
    });
  if (!recent(FIRST)) return false;
  // Somebody who set up a second factor must have used it now too.
  const second = (user.factors ?? []).some((factor) => factor.status === "verified");
  return !second || (claims["aal"] === "aal2" && recent(SECOND));
}
