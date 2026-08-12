import type { AuthUser } from "@/lib/types";

/**
 * Mock auth provider. Swap this module's implementation for a real provider
 * (Lovable Cloud / OAuth) without touching any UI.
 */

const STORAGE_KEY = "fortaflow.session";

export interface AuthSession {
  user: AuthUser;
}

function delay<T>(value: T, ms = 450): Promise<T> {
  return new Promise((resolve) => setTimeout(() => resolve(value), ms));
}

function makeUser(email: string, name?: string): AuthUser {
  const displayName =
    name ??
    email
      .split("@")[0]!
      .split(/[._-]/)
      .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
      .join(" ");
  const initials = displayName
    .split(" ")
    .map((p) => p.charAt(0))
    .join("")
    .slice(0, 2)
    .toUpperCase();
  return { id: `usr-${btoa(email).replace(/=/g, "").slice(0, 10)}`, email, name: displayName, initials, onboarded: false };
}

function persist(session: AuthSession | null) {
  if (typeof window === "undefined") return;
  if (session) window.localStorage.setItem(STORAGE_KEY, JSON.stringify(session));
  else window.localStorage.removeItem(STORAGE_KEY);
}

export const authService = {
  getSession(): AuthSession | null {
    if (typeof window === "undefined") return null;
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return null;
    try {
      return JSON.parse(raw) as AuthSession;
    } catch {
      return null;
    }
  },

  async signInWithEmail(email: string, _password: string): Promise<AuthSession> {
    const session: AuthSession = { user: { ...makeUser(email), onboarded: true } };
    persist(session);
    return delay(session);
  },

  async signUpWithEmail(email: string, _password: string): Promise<AuthSession> {
    const session: AuthSession = { user: makeUser(email) };
    persist(session);
    return delay(session);
  },

  async signInWithProvider(provider: "google" | "apple"): Promise<AuthSession> {
    const email = provider === "google" ? "alex.morgan@gmail.com" : "alex.morgan@icloud.com";
    const session: AuthSession = { user: makeUser(email, "Alex Morgan") };
    persist(session);
    return delay(session);
  },

  async completeOnboarding(): Promise<AuthSession | null> {
    const current = authService.getSession();
    if (!current) return null;
    const session: AuthSession = { user: { ...current.user, onboarded: true } };
    persist(session);
    return delay(session, 120);
  },

  async signOut(): Promise<void> {
    persist(null);
    return delay(undefined, 100);
  },
};
