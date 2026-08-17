import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import { authService, type SignUpResult } from "@/lib/services/authService";
import { isSupabaseConfigured } from "@/lib/supabase/client";
import type { AuthUser } from "@/lib/types";

interface AuthContextValue {
  user: AuthUser | null;
  isAuthenticated: boolean;
  isLoading: boolean;
  signInWithEmail: (email: string, password: string) => Promise<AuthUser>;
  signUpWithEmail: (email: string, password: string) => Promise<SignUpResult>;
  signInWithProvider: (provider: "google" | "apple") => Promise<void>;
  completeOnboarding: () => Promise<void>;
  signOut: () => Promise<void>;
}

const AuthContext = createContext<AuthContextValue | null>(null);

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<AuthUser | null>(null);
  const [isLoading, setIsLoading] = useState(true);

  useEffect(() => {
    if (!isSupabaseConfigured) {
      // Render the app rather than crashing on a blank screen. Any sign-in
      // attempt will surface the configuration error from the client module.
      console.error("Supabase environment variables are missing — authentication is disabled.");
      setIsLoading(false);
      return;
    }

    let active = true;
    const apply = (session: { user: AuthUser } | null) => {
      if (!active) return;
      setUser(session?.user ?? null);
      setIsLoading(false);
    };

    // Read whatever session is already stored, then let the subscription keep us
    // current. Both write the same value, so whichever lands second is harmless.
    void authService.getSession().then(apply);

    // Also covers token refreshes and signing out in another tab.
    const unsubscribe = authService.onAuthStateChange(apply);

    return () => {
      active = false;
      unsubscribe();
    };
  }, []);

  const signInWithEmail = useCallback(async (email: string, password: string) => {
    const session = await authService.signInWithEmail(email, password);
    setUser(session.user);
    return session.user;
  }, []);

  const signUpWithEmail = useCallback(async (email: string, password: string) => {
    const result = await authService.signUpWithEmail(email, password);
    if (result.status === "active") setUser(result.user);
    return result;
  }, []);

  const signInWithProvider = useCallback(async (provider: "google" | "apple") => {
    // Redirects away from the page; the session arrives via onAuthStateChange.
    await authService.signInWithProvider(provider);
  }, []);

  const completeOnboarding = useCallback(async () => {
    const session = await authService.completeOnboarding();
    if (session) setUser(session.user);
  }, []);

  const signOut = useCallback(async () => {
    await authService.signOut();
    setUser(null);
  }, []);

  const value = useMemo<AuthContextValue>(
    () => ({
      user,
      isAuthenticated: Boolean(user),
      isLoading,
      signInWithEmail,
      signUpWithEmail,
      signInWithProvider,
      completeOnboarding,
      signOut,
    }),
    [user, isLoading, signInWithEmail, signUpWithEmail, signInWithProvider, completeOnboarding, signOut],
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth() {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error("useAuth must be used inside AuthProvider");
  return ctx;
}
