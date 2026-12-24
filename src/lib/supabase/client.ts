import { createClient, type SupabaseClient } from "@supabase/supabase-js";

// The one place in the app that talks to Supabase directly.
//
// Everything else should call getSupabase() rather than createClient() again.
// Two clients in one browser tab means two auth listeners fighting over the same
// stored session, which surfaces as the user being randomly signed out.

const url = import.meta.env.VITE_SUPABASE_URL;
const publishableKey = import.meta.env.VITE_SUPABASE_ANON_KEY;

/**
 * Whether Supabase credentials are present.
 *
 * Checked by the few features that cannot degrade gracefully without a backend —
 * price history for a backtest arrives through an Edge Function, so there is nothing
 * to fall back to — so they can say what is missing instead of failing obscurely.
 */
export const isSupabaseConfigured = Boolean(url && publishableKey);

const configurationError = [
  "Supabase is not configured.",
  "",
  "Locally: check that .env exists at the project root and sets both",
  "VITE_SUPABASE_URL and VITE_SUPABASE_ANON_KEY, then restart the dev server",
  "(Vite only reads .env at startup).",
  "",
  "On Vercel: add both variables under Settings -> Environment Variables,",
  "then redeploy. Vercel does not apply new variables to existing deployments.",
].join("\n");

let client: SupabaseClient | null = null;

/**
 * Returns the shared Supabase client, creating it on first use.
 *
 * Created lazily rather than at import time on purpose. A module-level
 * createClient() call would throw while the module graph is still loading if the
 * keys were missing, taking down every route at once — including the ones that
 * do not need Supabase yet. This way only the code that actually reaches for
 * Supabase fails, and it fails with a message that says what to do.
 *
 * @throws if the environment variables are missing. Guard with
 *   `isSupabaseConfigured` if you need a fallback path instead.
 */
export function getSupabase(): SupabaseClient {
  if (!url || !publishableKey) throw new Error(configurationError);
  client ??= createClient(url, publishableKey);
  return client;
}

/**
 * Sign in once more, beside the app's own session, for something that must not rest on an old one.
 * Kept in memory only, under another name, so it neither replaces nor listens to the first.
 *
 * @throws when the password is wrong.
 */
export async function freshSignIn(email: string, password: string): Promise<SupabaseClient> {
  if (!url || !publishableKey) throw new Error(configurationError);
  const fresh = createClient(url, publishableKey, {
    auth: {
      persistSession: false,
      autoRefreshToken: false,
      detectSessionInUrl: false,
      storageKey: "fortaflow-fresh-sign-in",
    },
  });
  const { error } = await fresh.auth.signInWithPassword({ email, password });
  if (error) throw error;
  return fresh;
}

/** Which sign-in methods the project has switched on, keyed by provider name. */
export type EnabledProviders = Readonly<Record<string, boolean>>;

let enabledProviders: Promise<EnabledProviders> | null = null;

/**
 * Which OAuth providers this project actually has configured.
 *
 * Needed because `signInWithOAuth` cannot fail for a provider that is switched
 * off. It builds the authorize URL locally and hands the browser to it without
 * asking the server anything, so a provider with no client ID yet is not rejected
 * until the browser has already left the app — and what it lands on is a bare
 * JSON error page on supabase.co with no heading, no styling and no way back.
 * Asking first keeps that failure inside the app, where it can be explained.
 *
 * `/auth/v1/settings` is the right endpoint for it: public, CORS-enabled, and
 * side-effect-free. The obvious alternative — probing `/authorize` — would start a
 * real OAuth flow to answer a question about configuration.
 *
 * Cached for the lifetime of the tab. The answer only changes when someone edits
 * the dashboard, and being one edit stale is harmless in both directions: a stale
 * `true` just lets the redirect proceed as it would have anyway, and a stale
 * `false` costs a reload.
 *
 * Resolves to `{}` if the call fails, which fails *open* by design — a diagnostic
 * that could not be reached must not be the reason a working sign-in is blocked.
 */
export function getEnabledProviders(): Promise<EnabledProviders> {
  if (!url || !publishableKey) throw new Error(configurationError);
  enabledProviders ??= fetch(`${url}/auth/v1/settings`, { headers: { apikey: publishableKey } })
    .then((response) => (response.ok ? (response.json() as Promise<unknown>) : null))
    .then((body) => {
      const external = (body as { external?: EnabledProviders } | null)?.external;
      return external ?? {};
    })
    .catch(() => ({}));
  return enabledProviders;
}

/**
 * The signed-in user's id, for writes that have to stamp user_id themselves.
 *
 * Reads never need this — every table's RLS policy already restricts SELECT to
 * the caller's own rows, so filtering by user_id in the query would only repeat
 * what the database is doing.
 *
 * Taken from the locally stored session rather than auth.getUser(), which makes a
 * network round trip to re-verify the JWT. That verification would be redundant:
 * the WITH CHECK half of each policy compares auth.uid() to the user_id being
 * written, server-side, so a stale or tampered id fails the insert instead of
 * writing into someone else's data.
 *
 * @throws if there is no session, which is the correct answer for a write.
 */
export async function requireUserId(): Promise<string> {
  const { data } = await getSupabase().auth.getSession();
  const id = data.session?.user.id;
  if (!id) throw new Error("You need to be signed in to save changes.");
  return id;
}
