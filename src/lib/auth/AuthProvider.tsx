import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import { authService } from "@/lib/services/authService";
import type { AuthUser } from "@/lib/types";

interface AuthContextValue {
  user: AuthUser | null;
  isAuthenticated: boolean;
  isLoading: boolean;
  signInWithEmail: (email: string, password: string) => Promise<AuthUser>;
  signUpWithEmail: (email: string, password: string) => Promise<AuthUser>;
  signInWithProvider: (provider: "google" | "apple") => Promise<AuthUser>;
  completeOnboarding: () => Promise<void>;
  signOut: () => Promise<void>;
}

const AuthContext = createContext<AuthContextValue | null>(null);

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<AuthUser | null>(null);
  const [isLoading, setIsLoading] = useState(true);

  useEffect(() => {
    setUser(authService.getSession()?.user ?? null);
    setIsLoading(false);
  }, []);

  const signInWithEmail = useCallback(async (email: string, password: string) => {
    const session = await authService.signInWithEmail(email, password);
    setUser(session.user);
    return session.user;
  }, []);

  const signUpWithEmail = useCallback(async (email: string, password: string) => {
    const session = await authService.signUpWithEmail(email, password);
    setUser(session.user);
    return session.user;
  }, []);

  const signInWithProvider = useCallback(async (provider: "google" | "apple") => {
    const session = await authService.signInWithProvider(provider);
    setUser(session.user);
    return session.user;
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
