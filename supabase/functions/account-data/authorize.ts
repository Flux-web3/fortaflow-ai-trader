/**
 * Is this the person, here, now? Deleting an account cannot be undone, so a session is not
 * enough: it can be weeks old, on a shared computer, or stolen.
 *
 * The token must come from a sign-in a few minutes ago. `amr` holds when the person really
 * signed in; renewing a session keeps the old time, so a stolen session cannot make itself recent.
 *
 * Only for claims of a token the auth server has just accepted: nothing here checks a signature.
 */
export interface Limits {
  /** How old the sign-in may be, in seconds. */
  signIn: number;
  /** How long after a change of password, email or way to sign in, in hours. */
  hold: number;
}

/**
 * ACCOUNT_DELETION_SIGN_IN_SECONDS (proposed: 300) and ACCOUNT_DELETION_HOLD_HOURS (proposed: 24).
 * Neither has a default: the owner has approved neither number, so without them nothing is deleted.
 * The bounds stop a slip of the keyboard, such as minutes for seconds, from switching a check off.
 */
export function limitsFrom(get: (name: string) => string | undefined): Limits {
  const whole = (name: string, least: number, most: number) => {
    const text = get(name) ?? "";
    const value = /^[0-9]{1,6}$/.test(text) ? Number(text) : NaN;
    if (!(value >= least && value <= most)) {
      throw new Error(`${name} must be a whole number from ${least} to ${most}`);
    }
    return value;
  };
  return {
    signIn: whole("ACCOUNT_DELETION_SIGN_IN_SECONDS", 60, 900),
    hold: whole("ACCOUNT_DELETION_HOLD_HOURS", 1, 168),
  };
}

/**
 * A stolen session can set a new password and then sign in with it, which looks like the person.
 * `changedAt` is null when nothing changed since the account was made. Anything else that is not a
 * time counts as changed just now.
 */
export function changedRecently(changedAt: unknown, nowSeconds: number, hours: number): boolean {
  if (changedAt === null) return false;
  const at = typeof changedAt === "string" ? Date.parse(changedAt) / 1000 : NaN;
  return !(nowSeconds - at > hours * 3600);
}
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
  recentSeconds: number,
): boolean {
  if (claims["sub"] !== user.id || typeof claims["session_id"] !== "string") return false;
  if (claims["is_anonymous"] === true || !Array.isArray(claims["amr"])) return false;
  const proofs = claims["amr"] as unknown[];
  const recent = (methods: string[]) =>
    proofs.some((proof) => {
      const { method, timestamp } = (proof ?? {}) as { method?: unknown; timestamp?: unknown };
      if (typeof method !== "string" || typeof timestamp !== "number") return false;
      const age = nowSeconds - timestamp;
      return methods.includes(method) && age <= recentSeconds && age >= -SKEW_SECONDS;
    });
  if (!recent(FIRST)) return false;
  // Somebody who set up a second factor must have used it now too.
  const second = (user.factors ?? []).some((factor) => factor.status === "verified");
  return !second || (claims["aal"] === "aal2" && recent(SECOND));
}
