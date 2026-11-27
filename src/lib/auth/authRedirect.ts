/**
 * Where the sign-in / sign-up screen sends a signed-in visitor — at most once, and only
 * while the router is still on that screen.
 *
 * Why this is a function with a guard and not a bare effect: Supabase delivers the same
 * sign-in twice. The submit handler gets the session from signInWithPassword and
 * navigates; then the SIGNED_IN listener resolves the profile asynchronously and sets a
 * NEW user object. An effect keyed on `user` re-ran on that late update and replaced the
 * location with /dashboard again — while the next route was still loading (the old screen
 * stays mounted until then) or after the visitor had already clicked elsewhere. The late
 * navigation pulled people back to the dashboard and aborted their in-flight navigation
 * (Firefox: NS_BINDING_ABORTED; WebKit: "interrupted by another navigation to /dashboard"),
 * which is what the Firefox CI smoke on PR #30 kept hitting.
 */
export const AUTH_SCREEN_PATHS: ReadonlySet<string> = new Set(["/login", "/signup"]);

export function authScreenRedirect(input: {
  /** The router's current (pending) location, not the last resolved one. */
  pathname: string;
  isLoading: boolean;
  user: { onboarded: boolean } | null;
  /** True once this screen has already sent the visitor on. */
  alreadyRedirected: boolean;
}): "/dashboard" | "/onboarding" | null {
  const { pathname, isLoading, user, alreadyRedirected } = input;
  if (isLoading || !user || alreadyRedirected) return null;
  // The router has already left the auth screen (the visitor navigated, or the screen is
  // only still mounted because the next route is loading): never redirect from here.
  if (!AUTH_SCREEN_PATHS.has(pathname)) return null;
  return user.onboarded ? "/dashboard" : "/onboarding";
}

/**
 * A navigator that leaves the auth screen at most once, whichever path gets there first.
 *
 * Two paths race after a sign-in: the effect that reacts to the SIGNED_IN listener (which
 * can deliver the user BEFORE signInWithPassword resolves) and the submit handler itself.
 * Each used to navigate, so the screen sent the visitor to /dashboard twice; the second
 * navigation could interrupt a navigation the visitor (or a test) had already started —
 * WebKit CI on PR #31: "interrupted by another navigation to /dashboard".
 */
export function leaveOnce<T extends string>(
  navigate: (to: T, replace: boolean) => void,
): { leave: (to: T, replace?: boolean) => boolean; readonly left: boolean } {
  let left = false;
  return {
    leave(to: T, replace = false) {
      if (left) return false;
      left = true;
      navigate(to, replace);
      return true;
    },
    get left() {
      return left;
    },
  };
}
