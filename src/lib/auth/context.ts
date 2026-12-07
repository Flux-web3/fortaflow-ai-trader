import { createContext, useContext } from "react";
import type { OAuthProvider, SignUpResult } from "@/lib/services/authService";
import type { AuthUser } from "@/lib/types";

// The auth context and its hook, kept apart from `AuthProvider.tsx` so that file exports
// only a component and React Fast Refresh can hot-swap it without a full reload.

export interface AuthContextValue {
  user: AuthUser | null;
  isAuthenticated: boolean;
  isLoading: boolean;
  signInWithEmail: (email: string, password: string) => Promise<AuthUser>;
  signUpWithEmail: (email: string, password: string) => Promise<SignUpResult>;
  confirmSignUpCode: (email: string, token: string) => Promise<AuthUser>;
  resendSignUpCode: (email: string) => Promise<void>;
  signInWithProvider: (provider: OAuthProvider) => Promise<void>;
  completeOnboarding: () => Promise<void>;
  signOut: () => Promise<void>;
}

export const AuthContext = createContext<AuthContextValue | null>(null);

export function useAuth(): AuthContextValue {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error("useAuth must be used inside AuthProvider");
  return ctx;
}
