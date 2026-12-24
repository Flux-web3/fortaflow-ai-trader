/**
 * account-data - delete the caller's own account (FFB-048). Needs migrations 0029, 0031, 0032, 0033.
 *
 * PAUSED unless ACCOUNT_DELETION_ENABLED is exactly "true". The app's switch only hides the
 * button; this one refuses the request. It also needs DELETION_RECORD_STORES (records.ts), and the
 * two limits in authorize.ts, which have no default.
 *
 * WHO. Only the signed-in caller, taken from a token the auth server verifies. No user id is
 * accepted from the body. They must have signed in minutes ago (authorize.ts), not have changed how
 * they sign in lately, and repeat their own email address. The sign-in is used up by the request, whatever comes of
 * it: a request that somebody captured cannot be sent again.
 *
 * Export is not here: the browser reads the caller's rows and files under their own RLS.
 *
 * CORS: exact-origin allowlist from ALLOWED_ORIGINS, never "*".
 */
import { createClient } from "npm:@supabase/supabase-js@2.112.3";
import { requestLog } from "../_shared/log.ts";
import { corsFor } from "../strategy-interpret/shared.ts";
import { deletionPorts } from "./adapter.ts";
import { changedRecently, claimsOf, limitsFrom, signedInRecently } from "./authorize.ts";
import { deleteAccount } from "./core.ts";
import { storesFrom } from "./records.ts";

function json(body: unknown, headers: Record<string, string>, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...headers, "Content-Type": "application/json" },
  });
}

/** The function gives up long before the platform does, and an unfinished call is a failed one. */
const patient: typeof fetch = (input, init) => {
  const url = input instanceof Request ? input.url : String(input);
  const limit = AbortSignal.timeout(new URL(url).pathname === "/auth/v1/user" ? 10_000 : 60_000);
  return fetch(input, {
    ...init,
    signal: init?.signal ? AbortSignal.any([init.signal, limit]) : limit,
  });
};

const sameEmail = (a: unknown, b: string | undefined) =>
  typeof a === "string" && Boolean(b) && a.trim().toLowerCase() === b?.trim().toLowerCase();

Deno.serve(async (request) => {
  const { allowed, headers } = corsFor(
    request.headers.get("Origin"),
    Deno.env.get("ALLOWED_ORIGINS"),
  );
  if (!allowed) return json({ error: "This origin is not allowed." }, headers, 403);
  if (request.method === "OPTIONS") return new Response("ok", { headers });
  if (request.method !== "POST") return json({ error: "Use POST." }, headers, 405);

  const log = requestLog("account-data");
  if (Deno.env.get("ACCOUNT_DELETION_ENABLED") !== "true") {
    log.done("refused", { reason: "paused" });
    return json({ error: "Account deletion is paused. Nothing was deleted." }, headers, 503);
  }
  let begun = false;
  try {
    const limits = limitsFrom((name) => Deno.env.get(name));
    const url = Deno.env.get("SUPABASE_URL");
    const key = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
    if (!url || !key) throw new Error("the function is not configured");
    const stores = storesFrom(Deno.env.get("DELETION_RECORD_STORES"), url, key);
    const db = createClient(url, key, {
      auth: { persistSession: false, autoRefreshToken: false },
      global: { fetch: patient },
    });

    const jwt = (request.headers.get("Authorization") ?? "").replace(/^Bearer\s+/i, "");
    const { data: caller, error: unknown } = jwt
      ? await db.auth.getUser(jwt)
      : { data: { user: null }, error: null };
    // "Not you" is a 4xx. Anything else is the sign-in service failing to say.
    if (
      unknown &&
      unknown.name !== "AuthSessionMissingError" &&
      !(unknown.status && unknown.status < 500)
    ) {
      log.done("retryable", { reason: "auth_unavailable" });
      return json(
        { error: "We could not check who you are. Nothing was deleted. Try again later." },
        headers,
        503,
      );
    }
    if (!caller.user) {
      log.done("refused", { reason: "not_signed_in" });
      return json({ error: "Sign in again to delete your account." }, headers, 401);
    }

    const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
    if (body["action"] !== "delete" || !sameEmail(body["confirmEmail"], caller.user.email)) {
      log.done("refused", { reason: "not_confirmed" });
      return json({ error: "Type your account's email address to confirm." }, headers, 400);
    }

    const claims = claimsOf(jwt);
    if (!signedInRecently(claims, caller.user, Date.now() / 1000, limits.signIn)) {
      log.done("refused", { reason: "sign_in_too_old" });
      return json(
        {
          error: `Nothing was deleted. Sign in again, then delete your account within ${Math.floor(limits.signIn / 60)} minutes.`,
          code: "recent_sign_in_required",
        },
        headers,
        403,
      );
    }
    const changed = await db.rpc("account_credentials_changed_at", { p_user: caller.user.id });
    if (changed.error) throw new Error(`when the sign-in changed: ${changed.error.message}`);
    if (changedRecently(changed.data, Date.now() / 1000, limits.hold)) {
      log.done("refused", { reason: "credentials_changed" });
      return json(
        {
          error: `Nothing was deleted. Your password, email or way of signing in changed less than ${limits.hold} hours ago. To protect you from somebody else doing this, wait until then and try again.`,
          code: "credentials_changed_recently",
        },
        headers,
        403,
      );
    }
    // Of several requests with one sign-in, exactly one gets past this.
    const used = await db.rpc("account_use_session", {
      p_user: caller.user.id,
      p_session: claims["session_id"],
    });
    if (used.error) throw new Error(`use up the sign-in: ${used.error.message}`);
    if (used.data !== true) {
      log.done("refused", { reason: "sign_in_already_used" });
      return json({ error: "Sign in again to delete your account." }, headers, 401);
    }

    begun = true;
    const result = await deleteAccount(
      // The MetaTrader bridge was removed (F-3), so an old copy there can no longer be
      // deleted from here. Say so and let the person decide, rather than claim it is gone.
      deletionPorts(db, () => Promise.reject(new Error("no bridge client")), stores),
      caller.user.id,
      { proceedWithoutRemote: body["proceedWithoutRemote"] === true },
    );
    // A copy of the last number and code outside the database, as long as the platform keeps logs.
    const place = await db
      .from("account_deletion_receipts")
      .select("deletion_no, chain")
      .eq("id", result.receiptId)
      .single();
    log.done(result.status === "completed" ? "ok" : "refused", {
      action: "delete",
      ...(place.data?.chain
        ? { history: `${place.data.deletion_no}:${String(place.data.chain).slice(0, 32)}` }
        : {}),
      reason: result.reason ?? result.status,
    });
    return json(result, headers);
  } catch (error) {
    log.unexpected(error);
    return json(
      {
        error: begun
          ? "Something went wrong. Your account may not be fully deleted; try again."
          : "Something went wrong. Nothing was deleted. Try again later.",
      },
      headers,
      500,
    );
  }
});
