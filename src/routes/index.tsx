import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { useEffect, useState } from "react";
import { Bot, Eye, EyeOff, LineChart, Loader2, MailCheck, ShieldCheck } from "lucide-react";
import { useAuth } from "@/lib/auth/AuthProvider";
import type { OAuthProvider } from "@/lib/services/authService";
import { TooSoonError, formatWait } from "@/lib/services/authService";
import { FortaFlowLockup } from "@/components/brand/FortaFlowLogo";
import { GoogleMark } from "@/components/brand/ProviderIcons";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { toast } from "sonner";

export const Route = createFileRoute("/")({
  head: () => ({
    meta: [
      { title: "FortaFlow — AI Trading Strategy Intelligence" },
      {
        name: "description",
        content:
          "Design structured trading strategies, backtest them, and get AI strategy intelligence across sessions, instruments and timeframes.",
      },
      { property: "og:title", content: "FortaFlow — AI Trading Strategy Intelligence" },
      {
        property: "og:description",
        content:
          "Build structured strategies, run backtests, journal trades and let Forta AI find your real edge.",
      },
    ],
  }),
  component: AuthPage,
});

const highlights = [
  {
    icon: Bot,
    title: "Describe it in plain English",
    body: "Forta AI converts your idea into structured IF/AND/THEN logic.",
  },
  {
    icon: LineChart,
    title: "Backtest before you risk",
    body: "Equity curves, R-distribution and session breakdowns on every run.",
  },
  {
    icon: ShieldCheck,
    title: "Rule adherence scoring",
    body: "The journal grades how closely you traded your own strategy.",
  },
];

/** Which request is in flight, so the button that was pressed is the one that spins. */
type Pending = OAuthProvider | "email" | "code" | "resend" | null;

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

function AuthPage() {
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
  const [mode, setMode] = useState<"signin" | "signup">("signin");
  const [step, setStep] = useState<Step>("credentials");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [code, setCode] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [pending, setPending] = useState<Pending>(null);
  const [cooldown, setCooldown] = useState(0);

  // One request at a time: a second sign-in racing the first can only produce a
  // confusing result, and an OAuth press is about to navigate away regardless.
  const busy = pending !== null;

  useEffect(() => {
    if (!isLoading && user) {
      navigate({ to: user.onboarded ? "/dashboard" : "/onboarding", replace: true });
    }
  }, [user, isLoading, navigate]);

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
        navigate({ to: account.onboarded ? "/dashboard" : "/onboarding" });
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
      navigate({ to: result.user.onboarded ? "/dashboard" : "/onboarding" });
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
      navigate({ to: account.onboarded ? "/dashboard" : "/onboarding" });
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
    setMode("signup");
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
      <section className="relative isolate hidden flex-col justify-between overflow-hidden border-r border-outline-variant bg-surface-container-low p-10 xl:p-14 lg:flex">
        {/* Two soft washes of the brand accents, to stop a full-height panel of flat
            surface colour reading as an unstyled block. Positioned off-canvas so
            only the falloff is visible. */}
        <div
          aria-hidden="true"
          className="pointer-events-none absolute -left-32 -top-40 h-96 w-96 rounded-full bg-primary opacity-[0.09] blur-3xl"
        />
        <div
          aria-hidden="true"
          className="pointer-events-none absolute -bottom-40 -right-24 h-80 w-80 rounded-full bg-secondary opacity-[0.07] blur-3xl"
        />

        <FortaFlowLockup className="relative" badge markClassName="h-12 w-12" />

        <div className="relative max-w-lg">
          <h2 className="font-display text-[2.6rem] font-bold leading-[1.08] tracking-tight text-on-surface">
            Trade the strategy you actually tested.
          </h2>
          <p className="mt-5 max-w-md text-[15px] leading-relaxed text-on-surface-variant">
            FortaFlow turns trading ideas into structured, testable logic — then measures whether
            you followed it.
          </p>
          <ul className="mt-11 flex flex-col gap-3">
            {highlights.map(({ icon: Icon, title, body }) => (
              <li
                key={title}
                className="flex items-start gap-4 rounded-xl border border-outline-variant/60 bg-surface-container/60 p-4"
              >
                <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-secondary/12 text-secondary">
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

        <p className="relative text-[12px] text-on-surface-variant">
          Research and journaling tool. Not financial advice.
        </p>
      </section>

      <section className="flex items-center justify-center p-6 py-12">
        <div className="w-full max-w-[22rem]">
          {/* The only brand on the page below lg, since the panel opposite is hidden, so
              it carries the name as well as the tile. */}
          <FortaFlowLockup
            className="mb-9 lg:hidden"
            badge
            markClassName="h-11 w-11"
            wordmarkClassName="text-xl"
          />

          {step === "code" ? (
            <>
              <h1 className="font-display text-[1.75rem] font-bold leading-tight tracking-tight text-on-surface">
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
                      className="font-semibold text-primary hover:underline focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:opacity-60"
                    >
                      {pending === "resend" ? "Sending…" : "Send a new code"}
                    </button>
                  </>
                )}
              </p>

              {/* The point of confirming, stated where it is relevant: from here
                  on, Google works for this address without a password. */}
              <div className="mt-7 flex items-start gap-3 rounded-lg border border-outline-variant/60 bg-surface-container/60 p-3.5">
                <MailCheck className="mt-0.5 h-4 w-4 shrink-0 text-secondary" />
                <p className="text-[12.5px] leading-relaxed text-on-surface-variant">
                  Once confirmed, you can sign in either way — this password, or{" "}
                  <span className="font-medium text-on-surface">Continue with Google</span> using
                  the same address. Both reach the same account.
                </p>
              </div>

              <p className="mt-7 text-center text-[13px] text-on-surface-variant">
                Wrong address?{" "}
                <button
                  type="button"
                  onClick={startOver}
                  disabled={busy}
                  className="font-semibold text-primary hover:underline focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:opacity-60"
                >
                  Start again
                </button>
              </p>
            </>
          ) : (
            <>
              <h1 className="font-display text-[1.75rem] font-bold leading-tight tracking-tight text-on-surface">
                {mode === "signin" ? "Welcome back" : "Create your account"}
              </h1>
              <p className="mt-1.5 text-sm text-on-surface-variant">
                {mode === "signin"
                  ? "Sign in to your strategy workspace."
                  : "Start building structured, testable strategies."}
              </p>

              {/* Full width because Google's own branding guidelines are written
              around it, and "Continue with Google" beside its mark truncates in
              anything narrower than this column. */}
              <div className="mt-7">
                <Button
                  variant="outline"
                  size="lg"
                  className="w-full justify-center gap-3 border-outline-variant bg-surface-container-low text-[13.5px] font-semibold text-on-surface hover:bg-surface-container-high hover:text-on-surface"
                  onClick={() => provider("google")}
                  disabled={busy}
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

              <form onSubmit={submit} className="flex flex-col gap-4">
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
                      className="absolute right-0 top-0 flex h-10 w-10 items-center justify-center rounded-r-md text-on-surface-variant transition-colors hover:text-on-surface focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                      aria-label={showPassword ? "Hide password" : "Show password"}
                      aria-pressed={showPassword}
                      tabIndex={-1}
                    >
                      {showPassword ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                    </button>
                  </div>
                  {mode === "signup" && (
                    <p className="text-[12px] text-on-surface-variant">At least 6 characters.</p>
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

              <p className="mt-7 text-center text-[13px] text-on-surface-variant">
                {mode === "signin" ? "New to FortaFlow?" : "Already have an account?"}{" "}
                <button
                  type="button"
                  className="font-semibold text-primary hover:underline focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                  onClick={() => {
                    setMode(mode === "signin" ? "signup" : "signin");
                  }}
                >
                  {mode === "signin" ? "Create an account" : "Sign in"}
                </button>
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
