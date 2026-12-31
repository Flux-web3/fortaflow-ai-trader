/**
 * "I left for Google to delete my account": remembered in this tab for a few minutes, so that the
 * person comes back to the dialog they left. It deletes nothing and proves nothing: the dialog
 * still asks for the email address, and the server looks at the sign-in itself.
 */
const KEY = "fortaflow-return-to-deletion";
const LASTS_MS = 10 * 60_000;

export function rememberDeletion(userId: string, now = Date.now()): void {
  sessionStorage.setItem(KEY, JSON.stringify({ userId, at: now }));
}
export function forgetDeletion(): void {
  sessionStorage.removeItem(KEY);
}
/** "other" when somebody else came back: a different Google account was picked. */
export function deletionReturn(userId: string, now = Date.now()): "same" | "other" | null {
  try {
    const left = JSON.parse(sessionStorage.getItem(KEY) ?? "null") as {
      userId?: unknown;
      at?: unknown;
    } | null;
    if (typeof left?.userId !== "string" || typeof left.at !== "number") return null;
    if (now - left.at > LASTS_MS || left.at > now) return null;
    return left.userId === userId ? "same" : "other";
  } catch {
    return null;
  }
}
