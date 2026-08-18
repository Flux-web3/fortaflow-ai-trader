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
 * The services are mid-migration: some still read from src/lib/mock/data.ts.
 * They check this flag so a missing key degrades to mock data on the pages that
 * still have it, rather than blanking the entire app.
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
