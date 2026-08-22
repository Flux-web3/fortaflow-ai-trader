import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from "react";

export type ThemeChoice = "light" | "dark" | "system";
export type ResolvedTheme = "light" | "dark";

/**
 * Cookie rather than localStorage, and readable by script rather than HttpOnly.
 *
 * The value has to be available to a synchronous <head> script before the React
 * bundle has downloaded, which rules out anything asynchronous — and it must not
 * live in the profile row, because a database round trip resolves long after the
 * first paint, which is precisely the moment the class needs to be right.
 */
const COOKIE = "fortaflow-theme";
const ONE_YEAR_SECONDS = 60 * 60 * 24 * 365;

const DARK_QUERY = "(prefers-color-scheme: dark)";

/**
 * What the server renders, and therefore what the client's first render must also
 * produce or hydration will disagree.
 *
 * Dark is the safe pick for both halves of that: styles.css keeps the dark values
 * on `:root`, so markup with no theme class already paints dark, and it is what
 * every existing user of this app currently sees.
 */
const SSR_CHOICE: ThemeChoice = "system";
const SSR_RESOLVED: ResolvedTheme = "dark";

interface ThemeContextValue {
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

const ThemeContext = createContext<ThemeContextValue | null>(null);

function isChoice(value: string | undefined): value is ThemeChoice {
  return value === "light" || value === "dark" || value === "system";
}

function readCookie(): ThemeChoice {
  const match = document.cookie.match(/(?:^|;\s*)fortaflow-theme=([^;]*)/);
  const value = match?.[1];
  return isChoice(value) ? value : "system";
}

function systemResolved(): ResolvedTheme {
  return window.matchMedia(DARK_QUERY).matches ? "dark" : "light";
}

/**
 * Both classes are written explicitly, rather than toggling only `.dark`.
 *
 * styles.css states the dark palette on `:root, .dark` and overrides it under
 * `.light`, so light mode is only reached when that class is present — an absent
 * class means dark, not "unset". Keeping `.dark` on the element in dark mode also
 * keeps Tailwind's `dark:` variant working, which is defined as `&:is(.dark *)`.
 */
function paint(resolved: ResolvedTheme) {
  const root = document.documentElement;
  root.classList.toggle("dark", resolved === "dark");
  root.classList.toggle("light", resolved === "light");

  // Without this the browser keeps painting scrollbars, date pickers and other
  // built-in controls for the wrong scheme, which no amount of token work fixes.
  root.style.colorScheme = resolved;

  syncThemeColor();
}

/**
 * Point <meta name="theme-color"> at whatever the stylesheet says the background
 * is, read back from the live computed value instead of a hex duplicated here.
 *
 * Hardcoding it would mean two copies of the same colour drifting apart the next
 * time the palette is retuned; this way the browser chrome follows styles.css by
 * construction.
 */
function syncThemeColor() {
  const meta = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
  if (!meta) return;

  const background = getComputedStyle(document.body).backgroundColor;
  if (background) meta.content = background;
}

/**
 * Runs in <head>, before the body paints, so the correct palette is in place for
 * the first frame rather than swapped in after one dark-on-light flash.
 *
 * Kept deliberately small and total: it is inlined as source text, cannot import
 * anything, and runs before any error reporting exists. If it throws, the styles
 * fall through to the dark values on `:root` and the app still looks like itself,
 * so failure is invisible rather than broken — hence swallowing the error.
 *
 * It intentionally duplicates the logic above. That is the one duplication in
 * this file worth having: the alternative is shipping the bundle before first
 * paint, which is the very thing being avoided.
 */
export const themeInitScript = `(function(){try{
var m=document.cookie.match(/(?:^|;\\s*)${COOKIE}=([^;]*)/);var c=m&&m[1];
if(c!=="light"&&c!=="dark"&&c!=="system")c="system";
var d=c==="dark"||(c==="system"&&window.matchMedia("${DARK_QUERY}").matches);
var e=document.documentElement;
e.classList.toggle("dark",d);e.classList.toggle("light",!d);
e.style.colorScheme=d?"dark":"light";
}catch(e){}})();`;

export function ThemeProvider({ children }: { children: ReactNode }) {
  const [choice, setChoiceState] = useState<ThemeChoice>(SSR_CHOICE);
  const [resolved, setResolved] = useState<ResolvedTheme>(SSR_RESOLVED);
  const [ready, setReady] = useState(false);

  // Deliberately seeded from the SSR defaults above and corrected here rather than
  // read during render: touching document.cookie or matchMedia in the initial
  // state would produce different markup on the client than the server sent.
  useEffect(() => {
    const stored = readCookie();
    setChoiceState(stored);
    setResolved(stored === "system" ? systemResolved() : stored);
    setReady(true);
  }, []);

  // Someone on "system" who flips their OS appearance should see this app follow
  // immediately, not on next reload.
  useEffect(() => {
    if (choice !== "system") return;

    const media = window.matchMedia(DARK_QUERY);
    const onChange = () => setResolved(media.matches ? "dark" : "light");

    onChange();
    media.addEventListener("change", onChange);
    return () => media.removeEventListener("change", onChange);
  }, [choice]);

  // Kept separate from the state updates so every route to a new resolved value —
  // mount, OS change, explicit pick — lands on the DOM through one path.
  useEffect(() => {
    if (ready) paint(resolved);
  }, [resolved, ready]);

  const setChoice = useCallback((next: ThemeChoice) => {
    setChoiceState(next);
    setResolved(next === "system" ? systemResolved() : next);
    document.cookie = `${COOKIE}=${next};path=/;max-age=${ONE_YEAR_SECONDS};SameSite=Lax`;
  }, []);

  const value = useMemo<ThemeContextValue>(
    () => ({ choice, resolved, setChoice, ready }),
    [choice, resolved, setChoice, ready],
  );

  return <ThemeContext.Provider value={value}>{children}</ThemeContext.Provider>;
}

export function useTheme(): ThemeContextValue {
  const context = useContext(ThemeContext);
  if (!context) {
    throw new Error("useTheme must be used inside <ThemeProvider>");
  }
  return context;
}
