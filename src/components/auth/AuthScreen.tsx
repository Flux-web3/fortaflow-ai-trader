import { Link, useNavigate, useRouterState } from "@tanstack/react-router";
import { useCallback, useEffect, useRef, useState } from "react";
import { Bot, Eye, EyeOff, LineChart, Loader2, MailCheck, ShieldCheck } from "lucide-react";
import { useAuth } from "@/lib/auth/AuthProvider";
import { authScreenRedirect, leaveOnce } from "@/lib/auth/authRedirect";
import type { OAuthProvider } from "@/lib/services/authService";
import { TooSoonError, formatWait, isProviderOffered } from "@/lib/services/authService";
import { getEnabledProviders } from "@/lib/supabase/client";
import { FortaFlowLockup } from "@/components/brand/FortaFlowLogo";
import { GoogleMark } from "@/components/brand/ProviderIcons";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { toast } from "sonner";

/**
 * The sign-in / sign-up screen, lifted out of the `/` route verbatim.
 *
 * It lived on `/` while `/` was the front door. It no longer is: `/` is the public
 * marketing page, and this screen answers to `/login` and `/signup` instead. Only
 * two things changed in the move, and both are consequences of that split rather
 * than of anything about auth — `mode` is a prop the route supplies instead of
 * component state, and the toggle between the two modes is a <Link> to the sibling
 * route instead of a setState. Every request, every catch, every string is the code
 * that was already there.
 *
 * The URL carrying the mode is the point of the exercise. A visitor who followed
 * "Create an account" from the landing page and then reloaded, or shared the tab, or
 * hit back, used to land on the sign-in copy with no explanation; now the address
 * bar is the state, which also gives password managers a stable per-mode URL to
 * associate a saved login with.
 */

const highlights = [
  {
    icon: Bot,
    title: "Define it exactly",
    body: "Build rules visually, describe them in words or import Pine Script — then confirm a versioned definition.",
  },
  {
    icon: LineChart,
    title: "Test it honestly",
    body: "Backtests with every cost stated, plus stress scenarios and Monte Carlo ranges.",
  },
  {
    icon: ShieldCheck,
    title: "Review how you trade it",
    body: "Journal trades and see how closely each one followed the version you meant to trade.",
  },
];

/** Which request is in flight, so the button that was pressed is the one that spins. */
type Pending = OAuthProvider | "email" | "code" | "resend" | null;

/** How long the sign-in page waits for the provider settings before failing open. */
const GOOGLE_CHECK_MS = 2_500;

/**
 * Which screen the form column is showing. Signing up does not finish on the
 * first submit any more: the account exists but cannot be used until the emailed
 * code comes back, so the column swaps to asking for it.
 */
type Step = "credentials" | "code";

/**
 * Floor on the wait before a second code is allowed — deliberately shorter than
 * the server's own interval, not an attempt to predict it.
 *
 * The real figure is Authentication -> Emails -> *Minimum interval per user* in the
 * Supabase dashboard, which no client API exposes, so anything here is a guess that
 * goes stale the moment that field is edited. It measured 420 seconds on 2026-08-21
 * and 0 later the same day, which is the argument against guessing: a constant that
 * high left the button dead for seven minutes while the server would have sent
 * another code immediately.
 *
 * Erring short is the safe direction, because the correction only runs one way. A
 * press the server refuses comes back with the seconds actually remaining, and both
 * `submit` and `resend` adopt that figure — so guessing low costs one wasted press
 * and then self-corrects, while guessing high strands a user whose code went to
 * spam with no way to ask again.
 */
const RESEND_COOLDOWN_S = 60;

/**
 * The one treatment every inline action in this column shares — "Create an
 * account", "Sign in", "Send a new code", "Start again".
 *
 * They were brand-coloured, which is now reserved for accents, strokes and the mark. White
 * plus semibold is the replacement, but weight and colour alone do not mark a link
 * sitting inside a grey sentence, so the underline is always painted and only
 * *brightens* on hover. That keeps the affordance visible at rest (WCAG 1.4.1) and
 * still gives the pointer something to answer to.
 */
const inlineAction =
  "font-semibold text-on-surface underline decoration-outline underline-offset-2 transition-colors hover:decoration-on-surface focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";

export function AuthScreen({ initialMode }: { initialMode: "signin" | "signup" }) {
  const {
    signInWithEmail,
    signUpWithEmail,
    confirmSignUpCode,
    resendSignUpCode,
    signInWithProvider,
    user,
    isLoading,
  } = useAuth();
  const navigate = useNavigate();
  // Not state any more: the route decides. /login mounts this as "signin" and /signup
  // as "signup", and switching between them is a navigation rather than a setState.
  const mode = initialMode;
  const [step, setStep] = useState<Step>("credentials");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [code, setCode] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [pending, setPending] = useState<Pending>(null);
  const [cooldown, setCooldown] = useState(0);
  // Whether to offer Google, from the project's own settings. While the answer is not in
  // yet the button keeps its place but is invisible, disabled and hidden from assistive
  // technology: no layout shift where Google is on (production), and no "Continue with
  // Google" flashing up where it is off (staging). No answer within GOOGLE_CHECK_MS
  // fails open to "shown" (see isProviderOffered), as does a failed settings call.
  const [googleOffer, setGoogleOffer] = useState<"checking" | "shown" | "hidden">("checking");

  // One request at a time: a second sign-in racing the first can only produce a
  // confusing result, and an OAuth press is about to navigate away regardless.
  const busy = pending !== null;

  // The pending location: it changes the moment a navigation starts, so a late user update
  // arriving while the next route loads cannot redirect again (see authRedirect.ts).
  const pathname = useRouterState({ select: (s) => s.location.pathname });
  // Every path out of this screen goes through one once-only navigator (leaveOnce), so the
  // SIGNED_IN effect and the submit handler cannot both navigate.
  const navigateRef = useRef(navigate);
  navigateRef.current = navigate;
  // Created once (lazy initialiser), not on every render.
  const [exit] = useState(() =>
    leaveOnce<"/dashboard" | "/onboarding">((to, replace) => navigateRef.current({ to, replace })),
  );
  const leave = useCallback(
    (to: "/dashboard" | "/onboarding", replace = false) => {
      exit.leave(to, replace);
    },
    [exit],
  );

  useEffect(() => {
    const to = authScreenRedirect({
      pathname,
      isLoading,
      user,
      alreadyRedirected: exit.left,
    });
    if (to) leave(to, true);
  }, [user, isLoading, pathname, leave, exit]);

  useEffect(() => {
    let live = true;
    const decide = (offer: "shown" | "hidden") => {
      if (live) setGoogleOffer((current) => (current === "checking" ? offer : current));
    };
    const timer = setTimeout(() => decide("shown"), GOOGLE_CHECK_MS);
    try {
      void getEnabledProviders().then((enabled) =>
        decide(isProviderOffered(enabled, "google") ? "shown" : "hidden"),
      );
    } catch {
      // Supabase is not configured: sign-in surfaces that error itself.
      decide("shown");
    }
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, []);

  // Counts the resend cooldown down to zero, one second per tick.
  useEffect(() => {
    if (cooldown <= 0) return;
    const timer = setTimeout(() => setCooldown((seconds) => seconds - 1), 1_000);
    return () => clearTimeout(timer);
  }, [cooldown]);

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    setPending("email");
    try {
      if (mode === "signin") {
        const account = await signInWithEmail(email, password);
        leave(account.onboarded ? "/dashboard" : "/onboarding");
        return;
      }

      const result = await signUpWithEmail(email, password);
      if (result.status === "confirmation-required") {
        // The account exists but cannot sign in until the emailed code is
        // entered, so ask for it here rather than navigating anywhere.
        setStep("code");
        setCooldown(RESEND_COOLDOWN_S);
        setPassword("");
        return;
      }
      leave(result.user.onboarded ? "/dashboard" : "/onboarding");
    } catch (error) {
      // Signing up again with an address that already has an unconfirmed account
      // makes Supabase resend the code rather than object, so being refused for
      // the interval means a usable code is already sitting in that inbox. The
      // account exists either way; leaving them on this screen would hide the
      // only one that can accept the code they were just sent.
      if (mode === "signup" && error instanceof TooSoonError) {
        setStep("code");
        setCooldown(error.retryAfter);
        setPassword("");
        toast.info(`A code was already sent to ${email}. Enter it below.`);
        return;
      }
      toast.error(error instanceof Error ? error.message : "Could not sign in");
    } finally {
      setPending(null);
    }
  }

  /** Confirming the address also signs them in, so this ends on a redirect. */
  async function verify(event: React.FormEvent) {
    event.preventDefault();
    setPending("code");
    try {
      const account = await confirmSignUpCode(email, code);
      leave(account.onboarded ? "/dashboard" : "/onboarding");
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Could not confirm that code");
      setCode("");
    } finally {
      setPending(null);
    }
  }

  async function resend() {
    setPending("resend");
    try {
      await resendSignUpCode(email);
      setCooldown(RESEND_COOLDOWN_S);
      setCode("");
      toast.success(`New code sent to ${email}.`);
    } catch (error) {
      // Refused for the interval rather than anything wrong: Supabase reports how
      // long is actually left, so adopt that figure. Otherwise the button stays
      // live and every further press earns the same rejection.
      if (error instanceof TooSoonError) setCooldown(error.retryAfter);
      toast.error(error instanceof Error ? error.message : "Could not send a new code");
    } finally {
      setPending(null);
    }
  }

  /** Back to the form, e.g. because the address was typed wrong. */
  function startOver() {
    setStep("credentials");
    // No mode to put back. This used to also set "signup", which was only ever
    // undoing a toggle that no longer exists: `step === "code"` is reachable from
    // exactly two places, the signup branch of `submit()` and its TooSoonError
    // catch, so a visitor looking at this button is on /signup by construction and
    // the form behind it is already the one they want.
    setCode("");
    setCooldown(0);
  }

  async function provider(kind: OAuthProvider) {
    setPending(kind);
    try {
      // Redirects to the provider and returns to /auth/callback, so on success
      // this page is already gone — only the failure path has anything to reset.
      await signInWithProvider(kind);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Could not sign in");
      setPending(null);
    }
  }

  return (
    <div className="grid min-h-screen lg:grid-cols-[1.05fr_1fr]">
      <section className="relative isolate hidden flex-col justify-between overflow-hidden border-r border-outline-variant bg-surface-container-lowest p-10 xl:p-14 lg:flex">
        {/* The landing page's atmosphere — a faint ledger grid and one low azure bloom —
            so sign-in reads as the same product the visitor just came from. Both are
            CSS backgrounds with no meaning, and both sit behind the content. */}
        <div aria-hidden className="bg-hairline-grid absolute inset-0 -z-10" />
        <div aria-hidden className="bg-hero-glow absolute inset-0 -z-10" />
        <FortaFlowLockup className="relative" badge markClassName="h-12 w-12" />

        <div className="relative max-w-lg">
          <h2 className="font-display text-[2.6rem] leading-[1.06] font-semibold tracking-[-0.03em] text-on-surface">
            Test the strategy <span className="text-primary">before you trust it.</span>
          </h2>
          <p className="mt-5 max-w-md text-[15px] leading-relaxed text-on-surface-variant">
            Turn a trading idea into explicit, versioned rules, test them with every assumption
            stated, and check how closely you trade them.
          </p>
          {/* A ruled list, not three boxed cards: three short claims do not need three
              containers, and the boxes made the panel read as a stack of blocks. */}
          <ul className="mt-10 border-t border-outline-variant">
            {highlights.map(({ icon: Icon, title, body }) => (
              <li
                key={title}
                className="flex items-start gap-4 border-b border-outline-variant py-4"
              >
                {/* Brand azure, never green: green is a P&L signal in this product, and
                    three green glyphs above a sign-in form would claim something had
                    gone right. Azure on an outlined tile is brand, not status. */}
                <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border border-outline-variant bg-surface-container text-primary">
                  <Icon className="h-[18px] w-[18px]" />
                </span>
                <div className="min-w-0">
                  <p className="text-sm font-semibold text-on-surface">{title}</p>
                  <p className="mt-0.5 text-[13px] leading-relaxed text-on-surface-variant">
                    {body}
                  </p>
                </div>
              </li>
            ))}
          </ul>
        </div>

        <p className="relative text-xs text-on-surface-variant">
          Research software, not a broker. FortaFlow places no trades and gives no financial advice.
        </p>
      </section>

      <section className="flex items-center justify-center p-6 py-12">
        <div className="w-full max-w-[22rem]">
          {/* The brand brace over the form.

              This lockup used to be `lg:hidden` — brand only where the panel opposite
              was not already carrying it — which left the form on a wide screen
              opening cold, straight into a heading, with the name stranded in the
              marketing column beside it. It now shows at every width and sits above a
              rule that spans the column, so the card has a top edge to hang off and
              the name is on the thing you are signing in to. The lockup's own docs
              call sign-in a destination, which is what `badge` is for.

              Deliberately not `tagline`: the lockup's built-in tagline reads
              "Analyse Test Evolve", a different spelling and punctuation from the
              "Analyze. Test. Evolve." the rest of the product uses.

              Painting the mark twice at lg is fine — FortaFlowBadge derives its
              gradient id from useId precisely because this screen does it. */}
          <div className="mb-8 border-b border-outline-variant pb-6">
            <FortaFlowLockup badge markClassName="h-11 w-11" wordmarkClassName="text-xl" />
          </div>

          {step === "code" ? (
            <>
              <h1 className="font-display text-3xl font-bold leading-tight tracking-tight text-on-surface">
                Check your email
              </h1>
              <p className="mt-1.5 text-sm leading-relaxed text-on-surface-variant">
                We sent a 6-digit code to{" "}
                <span className="font-medium text-on-surface">{email}</span>. Enter it below to
                confirm the address.
              </p>

              <form onSubmit={verify} className="mt-7 flex flex-col gap-4">
                <div className="flex flex-col gap-2">
                  <Label htmlFor="code">Confirmation code</Label>
                  <Input
                    id="code"
                    // one-time-code is what lets the browser and iOS offer the
                    // code straight from the notification instead of making
                    // someone switch apps and memorise six digits.
                    autoComplete="one-time-code"
                    inputMode="numeric"
                    pattern="[0-9]*"
                    maxLength={6}
                    placeholder="000000"
                    autoFocus
                    className="h-12 text-center text-xl font-semibold tracking-[0.35em] placeholder:font-normal placeholder:tracking-[0.35em] placeholder:text-on-surface-variant/40"
                    value={code}
                    // Pasting from an email often brings spaces or a stray
                    // letter along; keep the digits and drop the rest.
                    onChange={(event) => setCode(event.target.value.replace(/\D/g, "").slice(0, 6))}
                    disabled={busy}
                    required
                  />
                </div>

                <Button
                  type="submit"
                  size="lg"
                  // Nothing shorter than six digits can be right, so there is no
                  // reason to spend a round trip — or a rate-limit slot — on it.
                  disabled={busy || code.length < 6}
                  className="w-full"
                >
                  {pending === "code" ? (
                    <>
                      <Loader2 className="animate-spin" />
                      Confirming…
                    </>
                  ) : (
                    "Confirm email"
                  )}
                </Button>
              </form>

              <p className="mt-5 text-center text-[13px] text-on-surface-variant">
                {cooldown > 0 ? (
                  `Didn't get it? You can ask for another in ${formatWait(cooldown)}.`
                ) : (
                  <>
                    Didn't get it?{" "}
                    <button
                      type="button"
                      onClick={() => void resend()}
                      disabled={busy}
                      className={`${inlineAction} disabled:opacity-60`}
                    >
                      {pending === "resend" ? "Sending…" : "Send a new code"}
                    </button>
                  </>
                )}
              </p>

              {googleOffer === "shown" && (
                <>
                  {/* The point of confirming, stated where it is relevant: from here
                  on, Google works for this address without a password. */}
                  <div className="mt-7 flex items-start gap-3 rounded-lg border border-outline-variant bg-surface-container p-3.5">
                    <MailCheck className="mt-0.5 h-4 w-4 shrink-0 text-on-surface-variant" />
                    <p className="text-[12.5px] leading-relaxed text-on-surface-variant">
                      Once confirmed, you can sign in either way — this password, or{" "}
                      <span className="font-medium text-on-surface">Continue with Google</span>{" "}
                      using the same address. Both reach the same account.
                    </p>
                  </div>
                </>
              )}

              <p className="mt-7 text-center text-[13px] text-on-surface-variant">
                Wrong address?{" "}
                <button
                  type="button"
                  onClick={startOver}
                  disabled={busy}
                  className={`${inlineAction} disabled:opacity-60`}
                >
                  Start again
                </button>
              </p>
            </>
          ) : (
            <>
              <h1 className="font-display text-3xl font-bold leading-tight tracking-tight text-on-surface">
                {mode === "signin" ? "Welcome back" : "Create your account"}
              </h1>
              <p className="mt-1.5 text-sm text-on-surface-variant">
                {mode === "signin"
                  ? "Sign in to your strategy workspace."
                  : "Start building structured, testable strategies."}
              </p>

              {googleOffer !== "hidden" && (
                <div
                  data-testid="google-signin"
                  data-state={googleOffer}
                  aria-hidden={googleOffer === "checking" || undefined}
                  className={googleOffer === "checking" ? "invisible" : undefined}
                >
                  {/* Full width because Google's own branding guidelines are written
              around it, and "Continue with Google" beside its mark truncates in
              anything narrower than this column. */}
                  <div className="mt-7">
                    <Button
                      variant="outline"
                      size="lg"
                      className="w-full justify-center gap-3 border-outline-variant bg-surface-container-low text-[13.5px] font-semibold text-on-surface hover:bg-surface-container-high hover:text-on-surface"
                      onClick={() => provider("google")}
                      disabled={busy || googleOffer === "checking"}
                    >
                      {pending === "google" ? (
                        <Loader2 className="animate-spin" />
                      ) : (
                        <GoogleMark className="h-[18px] w-[18px]" />
                      )}
                      Continue with Google
                    </Button>
                  </div>

                  <div className="my-7 flex items-center gap-3">
                    <span className="h-px flex-1 bg-outline-variant" />
                    <span className="label-caps text-on-surface-variant">or</span>
                    <span className="h-px flex-1 bg-outline-variant" />
                  </div>
                </div>
              )}

              <form
                onSubmit={submit}
                // The Google block carries the top margin; without it the form takes it.
                className={`flex flex-col gap-4 ${googleOffer === "hidden" ? "mt-7" : ""}`}
              >
                <div className="flex flex-col gap-2">
                  <Label htmlFor="email">Email</Label>
                  <Input
                    id="email"
                    type="email"
                    autoComplete="email"
                    placeholder="you@example.com"
                    className="h-10"
                    value={email}
                    onChange={(e) => setEmail(e.target.value)}
                    disabled={busy}
                    required
                  />
                </div>

                <div className="flex flex-col gap-2">
                  <Label htmlFor="password">Password</Label>
                  <div className="relative">
                    <Input
                      id="password"
                      type={showPassword ? "text" : "password"}
                      // Distinguishing the two lets a password manager offer a saved
                      // login on one and a generated password on the other.
                      autoComplete={mode === "signin" ? "current-password" : "new-password"}
                      className="h-10 pr-10"
                      value={password}
                      onChange={(e) => setPassword(e.target.value)}
                      disabled={busy}
                      // Supabase's own floor, and only a constraint when setting one.
                      // Enforcing it on sign-in would reject a legitimate older
                      // password before the request was even made.
                      {...(mode === "signup" ? { minLength: 6 } : {})}
                      required
                    />
                    <button
                      type="button"
                      onClick={() => setShowPassword((shown) => !shown)}
                      className="absolute right-0 top-0 flex h-10 w-10 items-center justify-center rounded-r-md text-on-surface-variant transition-colors hover:text-on-surface focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                      aria-label={showPassword ? "Hide password" : "Show password"}
                      aria-pressed={showPassword}
                      tabIndex={-1}
                    >
                      {showPassword ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                    </button>
                  </div>
                  {mode === "signup" && (
                    <p className="text-xs text-on-surface-variant">At least 6 characters.</p>
                  )}
                </div>

                <Button type="submit" size="lg" disabled={busy} className="mt-1 w-full">
                  {pending === "email" ? (
                    <>
                      <Loader2 className="animate-spin" />
                      Please wait…
                    </>
                  ) : mode === "signin" ? (
                    "Sign in"
                  ) : (
                    "Create account"
                  )}
                </Button>
              </form>

              {/* A <Link> to the sibling route rather than a setState toggle, so the
                  URL stays the source of truth for which mode is on screen — the
                  same reason `mode` became a prop. Text and classes are the ones the
                  <button> here carried; only the mechanism changed. Two branches and
                  not one <Link to={…}> because the router types `to` against the
                  generated route tree, and a union of two literals there buys nothing
                  over stating both. */}
              <p className="mt-7 text-center text-[13px] text-on-surface-variant">
                {mode === "signin" ? "New to FortaFlow?" : "Already have an account?"}{" "}
                {mode === "signin" ? (
                  <Link to="/signup" className={inlineAction}>
                    Create an account
                  </Link>
                ) : (
                  <Link to="/login" className={inlineAction}>
                    Sign in
                  </Link>
                )}
              </p>
            </>
          )}

          <p className="mt-8 text-center text-[12px] leading-relaxed text-on-surface-variant lg:hidden">
            Research and journaling tool. Not financial advice.
          </p>
        </div>
      </section>
    </div>
  );
}
