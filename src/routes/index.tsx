import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { useEffect, useState } from "react";
import { Bot, Eye, EyeOff, LineChart, Loader2, ShieldCheck } from "lucide-react";
import { useAuth } from "@/lib/auth/AuthProvider";
import { FortaFlowMark, FortaFlowWordmark } from "@/components/brand/FortaFlowLogo";
import { AppleMark, GoogleMark } from "@/components/brand/ProviderIcons";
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
type Pending = "google" | "apple" | "email" | null;

function AuthPage() {
  const { signInWithEmail, signUpWithEmail, signInWithProvider, user, isLoading } = useAuth();
  const navigate = useNavigate();
  const [mode, setMode] = useState<"signin" | "signup">("signin");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [pending, setPending] = useState<Pending>(null);
  const [confirmEmail, setConfirmEmail] = useState<string | null>(null);

  // One request at a time: a second sign-in racing the first can only produce a
  // confusing result, and an OAuth press is about to navigate away regardless.
  const busy = pending !== null;

  useEffect(() => {
    if (!isLoading && user) {
      navigate({ to: user.onboarded ? "/dashboard" : "/onboarding", replace: true });
    }
  }, [user, isLoading, navigate]);

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    setPending("email");
    setConfirmEmail(null);
    try {
      if (mode === "signin") {
        const account = await signInWithEmail(email, password);
        navigate({ to: account.onboarded ? "/dashboard" : "/onboarding" });
        return;
      }

      const result = await signUpWithEmail(email, password);
      if (result.status === "confirmation-required") {
        // The account exists but cannot sign in until the emailed link is
        // clicked, so there is nowhere to navigate to yet.
        setConfirmEmail(result.email);
        setMode("signin");
        setPassword("");
        return;
      }
      navigate({ to: result.user.onboarded ? "/dashboard" : "/onboarding" });
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Could not sign in");
    } finally {
      setPending(null);
    }
  }

  async function provider(kind: "google" | "apple") {
    setPending(kind);
    setConfirmEmail(null);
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

        <div className="relative flex items-center gap-3">
          <FortaFlowMark className="h-10 w-10" />
          <FortaFlowWordmark />
        </div>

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
          <div className="mb-9 flex items-center gap-3 lg:hidden">
            <FortaFlowMark className="h-9 w-9" />
            <FortaFlowWordmark className="text-xl" />
          </div>

          <h1 className="font-display text-[1.75rem] font-bold leading-tight tracking-tight text-on-surface">
            {mode === "signin" ? "Welcome back" : "Create your account"}
          </h1>
          <p className="mt-1.5 text-sm text-on-surface-variant">
            {mode === "signin"
              ? "Sign in to your strategy workspace."
              : "Start building structured, testable strategies."}
          </p>

          {/* Stacked rather than side by side: "Continue with Google" beside its
              mark does not fit half of this column without truncating, and both
              vendors' guidelines are written around a full-width button. */}
          <div className="mt-7 flex flex-col gap-2.5">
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
            <Button
              variant="outline"
              size="lg"
              className="w-full justify-center gap-3 border-outline-variant bg-surface-container-low text-[13.5px] font-semibold text-on-surface hover:bg-surface-container-high hover:text-on-surface"
              onClick={() => provider("apple")}
              disabled={busy}
            >
              {pending === "apple" ? (
                <Loader2 className="animate-spin" />
              ) : (
                <AppleMark className="h-[18px] w-[18px]" />
              )}
              Continue with Apple
            </Button>
          </div>

          <div className="my-7 flex items-center gap-3">
            <span className="h-px flex-1 bg-outline-variant" />
            <span className="label-caps text-on-surface-variant">or</span>
            <span className="h-px flex-1 bg-outline-variant" />
          </div>

          <form onSubmit={submit} className="flex flex-col gap-4">
            {confirmEmail && (
              <div
                role="status"
                className="rounded-lg border border-primary/30 bg-primary/10 p-3.5"
              >
                <p className="text-[13px] font-semibold text-on-surface">Confirm your email</p>
                <p className="mt-1 text-[13px] leading-relaxed text-on-surface-variant">
                  We sent a link to{" "}
                  <span className="font-medium text-on-surface">{confirmEmail}</span>. Click it,
                  then sign in below.
                </p>
              </div>
            )}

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
                setConfirmEmail(null);
              }}
            >
              {mode === "signin" ? "Create an account" : "Sign in"}
            </button>
          </p>

          <p className="mt-8 text-center text-[12px] leading-relaxed text-on-surface-variant lg:hidden">
            Research and journaling tool. Not financial advice.
          </p>
        </div>
      </section>
    </div>
  );
}
