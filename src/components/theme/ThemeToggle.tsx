import { Check, Monitor, Moon, Sun } from "lucide-react";

import { useTheme } from "@/lib/theme/context";
import type { ThemeChoice } from "@/lib/theme/ThemeProvider";
import { cn } from "@/lib/utils";

const CHOICES: { value: ThemeChoice; label: string; icon: typeof Sun }[] = [
  { value: "light", label: "Light", icon: Sun },
  { value: "dark", label: "Dark", icon: Moon },
  { value: "system", label: "System", icon: Monitor },
];

/**
 * Header control: flips between light and dark, and does not cycle through
 * "System".
 *
 * Three states behind one icon-only button gives no indication of where the next
 * press lands, so the press people actually want — "this is too bright, fix it" —
 * becomes a guess. Flipping to the opposite of what is currently on screen is
 * predictable from any starting point, including from "System", and the full
 * three-way choice is a few pixels away in Settings where there is room to say
 * what "System" follows.
 */
export function ThemeToggleButton({ className }: { className?: string }) {
  const { resolved, setChoice, ready } = useTheme();

  const next = resolved === "dark" ? "light" : "dark";
  const Icon = resolved === "dark" ? Sun : Moon;

  return (
    <button
      type="button"
      onClick={() => setChoice(next)}
      // Until the provider has read the cookie it is still reporting the server's
      // assumption, so the icon would be a coin flip. Disabling for that one tick
      // is honest about it and keeps a press from writing the wrong preference.
      disabled={!ready}
      aria-label={`Switch to ${next} theme`}
      title={`Switch to ${next} theme`}
      className={cn(
        "shrink-0 rounded-md text-on-surface-variant transition-colors hover:text-on-surface",
        "focus-visible:ring-1 focus-visible:ring-ring focus-visible:outline-none",
        "disabled:pointer-events-none disabled:opacity-50",
        className,
      )}
    >
      <Icon className="h-5 w-5" />
    </button>
  );
}

/**
 * Settings control: all three choices, labelled.
 *
 * Built as a radio group rather than reusing onboarding's `aria-pressed` chips.
 * Those are genuinely toggles — several can be on at once — whereas this is one
 * exclusive choice, which is what `role="radio"` and `aria-checked` describe. The
 * visual treatment is deliberately identical so it still reads as the same control
 * family; only the semantics differ, because the behaviour differs.
 */
export function ThemeChoiceChips() {
  const { choice, setChoice, ready } = useTheme();

  return (
    <div role="radiogroup" aria-label="Theme" className="grid grid-cols-3 gap-3">
      {CHOICES.map(({ value, label, icon: Icon }) => {
        const active = ready && choice === value;
        return (
          <button
            key={value}
            type="button"
            role="radio"
            aria-checked={active}
            onClick={() => setChoice(value)}
            className={cn(
              "flex items-center justify-between gap-2 rounded-lg border px-4 py-3 text-sm transition-colors",
              "focus-visible:ring-1 focus-visible:ring-ring focus-visible:outline-none",
              // These chips live inside a Panel on Settings, so the base surface is
              // one rung above it (0.195 -> 0.235). Unconditional, so the active
              // branch overrides it rather than deleting it.
              "bg-surface-container-high text-on-surface",
              active
                ? // Selection is the ramp, the weight and the brand border — never a
                  // purple label. bg-primary/10 over the old true-black canvas composited
                  // to almost nothing anyway, so the chip that was chosen looked the
                  // same as the two that weren't. container-highest rather than
                  // surface-raised because raised is the same 0.235 as container-high
                  // in dark mode, which would put the active chip back where it
                  // started.
                  "border-primary bg-surface-container-highest font-semibold"
                : "border-outline-variant hover:border-outline",
            )}
          >
            <span className="flex min-w-0 items-center gap-2">
              <Icon className="h-4 w-4 shrink-0" />
              <span className="truncate">{label}</span>
            </span>
            {active ? <Check className="h-4 w-4 shrink-0" /> : null}
          </button>
        );
      })}
    </div>
  );
}
