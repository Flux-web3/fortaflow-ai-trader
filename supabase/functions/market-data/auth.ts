export type AuthResolution =
  { kind: "authenticated"; userId: string } | { kind: "unauthenticated" } | { kind: "unavailable" };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function isUuid(value: unknown): value is string {
  return typeof value === "string" && UUID.test(value);
}

/**
 * Resolve the caller from Supabase Auth, never from request JSON.
 * The Edge gateway also verifies the JWT (verify_jwt=true); this second check
 * obtains the immutable user ID needed for the owner allowlist.
 */
export async function resolveSupabaseUserId(
  request: Request,
  config: { supabaseUrl: string | undefined; anonKey: string | undefined },
  fetcher: typeof fetch = fetch,
): Promise<AuthResolution> {
  const bearer = request.headers.get("Authorization") ?? "";
  const token = /^Bearer\s+(.+)$/i.exec(bearer)?.[1];
  if (!token) return { kind: "unauthenticated" };
  if (!config.supabaseUrl || !config.anonKey) return { kind: "unavailable" };

  try {
    const response = await fetcher(new URL("/auth/v1/user", config.supabaseUrl), {
      method: "GET",
      cache: "no-store",
      redirect: "error",
      signal: AbortSignal.timeout(5_000),
      headers: {
        apikey: config.anonKey,
        Authorization: `Bearer ${token}`,
      },
    });
    if (response.status === 401 || response.status === 403) {
      return { kind: "unauthenticated" };
    }
    if (!response.ok) return { kind: "unavailable" };
    const user = (await response.json()) as { id?: unknown };
    if (!isUuid(user.id)) return { kind: "unauthenticated" };
    return { kind: "authenticated", userId: user.id };
  } catch {
    return { kind: "unavailable" };
  }
}

export function isOwnerUser(userId: unknown, ownerUserId: unknown): boolean {
  return (
    isUuid(userId) && isUuid(ownerUserId) && userId.toLowerCase() === ownerUserId.toLowerCase()
  );
}
