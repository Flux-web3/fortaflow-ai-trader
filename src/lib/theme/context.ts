import { createContext, useContext } from "react";
import type { ResolvedTheme, ThemeChoice } from "./ThemeProvider";

// The theme context and its hook, kept apart from `ThemeProvider.tsx` so that file's
// exports are a component and plain constants, and React Fast Refresh can hot-swap it.

export interface ThemeContextValue {
  /** What the user picked. `"system"` is a real choice here, not a resolved value. */
  choice: ThemeChoice;
  /** What is actually painted right now — never `"system"`. */
  resolved: ResolvedTheme;
  setChoice: (next: ThemeChoice) => void;
  /**
   * False until the mount effect has read the cookie and the media query.
   *
   * Anything whose output depends on the real theme — an icon, a selected chip —
   * has to wait for this, because before it the context is still reporting the
   * SSR defaults above. The page *colours* are already correct by then; only this
   * component's idea of them is catching up.
   */
  ready: boolean;
}

export const ThemeContext = createContext<ThemeContextValue | null>(null);

export function useTheme(): ThemeContextValue {
  const context = useContext(ThemeContext);
  if (!context) {
    throw new Error("useTheme must be used inside <ThemeProvider>");
  }
  return context;
}
