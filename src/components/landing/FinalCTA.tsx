import type { LucideIcon } from "lucide-react";
import { ArrowRight, Linkedin, MessageCircle, Twitter } from "lucide-react";
import { Link } from "@tanstack/react-router";
import { Button } from "@/components/ui/button";
import { Section, SectionHeading, SOCIALS } from "./_shared";

/**
 * The closing band, and the target of the nav's "Community" link — hence `id="about"`.
 *
 * One panel, one heading, two buttons — the last thing on the page before the
 * footer, so it repeats the offer without adding a new argument. The brand accent is
 * a thin top border: enough to lift the panel off the section background, well short
 * of a hero.
 *
 * The community links used to be a full section of their own, three cards wide,
 * immediately above this one — two closing bands in a row, competing for the same
 * click. They are a footnote to the signup CTA, not a rival to it, so they sit below
 * it as one quiet row. No follower counts, no member counts, no "join N traders":
 * the community is early and the honest framing is that the build is happening in
 * the open, not that a crowd has already arrived.
 *
 * The supporting line promises knowledge, not returns. "Find out what your idea is
 * actually worth" is a claim about the test result, not about profit, and nothing
 * here suggests a strategy that backtests well will make money.
 */

/** lucide has no X or Discord brand glyph, so these stand in as the nearest neutral
 *  equivalents. Keyed by the `name` in `SOCIALS`, which carries no icons because the
 *  nav and footer that share it need none. */
const SOCIAL_ICON: Record<string, LucideIcon> = {
  LinkedIn: Linkedin,
  X: Twitter,
  Discord: MessageCircle,
};

export function FinalCTA({ tone }: { tone?: "base" | "alt" | undefined }) {
  return (
    <Section id="about" labelledBy="final-cta-title" {...(tone ? { tone } : {})}>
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

        <div className="mt-10 border-t border-outline-variant pt-6">
          <p className="text-sm text-on-surface-variant">
            FortaFlow is being built in the open. Follow along, or bring an idea to the early group.
          </p>
          <ul className="mt-2 flex flex-wrap items-center justify-center gap-x-2">
            {SOCIALS.map((social) => {
              // No `!` — an unmapped platform still renders as a working link with its
              // name, it just loses the glyph.
              const Icon = SOCIAL_ICON[social.name];
              return (
                <li key={social.name}>
                  <a
                    href={social.href}
                    target="_blank"
                    rel="noopener noreferrer"
                    aria-label={`FortaFlow on ${social.name} (opens in a new tab)`}
                    className="inline-flex min-h-11 items-center gap-2 rounded-lg px-3 text-sm font-medium text-on-surface underline decoration-outline underline-offset-4 transition-colors hover:decoration-on-surface focus-visible:ring-1 focus-visible:ring-ring focus-visible:outline-none"
                  >
                    {Icon ? <Icon aria-hidden className="h-4 w-4 shrink-0 text-primary" /> : null}
                    {social.name}
                  </a>
                </li>
              );
            })}
          </ul>
        </div>
      </div>
    </Section>
  );
}
