import type { AuthUser } from "@/lib/types";
import { getEnabledProviders, getSupabase } from "@/lib/supabase/client";
import type { User } from "@supabase/supabase-js";

/**
 * Real authentication, backed by Supabase Auth.
 *
 * Passwords are verified by Supabase and never touch this codebase. The account
 * record lives in auth.users; the FortaFlow-specific fields (name, initials,
 * onboarded) live in the public.profiles row created by the on_auth_user_created
 * trigger at signup.
 */

export interface AuthSession {
  user: AuthUser;
}

/**
 * Signing up does not always produce a session. If the project requires email
 * confirmation — the Supabase default — the account exists but stays unusable
 * until the link in the email is clicked, and there is no user to redirect.
 */
export type SignUpResult =
  { status: "active"; user: AuthUser } | { status: "confirmation-required"; email: string };

interface ProfileRow {
  id: string;
  email: string;
  name: string;
  initials: string;
  onboarded: boolean;
}

/**
 * "alex.morgan@x.com" -> "Alex Morgan". Used only when a profile row is absent.
 *
 * Mirrors the derivation in the handle_new_user trigger (migration 0003) so the
 * fallback and the stored value agree instead of drifting apart.
 */
function nameFromEmail(email: string): string {
  const local = email.split("@")[0] ?? email;
  return local
    .split(/[._+-]+/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(" ");
}

/**
 * Two characters where possible: first letters of the first two words, or the
 * first two letters of a single-word name. The avatar in AppShell is a
 * fixed-size circle sized for two, so one character looks like a bug.
 */
function initialsFrom(name: string): string {
  const words = name.split(" ").filter(Boolean);
  if (words.length === 0) return "";
  if (words.length === 1) return (words[0] ?? "").slice(0, 2).toUpperCase();
  return words
    .slice(0, 2)
    .map((part) => part.charAt(0))
    .join("")
    .toUpperCase();
}

async function loadProfile(userId: string): Promise<ProfileRow | null> {
  const { data, error } = await getSupabase()
    .from("profiles")
    .select("id, email, name, initials, onboarded")
    .eq("id", userId)
    .maybeSingle();

  // A missing profile is not fatal — see toAuthUser. Anything else is worth
  // knowing about, but still should not lock the user out of their own account.
  if (error) {
    console.error("Could not load profile:", error.message);
    return null;
  }
  return data as ProfileRow | null;
}

/**
 * Combines the Supabase account with its FortaFlow profile.
 *
 * Falls back to values derived from the email if the profile row is missing, so
 * a failed trigger degrades to a slightly wrong display name rather than an
 * account that cannot sign in. `onboarded` defaults to false in that case,
 * which routes the user through onboarding again — the safe direction to err.
 */
function toAuthUser(account: User, profile: ProfileRow | null): AuthUser {
  const email = profile?.email ?? account.email ?? "";
  const name = profile?.name?.trim() || nameFromEmail(email);
  return {
    id: account.id,
    email,
    name,
    initials: profile?.initials?.trim() || initialsFrom(name),
    onboarded: profile?.onboarded ?? false,
  };
}

async function sessionFor(account: User): Promise<AuthSession> {
  return { user: toAuthUser(account, await loadProfile(account.id)) };
}

export const authService = {
  async getSession(): Promise<AuthSession | null> {
    const { data, error } = await getSupabase().auth.getUser();
    if (error || !data.user) return null;
    return sessionFor(data.user);
  },

  /**
   * Subscribes to sign-in / sign-out / token-refresh events and returns an
   * unsubscribe function.
   *
   * The profile fetch is deferred with setTimeout on purpose. Supabase holds an
   * internal lock while running these callbacks, and calling back into the
   * client from inside one can deadlock; yielding to the event loop first
   * releases the lock before we query.
   */
  onAuthStateChange(listener: (session: AuthSession | null) => void): () => void {
    const { data } = getSupabase().auth.onAuthStateChange((_event, session) => {
      const account = session?.user ?? null;
      if (!account) {
        listener(null);
        return;
      }
      setTimeout(() => {
        void sessionFor(account).then(listener);
      }, 0);
    });
    return () => data.subscription.unsubscribe();
  },

  async signInWithEmail(email: string, password: string): Promise<AuthSession> {
    const { data, error } = await getSupabase().auth.signInWithPassword({ email, password });
    if (error) throw new Error(friendlyAuthError(error.message));
    if (!data.user) throw new Error("Sign-in succeeded but returned no account.");
    return sessionFor(data.user);
  },

  async signUpWithEmail(email: string, password: string): Promise<SignUpResult> {
    const { data, error } = await getSupabase().auth.signUp({ email, password });
    if (error) throw new Error(friendlyAuthError(error.message));

    // No session means the project has email confirmation switched on.
    if (!data.session || !data.user) {
      return { status: "confirmation-required", email };
    }
    const session = await sessionFor(data.user);
    return { status: "active", user: session.user };
  },

  /**
   * Starts an OAuth redirect. Never resolves with a user: the browser leaves the
   * page and comes back to /auth/callback, which turns the returned code into a
   * session and routes onward.
   *
   * Two pieces of dashboard configuration stand behind this, and the failure for
   * each is mapped in friendlyAuthError below:
   *
   *  - The provider must be enabled under Authentication -> Providers, which needs
   *    a client ID and secret from Google Cloud Console / Apple Developer.
   *    Until then Supabase rejects the call with "provider is not enabled".
   *  - Every origin the app is served from must be listed under Authentication ->
   *    URL Configuration -> Redirect URLs, or the redirect back is refused.
   *
   * Someone who registered with a password does not need a second account here.
   * Supabase matches the address the provider vouches for against existing users
   * and attaches the new identity to the one it finds, so the same person keeps
   * one account and one strategy library whichever button they press — no code
   * on this side arranges that. It is only safe, and only leaves the password
   * working afterwards, when the address was confirmed; see supabase/README.md.
   */
  async signInWithProvider(provider: "google" | "apple"): Promise<void> {
    // Asked before the redirect rather than handled after it: signInWithOAuth
    // builds the URL locally and always succeeds, so a provider that is switched
    // off is only rejected once the browser has left the app, and the rejection
    // arrives as raw JSON on supabase.co. See getEnabledProviders.
    //
    // Compared against `false` rather than tested for truthiness, so an unknown
    // provider — including every key when the settings call itself failed — falls
    // through and lets Supabase have the final say.
    const enabled = await getEnabledProviders();
    if (enabled[provider] === false) throw new Error(friendlyAuthError("provider is not enabled"));

    const { error } = await getSupabase().auth.signInWithOAuth({
      provider,
      options: {
        redirectTo: `${window.location.origin}/auth/callback`,
        // Without this Google signs straight back in as whoever the browser is
        // already holding, which is the wrong account for anyone with a personal
        // and a work login, and gives them no way to say so.
        ...(provider === "google" ? { queryParams: { prompt: "select_account" } } : {}),
      },
    });
    if (error) throw new Error(friendlyAuthError(error.message));
  },

  async completeOnboarding(): Promise<AuthSession | null> {
    const supabase = getSupabase();
    const { data: accountData } = await supabase.auth.getUser();
    const account = accountData.user;
    if (!account) return null;

    const { error } = await supabase
      .from("profiles")
      .update({ onboarded: true })
      .eq("id", account.id);

    if (error) throw new Error(`Could not save onboarding: ${error.message}`);
    return sessionFor(account);
  },

  async signOut(): Promise<void> {
    const { error } = await getSupabase().auth.signOut();
    if (error) throw new Error(error.message);
  },
};

/**
 * Supabase's messages are accurate but terse, and a couple of them send people
 * looking in the wrong place. Rewrite only those; pass everything else through
 * rather than swallowing detail we might need.
 */
function friendlyAuthError(message: string): string {
  const lower = message.toLowerCase();
  if (lower.includes("invalid login credentials")) {
    return "That email and password combination doesn't match an account. If you haven't registered yet, use \"Create an account\".";
  }
  if (lower.includes("email not confirmed")) {
    return "This account still needs confirming. Check your inbox for the confirmation link.";
  }
  if (lower.includes("user already registered") || lower.includes("already been registered")) {
    return "An account with that email already exists. Try signing in instead.";
  }
  if (lower.includes("provider is not enabled") || lower.includes("unsupported provider")) {
    return "That sign-in provider isn't switched on yet. Enable it under Authentication -> Providers in your Supabase dashboard, or use email and password.";
  }
  if (lower.includes("redirect") && lower.includes("not allowed")) {
    return "This site's address isn't on the Supabase redirect allowlist. Add it under Authentication -> URL Configuration -> Redirect URLs.";
  }
  if (lower.includes("identity is already linked") || lower.includes("identity_already_exists")) {
    return "That account is already connected to a different FortaFlow login.";
  }
  if (lower.includes("password should be at least")) {
    return "Password is too short — use at least 6 characters.";
  }
  return message;
}
