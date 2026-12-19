/**
 * The site's public origin, when the build was told it (VITE_SITE_URL), else "".
 *
 * Nothing in this app can know its own origin during SSR, so it is configuration, read
 * once here. An empty string keeps every URL root-relative — correct for the browser and
 * most crawlers — while a configured origin makes social-card URLs absolute, which the
 * major social networks require.
 */
const raw = (import.meta.env.VITE_SITE_URL ?? "").trim();

export const SITE_URL = /^https?:\/\/[^/\s]+$/.test(raw.replace(/\/+$/, ""))
  ? raw.replace(/\/+$/, "")
  : "";

/** A root-relative path, made absolute when the site origin is configured. */
export function siteUrl(path: string): string {
  return `${SITE_URL}${path.startsWith("/") ? path : `/${path}`}`;
}
