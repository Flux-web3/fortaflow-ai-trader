import type { LucideIcon } from "lucide-react";
import { Linkedin, MessageCircle, Twitter } from "lucide-react";
import { Section, SectionHeading, SOCIALS } from "./_shared";

/**
 * The community section, and the target of the nav's "Community" link — hence the
 * required `id="about"` anchor.
 *
 * There is deliberately no social proof here. No follower counts, no member counts,
 * no "join N traders": the community is early and the honest framing is that the
 * build is happening in the open, not that a crowd has already arrived. The three
 * cards say what each channel is actually for, which is the only claim we can make
 * without inventing numbers.
 */

/**
 * Per-platform presentation, keyed by the `name` in `SOCIALS`.
 *
 * `SOCIALS` carries only name and href because it is shared with the footer and the
 * nav, which need no icons. The icon and the one-line purpose are a presentation
 * concern belonging to this section, so they live here rather than widening the
 * shared constant.
 *
 * lucide has no X or Discord brand glyph, so `Twitter` and `MessageCircle` stand in
 * as the nearest neutral equivalents.
 */
const DETAIL: Record<string, { icon: LucideIcon; blurb: string }> = {
  LinkedIn: {
    icon: Linkedin,
    blurb: "Product updates and build notes.",
  },
  X: {
    icon: Twitter,
    blurb: "Short research notes and releases.",
  },
  Discord: {
    icon: MessageCircle,
    blurb: "Talk strategy with the early group.",
  },
};

export function CommunityCTA({ tone }: { tone?: "base" | "alt" | undefined }) {
  return (
    <Section id="about" labelledBy="community-title" {...(tone ? { tone } : {})}>
      <SectionHeading
        id="community-title"
        align="center"
        eyebrow="Community"
        title="Join the early FortaFlow community."
        lead="Follow the build as it happens, compare how you approach research with people doing the same work, and help decide what gets built next. It is early, and that is the point — the roadmap is still being shaped."
      />

      <ul className="mt-10 grid gap-4 sm:grid-cols-3">
        {SOCIALS.map((social) => {
          const detail = DETAIL[social.name];
          // No `!` — an unmapped platform still renders as a working link with its
          // name, it just loses the icon and the blurb.
          const Icon = detail?.icon;
          return (
            <li key={social.name}>
              <a
                href={social.href}
                target="_blank"
                rel="noopener noreferrer"
                aria-label={`FortaFlow on ${social.name} (opens in a new tab)`}
                className="flex h-full flex-col rounded-xl border border-outline-variant bg-surface-container-low p-5 transition-colors hover:bg-surface-container focus-visible:ring-1 focus-visible:ring-ring focus-visible:outline-none"
              >
                <span className="flex items-center gap-2.5">
                  {Icon ? <Icon aria-hidden className="h-5 w-5 shrink-0 text-primary" /> : null}
                  <span className="font-display text-base font-semibold text-on-surface">
                    {social.name}
                  </span>
                </span>
                {detail ? (
                  <span className="mt-2 text-sm leading-relaxed text-on-surface-variant">
                    {detail.blurb}
                  </span>
                ) : null}
              </a>
            </li>
          );
        })}
      </ul>
    </Section>
  );
}
