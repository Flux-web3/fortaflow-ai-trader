/**
 * Who is calling a function that costs money on every request: a signed-in person, or nobody.
 *
 * `verify_jwt` at the gateway is not that check. It proves who signed the token, and the app's public key is such a
 * token too. So the token goes to Supabase Auth, which checks its signature and expiry and that the person still
 * exists, and answers with their id. Nothing in the request can name somebody else.
 */
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

export type Caller =
  | { userId: string }
  | {
      userId: null;
      reason: "unauthenticated" | "auth_unavailable";
      status: 401 | 202;
      body: Refusal;
    };
interface Refusal {
  error: string;
  retryable: boolean;
}

const nobody: Caller = {
  userId: null,
  reason: "unauthenticated",
  status: 401,
  body: { error: "Sign in again to use this.", retryable: false },
};
/** 202 with `retryable`: the contract these functions already have with the app for "try again shortly". */
const unknown: Caller = {
  userId: null,
  reason: "auth_unavailable",
  status: 202,
  body: { error: "Your sign-in could not be checked. Try again shortly.", retryable: true },
};

export async function callerOf(request: Request): Promise<Caller> {
  const token = /^Bearer\s+(\S+)$/i.exec(request.headers.get("Authorization") ?? "")?.[1];
  if (!token) return nobody;
  const url = Deno.env.get("SUPABASE_URL");
  const apikey = Deno.env.get("SUPABASE_ANON_KEY");
  if (!url || !apikey) return unknown;
  try {
    const response = await fetch(`${url}/auth/v1/user`, {
      headers: { apikey, Authorization: `Bearer ${token}` },
      redirect: "error",
      signal: AbortSignal.timeout(5_000),
    });
    if (response.status === 429 || response.status >= 500) return unknown;
    if (!response.ok) return nobody;
    const { id } = (await response.json()) as { id?: unknown };
    return typeof id === "string" && UUID.test(id) ? { userId: id } : nobody;
  } catch {
    return unknown;
  }
}
