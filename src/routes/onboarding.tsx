import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { useState } from "react";
import { Check } from "lucide-react";
import { useAuth } from "@/lib/auth/AuthProvider";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

export const Route = createFileRoute("/onboarding")({
  head: () => ({
    meta: [
      { title: "Set up your workspace — FortaFlow" },
      {
        name: "description",
        content: "Tell FortaFlow what you trade so your analytics start relevant.",
      },
      { property: "og:title", content: "Set up your workspace — FortaFlow" },
      {
        property: "og:description",
        content: "Choose markets, style and risk to personalise FortaFlow.",
      },
    ],
  }),
  component: Onboarding,
});

const steps = [
  {
    key: "markets",
    title: "What do you trade?",
    subtitle: "Select every market you actively research.",
    options: ["Forex", "Crypto", "Indices", "Metals", "Equities", "Futures"],
    multi: true,
  },
  {
    key: "style",
    title: "How do you trade?",
    subtitle: "This sets your default timeframe and session filters.",
    options: ["Scalping", "Intraday", "Swing", "Position"],
    multi: false,
  },
  {
    key: "risk",
    title: "Default risk per trade",
    subtitle: "Used for position sizing in backtests and the journal.",
    options: ["0.5%", "1%", "1.5%", "2%"],
    multi: false,
  },
] as const;

function Onboarding() {
  const { completeOnboarding } = useAuth();
  const navigate = useNavigate();
  const [stepIndex, setStepIndex] = useState(0);
  const [answers, setAnswers] = useState<Record<string, string[]>>({});
  const step = steps[stepIndex]!;
  const selected = answers[step.key] ?? [];

  function toggle(option: string) {
    setAnswers((prev) => {
      const current = prev[step.key] ?? [];
      if (!step.multi) return { ...prev, [step.key]: [option] };
      return {
        ...prev,
        [step.key]: current.includes(option)
          ? current.filter((o) => o !== option)
          : [...current, option],
      };
    });
  }

  async function next() {
    if (stepIndex < steps.length - 1) {
      setStepIndex(stepIndex + 1);
      return;
    }
    await completeOnboarding();
    navigate({ to: "/dashboard", replace: true });
  }

  return (
    <div className="flex min-h-screen items-center justify-center bg-background p-6">
      <div className="w-full max-w-lg">
        <div className="mb-8 flex gap-2">
          {steps.map((s, i) => (
            <span
              key={s.key}
              className={cn(
                "h-1 flex-1 rounded-full",
                i <= stepIndex ? "bg-primary" : "bg-surface-container-high",
              )}
            />
          ))}
        </div>

        <p className="label-caps text-on-surface-variant">
          Step {stepIndex + 1} of {steps.length}
        </p>
        <h1 className="mt-2 font-display text-3xl font-bold text-on-surface">{step.title}</h1>
        <p className="mt-2 text-sm text-on-surface-variant">{step.subtitle}</p>

        <div className="mt-8 grid grid-cols-2 gap-3">
          {step.options.map((option) => {
            const active = selected.includes(option);
            return (
              <button
                key={option}
                type="button"
                onClick={() => toggle(option)}
                className={cn(
                  "flex items-center justify-between gap-2 rounded-lg border px-4 py-3 text-sm transition-colors",
                  active
                    ? "border-primary bg-primary/10 font-semibold text-primary"
                    : "border-outline-variant bg-surface-container text-on-surface hover:border-outline",
                )}
              >
                <span className="truncate">{option}</span>
                {active ? <Check className="h-4 w-4 shrink-0" /> : null}
              </button>
            );
          })}
        </div>

        <div className="mt-10 flex items-center justify-between gap-3">
          <Button
            variant="ghost"
            onClick={() => setStepIndex((i) => Math.max(0, i - 1))}
            disabled={stepIndex === 0}
          >
            Back
          </Button>
          <Button onClick={next} disabled={selected.length === 0}>
            {stepIndex === steps.length - 1 ? "Enter FortaFlow" : "Continue"}
          </Button>
        </div>
      </div>
    </div>
  );
}
