/**
 * account-data - delete the caller's own account (FFB-048). Needs migration 0029.
 *
 * WHO. Only the signed-in caller, taken from a token the auth server verifies. No user id is
 * accepted from the body. The caller must also repeat their own email address, so neither a
 * stray click nor a forged cross-site call can do it.
 *
 * Export is not here: the browser reads the caller's rows and files under their own RLS.
 *
 * CORS: exact-origin allowlist from ALLOWED_ORIGINS, never "*".
 */
import { createClient } from "npm:@supabase/supabase-js@2.112.3";
import { deleteAccount as deleteBridgeAccount } from "../broker/metaapi.ts";
import { requestLog } from "../_shared/log.ts";
import { corsFor } from "../strategy-interpret/shared.ts";
import { deletionPorts } from "./adapter.ts";
import { deleteAccount } from "./core.ts";

function json(body: unknown, headers: Record<string, string>, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...headers, "Content-Type": "application/json" },
  });
}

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
  try {
    const url = Deno.env.get("SUPABASE_URL");
    const key = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
    if (!url || !key) throw new Error("the function is not configured");
    const db = createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } });

    const jwt = (request.headers.get("Authorization") ?? "").replace(/^Bearer\s+/i, "");
    const { data: caller } = jwt ? await db.auth.getUser(jwt) : { data: { user: null } };
    if (!caller.user) {
      log.done("refused", { reason: "not_signed_in" });
      return json({ error: "Sign in again to delete your account." }, headers, 401);
    }

    const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
    if (body["action"] !== "delete" || !sameEmail(body["confirmEmail"], caller.user.email)) {
      log.done("refused", { reason: "not_confirmed" });
      return json({ error: "Type your account's email address to confirm." }, headers, 400);
    }

    const result = await deleteAccount(
      deletionPorts(db, async (externalId) => {
        const problem = await deleteBridgeAccount(externalId);
        if (problem) throw new Error("the bridge did not confirm");
      }),
      caller.user.id,
      { proceedWithoutRemote: body["proceedWithoutRemote"] === true },
    );
    log.done(result.status === "completed" ? "ok" : "refused", {
      action: "delete",
      reason: result.reason ?? result.status,
    });
    return json(result, headers);
  } catch (error) {
    log.unexpected(error);
    return json(
      { error: "Something went wrong. Your account may not be fully deleted; try again." },
      headers,
      500,
    );
  }
});
