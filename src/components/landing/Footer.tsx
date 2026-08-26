import type { ReactNode } from "react";
import type { LucideIcon } from "lucide-react";
import { Linkedin, MessageCircle, Twitter } from "lucide-react";
import { Link } from "@tanstack/react-router";
import { FortaFlowLockup } from "@/components/brand/FortaFlowLogo";
import { AnchorLink, SOCIALS } from "./_shared";

/**
 * The page footer.
 *
 * Every link here resolves: the in-page column points only at anchors that exist on
 * the finished page, and the legal column points at real routes. There is no Company
 * or Resources column — there are no About or Blog pages yet, and inventing them to
 * balance the grid would produce dead links. A "Company → Community" column did exist
 * and pointed at the signup band, which is not a community page; it is gone, and the
 * social row at the bottom of this footer is the only place those accounts are listed.
 */

/**
 * Read in UTC, not local time. Module scope alone does not make the two renders agree
 * — the server evaluates this in its own timezone and the browser in the visitor's, so
 * a local-time year can genuinely disagree for hours around New Year (a server on UTC
 * and a visitor on UTC+13 straddle it), which React reports as a hydration mismatch.
 * Pinning both sides to UTC narrows that to the instant the UTC year turns over.
 */
const YEAR = new Date().getUTCFullYear();

/** Icon per platform. lucide ships no X or Discord brand glyph; these are stand-ins. */
const SOCIAL_ICONS: Record<string, LucideIcon> = {
  LinkedIn: Linkedin,
  X: Twitter,
  Discord: MessageCircle,
};

const LINK_CLASS =
  "rounded-sm text-sm text-on-surface-variant transition-colors hover:text-on-surface";

/** One footer link column: a heading and its list, as a labelled nav landmark. */
function FooterNav({ label, children }: { label: string; children: ReactNode }) {
  return (
    <nav aria-label={label}>
      <h3 className="label-caps mb-3 text-on-surface-variant">{label}</h3>
      <ul className="space-y-2">{children}</ul>
    </nav>
  );
}

export function Footer() {
  return (
    <footer className="border-t border-outline-variant bg-surface-container-low px-5 py-14 md:px-8">
      <div className="mx-auto w-full max-w-6xl">
        {/* Four tracks, not five: the brand block spans two and there are two link
            columns, so 2+1+1 fills the row exactly. */}
        <div className="grid gap-10 md:grid-cols-2 lg:grid-cols-4">
          <div className="lg:col-span-2">
            <FortaFlowLockup markClassName="h-8 w-8" wordmarkClassName="text-xl" />
            {/* Written out here rather than via the lockup's `tagline` prop, which
                sets a different spelling and punctuation of the brand promise. */}
            <p className="label-caps mt-4 text-on-surface-variant">Analyze. Test. Evolve.</p>
            <p className="mt-3 max-w-sm text-sm leading-relaxed text-on-surface-variant">
              A research, backtesting and trade-journaling platform for crypto and forex strategies.
            </p>
            {/* Moved down from the closing CTA band, where it introduced a second copy
                of the social row a hundred pixels above this one. It belongs next to the
                links it is describing. No follower or member counts anywhere: the
                community is early, and the honest framing is that the build is happening
                in the open, not that a crowd has already arrived. */}
            <p className="mt-3 max-w-sm text-sm leading-relaxed text-on-surface-variant">
              FortaFlow is being built in the open. Follow along, or bring an idea to the early
              group.
            </p>
          </div>

          <FooterNav label="Product">
            <li>
              <AnchorLink to="features" className={LINK_CLASS}>
                Features
              </AnchorLink>
            </li>
            <li>
              <AnchorLink to="how" className={LINK_CLASS}>
                How it works
              </AnchorLink>
            </li>
            <li>
              <AnchorLink to="markets" className={LINK_CLASS}>
                Markets
              </AnchorLink>
            </li>
          </FooterNav>

          <FooterNav label="Legal">
            <li>
              <Link to="/privacy" className={LINK_CLASS}>
                Privacy
              </Link>
            </li>
            <li>
              <Link to="/terms" className={LINK_CLASS}>
                Terms
              </Link>
            </li>
          </FooterNav>
        </div>

        <div className="mt-12 flex flex-col gap-4 border-t border-outline-variant pt-6 sm:flex-row sm:items-center sm:justify-between">
          <div className="max-w-xl">
            <p className="text-xs text-on-surface-variant">© {YEAR} FortaFlow</p>
            <p className="mt-2 text-xs leading-relaxed text-on-surface-variant">
              <span className="text-on-surface">Not financial advice.</span> FortaFlow is a research
              and journaling tool. It does not execute trades and does not provide investment
              advice.
            </p>
          </div>

          <ul className="flex gap-2" aria-label="FortaFlow on social media">
            {SOCIALS.map((social) => {
              const Icon = SOCIAL_ICONS[social.name];
              return (
                <li key={social.name}>
                  <a
                    href={social.href}
                    target="_blank"
                    rel="noopener noreferrer"
                    aria-label={`FortaFlow on ${social.name} (opens in a new tab)`}
                    className="flex h-9 w-9 items-center justify-center rounded-lg border border-outline-variant text-on-surface-variant transition-colors hover:bg-surface-container hover:text-on-surface focus-visible:ring-1 focus-visible:ring-ring focus-visible:outline-none"
                  >
                    {Icon ? (
                      <Icon aria-hidden className="h-4 w-4" />
                    ) : (
                      // Unmapped platform: keep a usable target, name it visibly.
                      <span aria-hidden className="type-meta font-semibold">
                        {social.name.slice(0, 1)}
                      </span>
                    )}
                  </a>
                </li>
              );
            })}
          </ul>
        </div>
      </div>
    </footer>
  );
}
