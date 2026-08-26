import { ArrowRight } from "lucide-react";
import { Link } from "@tanstack/react-router";
import { Button } from "@/components/ui/button";
import { Section, SectionHeading } from "./_shared";

/**
 * The closing band.
 *
 * One panel, one heading, two buttons — the last thing on the page before the
 * footer, so it repeats the offer without adding a new argument. The brand accent is
 * a thin top border: enough to lift the panel off the section background, well short
 * of a hero.
 *
 * The community links are deliberately NOT here. They used to be a full section of
 * their own immediately above this one — two closing bands competing for the same
 * click — and folding them in as a footnote only moved the competition inside the
 * panel, because the footer that renders directly below already lists the same three
 * accounts. The page was ending with LinkedIn/X/Discord twice within about a hundred
 * pixels. The footer is the conventional home for them and now the only one; the
 * "built in the open" framing moved there with them.
 *
 * The supporting line promises knowledge, not returns. "Find out what your idea is
 * actually worth" is a claim about the test result, not about profit, and nothing
 * here suggests a strategy that backtests well will make money.
 */
export function FinalCTA({ tone }: { tone?: "base" | "alt" | undefined }) {
  return (
    // No `id`. This band was the target of a nav link labelled "Community", which
    // announced a region whose heading is "Stop guessing. Start testing." — the nav's
    // own Get Started button is the honest route to signup, so both the link and the
    // anchor it needed are gone.
    <Section labelledBy="final-cta-title" {...(tone ? { tone } : {})}>
      {/* py-10/14 and not py-14/20: `Section` already contributes py-20 md:py-28, and
          the two stacked put 192px of dead space above the heading at desktop. */}
      <div className="rounded-xl border border-outline-variant border-t-primary/30 bg-surface-container-low px-6 py-10 text-center md:px-12 md:py-14">
        <SectionHeading
          id="final-cta-title"
          align="center"
          title="Stop guessing. Start testing."
          lead="Build a strategy, run it against historical data, and find out what your idea is actually worth — before it costs you anything to find out."
        />

        <div className="mt-10 flex flex-col gap-3 sm:flex-row sm:justify-center">
          <Button asChild size="lg" className="h-11">
            <Link to="/signup">
              Get Started with FortaFlow
              {/* No `ml-2` and no `h-4 w-4`: `Button` already supplies `gap-2` and
                  `[&_svg]:size-4`, so a margin here stacks on the gap and this arrow
                  sits at 16px while the identical one in the hero sits at 8px. */}
              <ArrowRight aria-hidden />
            </Link>
          </Button>
          <Button asChild variant="outline" size="lg" className="h-11">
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
