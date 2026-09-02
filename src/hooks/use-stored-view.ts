import { useCallback, useEffect, useState } from "react";

/**
 * How a trader chose to lay a list out, remembered between visits.
 *
 * A cookie rather than localStorage, for the same reason `ThemeProvider` uses one:
 * this app server-renders, and a value only the browser can see is a value the first
 * render cannot agree with. A cookie is at least *available* to the server, which
 * leaves the door open to reading it in a route loader later without moving the
 * storage and invalidating everyone's saved preference.
 *
 * It deliberately does not go in the profile row. A layout preference is a property
 * of the screen someone is sitting at, not of their account — the same trader wants
 * dense rows on a laptop and cards on a tablet, and a database round trip would also
 * resolve long after the list has already painted.
 */

const ONE_YEAR_SECONDS = 60 * 60 * 24 * 365;

/**
 * Read one cookie without building a regular expression out of the name.
 *
 * `new RegExp(name + "=([^;]*)")` is the shorter version and is wrong the moment a
 * name contains a regex metacharacter; splitting on `;` cannot be tricked that way.
 * `indexOf` rather than `split("=")` because a cookie value may legitimately contain
 * `=` — base64 padding does — and only the first one separates the name from it.
 */
function readCookie(name: string): string | undefined {
  for (const part of document.cookie.split(";")) {
    const separator = part.indexOf("=");
    if (separator === -1) continue;
    if (part.slice(0, separator).trim() !== name) continue;
    return decodeURIComponent(part.slice(separator + 1));
  }
  return undefined;
}

/**
 * A remembered display choice, seeded from `fallback` and corrected on mount.
 *
 * `isValid` is a type guard supplied by the caller rather than a list of allowed
 * values, and that is not incidental. A list would have to be passed as an array on
 * every render, which either lands in the effect's dependencies and re-runs it
 * forever or has to be smuggled past them through a ref. A module-level guard is
 * stable by construction, and it is also what stops a hand-edited cookie from putting
 * an unknown string into state and then into a `className` lookup.
 *
 * The cookie is read in an effect rather than during render because touching
 * `document.cookie` while rendering produces different markup on the client than the
 * server sent, which is a hydration mismatch — the same reason `ThemeProvider` seeds
 * from an SSR default and corrects afterwards. Unlike the theme there is no `ready`
 * flag here and none is needed: the one frame before the cookie is read is a frame in
 * which the caller is still showing loading skeletons, so the fallback layout is
 * never seen holding real content.
 */
export function useStoredView<T extends string>(
  cookieName: string,
  fallback: T,
  isValid: (value: string) => value is T,
): { view: T; setView: (next: T) => void } {
  const [view, setViewState] = useState<T>(fallback);

  useEffect(() => {
    const stored = readCookie(cookieName);
    if (stored !== undefined && isValid(stored)) setViewState(stored);
  }, [cookieName, isValid]);

  const setView = useCallback(
    (next: T) => {
      setViewState(next);
      // SameSite=Lax rather than Strict: this is a display preference, so there is
      // nothing to protect against cross-site use, and Strict would drop it whenever
      // a trader arrives from an external link — which would make the setting look
      // unreliable for a security benefit it does not need.
      document.cookie = `${cookieName}=${encodeURIComponent(next)};path=/;max-age=${ONE_YEAR_SECONDS};SameSite=Lax`;
    },
    [cookieName],
  );

  return { view, setView };
}
