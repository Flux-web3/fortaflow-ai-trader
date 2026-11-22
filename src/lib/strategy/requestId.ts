/** Deterministic request ids for creates that must be idempotent across sessions (0023 G10). */

/**
 * A stable request id for one starter template in one account: a UUID-shaped SHA-256 of
 * (user, template position, template name), version nibble 8 (RFC 9562 custom). The
 * same account seeding the same template always sends the same id; 0023 replays it
 * only if the request is byte-for-byte the same, which a constant template is.
 */
export async function starterRequestId(
  userId: string,
  index: number,
  name: string,
): Promise<string> {
  const bytes = new Uint8Array(
    await crypto.subtle.digest(
      "SHA-256",
      new TextEncoder().encode(`fortaflow:starter:${userId}:${index}:${name}`),
    ),
  ).slice(0, 16);
  bytes[6] = (bytes[6]! & 0x0f) | 0x80;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
