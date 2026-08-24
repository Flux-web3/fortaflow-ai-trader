import { ArrowRight } from "lucide-react";
import { Link } from "@tanstack/react-router";
import { Button } from "@/components/ui/button";
import { Section, SectionHeading } from "./_shared";

/**
 * The closing band.
 *
 * One panel, one heading, two buttons — the last thing on the page before the
 * footer, so it repeats the offer without adding a new argument. The brand accent is
 * a thin top border and a low-opacity wash: enough to lift the panel off the section
 * background, well short of a hero.
 *
 * The supporting line promises knowledge, not returns. "Find out what your idea is
 * actually worth" is a claim about the test result, not about profit, and nothing
 * here suggests a strategy that backtests well will make money.
 */
export function FinalCTA({ tone }: { tone?: "base" | "alt" | undefined }) {
  return (
    <Section labelledBy="final-cta-title" {...(tone ? { tone } : {})}>
      <div className="rounded-2xl border border-outline-variant border-t-primary/30 bg-surface-container-low px-6 py-14 text-center md:px-12 md:py-20">
        <SectionHeading
          id="final-cta-title"
          align="center"
          title="Stop guessing. Start testing."
          lead="Build a strategy, run it against historical data, and find out what your idea is actually worth — before it costs you anything to find out."
        />

        <div className="mt-10 flex flex-col gap-3 sm:flex-row sm:justify-center">
          <Button asChild size="lg">
            <Link to="/signup">
              Get Started with FortaFlow
              <ArrowRight aria-hidden className="ml-2 h-4 w-4" />
            </Link>
          </Button>
          <Button asChild variant="outline" size="lg">
            <Link to="/login">Log in</Link>
          </Button>
        </div>

        <p className="mt-6 text-xs text-on-surface-variant">
          Not financial advice · FortaFlow does not execute trades
        </p>
      </div>
    </Section>
  );
}
