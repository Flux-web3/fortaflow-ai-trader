import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { useEffect, useState } from "react";
import { Droplet, LineChart, Bot, ShieldCheck } from "lucide-react";
import { useAuth } from "@/lib/auth/AuthProvider";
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
  { icon: Bot, title: "Describe it in plain English", body: "Forta AI converts your idea into structured IF/AND/THEN logic." },
  { icon: LineChart, title: "Backtest before you risk", body: "Equity curves, R-distribution and session breakdowns on every run." },
  { icon: ShieldCheck, title: "Rule adherence scoring", body: "The journal grades how closely you traded your own strategy." },
];

function AuthPage() {
  const { signInWithEmail, signUpWithEmail, signInWithProvider, user, isLoading } = useAuth();
  const navigate = useNavigate();
  const [mode, setMode] = useState<"signin" | "signup">("signin");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [confirmEmail, setConfirmEmail] = useState<string | null>(null);

  useEffect(() => {
    if (!isLoading && user) {
      navigate({ to: user.onboarded ? "/dashboard" : "/onboarding", replace: true });
    }
  }, [user, isLoading, navigate]);

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    setBusy(true);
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
      setBusy(false);
    }
  }

  async function provider(kind: "google" | "apple") {
    setBusy(true);
    setConfirmEmail(null);
    try {
      // Redirects to the provider and returns to /dashboard already signed in,
      // so there is no account object to act on here.
      await signInWithProvider(kind);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Could not sign in");
      setBusy(false);
    }
  }

  return (
    <div className="grid min-h-screen lg:grid-cols-[1.1fr_1fr]">
      <section className="hidden flex-col justify-between border-r border-outline-variant bg-surface-container-low p-10 lg:flex">
        <div className="flex items-center gap-3">
          <span className="flex h-10 w-10 items-center justify-center rounded-full bg-primary">
            <Droplet className="h-5 w-5 text-on-primary" strokeWidth={2.4} />
          </span>
          <span className="font-display text-2xl font-bold text-primary">FortaFlow</span>
        </div>
        <div className="max-w-md">
          <h2 className="font-display text-4xl font-bold leading-tight text-on-surface">
            Trade the strategy you actually tested.
          </h2>
          <p className="mt-4 text-[15px] leading-relaxed text-on-surface-variant">
            FortaFlow turns trading ideas into structured, testable logic — then measures whether you
            followed it.
          </p>
          <ul className="mt-10 flex flex-col gap-6">
            {highlights.map(({ icon: Icon, title, body }) => (
              <li key={title} className="flex gap-4">
                <Icon className="mt-0.5 h-5 w-5 shrink-0 text-secondary" />
                <div className="min-w-0">
                  <p className="text-sm font-semibold text-on-surface">{title}</p>
                  <p className="text-[13px] text-on-surface-variant">{body}</p>
                </div>
              </li>
            ))}
          </ul>
        </div>
        <p className="text-[12px] text-on-surface-variant">
          Research and journaling tool. Not financial advice.
        </p>
      </section>

      <section className="flex items-center justify-center p-6">
        <div className="w-full max-w-sm">
          <div className="mb-8 flex items-center gap-3 lg:hidden">
            <span className="flex h-9 w-9 items-center justify-center rounded-full bg-primary">
              <Droplet className="h-4 w-4 text-on-primary" strokeWidth={2.4} />
            </span>
            <span className="font-display text-xl font-bold text-primary">FortaFlow</span>
          </div>

          <h1 className="font-display text-2xl font-bold text-on-surface">
            {mode === "signin" ? "Welcome back" : "Create your account"}
          </h1>
          <p className="mt-1 text-sm text-on-surface-variant">
            {mode === "signin"
              ? "Sign in to your strategy workspace."
              : "Start building structured, testable strategies."}
          </p>

          <div className="mt-6 grid grid-cols-2 gap-2">
            <Button variant="outline" onClick={() => provider("google")} disabled={busy}>
              Google
            </Button>
            <Button variant="outline" onClick={() => provider("apple")} disabled={busy}>
              Apple
            </Button>
          </div>

          <div className="my-6 flex items-center gap-3 text-[11px] uppercase tracking-wide text-on-surface-variant">
            <span className="h-px flex-1 bg-outline-variant" />
            or
            <span className="h-px flex-1 bg-outline-variant" />
          </div>

          <form onSubmit={submit} className="flex flex-col gap-4">
            {confirmEmail && (
              <div className="rounded-lg border border-primary/30 bg-primary/10 p-3">
                <p className="text-[13px] font-semibold text-on-surface">Confirm your email</p>
                <p className="mt-1 text-[13px] leading-relaxed text-on-surface-variant">
                  We sent a link to <span className="font-medium text-on-surface">{confirmEmail}</span>.
                  Click it, then sign in below.
                </p>
              </div>
            )}
            <div className="flex flex-col gap-2">
              <Label htmlFor="email">Email</Label>
              <Input
                id="email"
                type="email"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                required
              />
            </div>
            <div className="flex flex-col gap-2">
              <Label htmlFor="password">Password</Label>
              <Input
                id="password"
                type="password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                minLength={6}
                required
              />
            </div>
            <Button type="submit" disabled={busy} className="mt-2">
              {busy ? "Please wait…" : mode === "signin" ? "Sign in" : "Create account"}
            </Button>
          </form>

          <p className="mt-6 text-center text-[13px] text-on-surface-variant">
            {mode === "signin" ? "New to FortaFlow?" : "Already have an account?"}{" "}
            <button
              type="button"
              className="font-semibold text-primary hover:underline"
              onClick={() => setMode(mode === "signin" ? "signup" : "signin")}
            >
              {mode === "signin" ? "Create an account" : "Sign in"}
            </button>
          </p>
        </div>
      </section>
    </div>
  );
}
