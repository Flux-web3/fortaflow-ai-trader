import type { ReactNode } from "react";
import type { LucideIcon } from "lucide-react";
import { Linkedin, MessageCircle, Twitter } from "lucide-react";
import { Link } from "@tanstack/react-router";
import { FortaFlowLockup } from "@/components/brand/FortaFlowLogo";
import { AnchorLink, Container, NAV_SECTIONS, SOCIALS } from "./_shared";

/**
 * Site footer: brand, three link columns, the full risk statement and social links.
 *
 * The risk statement is complete here rather than shortened to "not financial advice",
 * because the footer is where a reader — or a regulator — looks for it. It says what
 * FortaFlow is, what it does not do, and where the risk sits.
 */

const YEAR = new Date().getUTCFullYear();

const SOCIAL_ICONS: Record<string, LucideIcon> = {
  LinkedIn: Linkedin,
  X: Twitter,
  Discord: MessageCircle,
};

const LINK_CLASS =
  "rounded-sm text-sm text-on-surface-variant transition-colors hover:text-on-surface focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none";

function FooterNav({ label, children }: { label: string; children: ReactNode }) {
  return (
    <nav aria-label={label}>
      <h2 className="label-caps mb-4 text-on-surface">{label}</h2>
      <ul className="space-y-2.5">{children}</ul>
    </nav>
  );
}

export function Footer() {
  return (
    <footer className="border-t border-outline-variant bg-surface-container-lowest">
      <Container className="py-14 md:py-16">
        <div className="grid gap-10 sm:grid-cols-3 lg:grid-cols-[minmax(0,2fr)_repeat(3,minmax(0,1fr))]">
          <div className="sm:col-span-3 lg:col-span-1">
            <FortaFlowLockup markClassName="h-7 w-7" wordmarkClassName="text-lg" />
            <p className="mt-4 max-w-xs text-sm leading-relaxed text-on-surface-variant">
              Trading strategy research and validation for crypto and forex.
            </p>
            <ul className="mt-6 flex gap-2" aria-label="FortaFlow on social media">
              {SOCIALS.map((social) => {
                const Icon = SOCIAL_ICONS[social.name];
                return (
                  <li key={social.name}>
                    <a
                      href={social.href}
                      target="_blank"
                      rel="noopener noreferrer"
                      aria-label={`FortaFlow on ${social.name} (opens in a new tab)`}
                      className="flex h-9 w-9 items-center justify-center rounded-lg border border-outline-variant text-on-surface-variant transition-colors hover:border-outline hover:text-on-surface focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
                    >
                      {Icon ? <Icon aria-hidden className="h-4 w-4" /> : social.name.slice(0, 1)}
                    </a>
                  </li>
                );
              })}
            </ul>
          </div>

          <FooterNav label="Product">
            {NAV_SECTIONS.map((section) => (
              <li key={section.id}>
                <AnchorLink to={section.id} className={LINK_CLASS}>
                  {section.label}
                </AnchorLink>
              </li>
            ))}
          </FooterNav>

          <FooterNav label="Account">
            <li>
              <Link to="/signup" className={LINK_CLASS}>
                Create account
              </Link>
            </li>
            <li>
              <Link to="/login" className={LINK_CLASS}>
                Log in
              </Link>
            </li>
          </FooterNav>

          <FooterNav label="Legal">
            <li>
              <Link to="/terms" className={LINK_CLASS}>
                Terms of Service
              </Link>
            </li>
            <li>
              <Link to="/privacy" className={LINK_CLASS}>
                Privacy Policy
              </Link>
            </li>
          </FooterNav>
        </div>

        <div className="mt-12 border-t border-outline-variant pt-8">
          <p className="max-w-4xl text-xs leading-relaxed text-on-surface-variant">
            <span className="font-semibold text-on-surface">Risk statement.</span> FortaFlow is
            research and journaling software for crypto and forex strategies. It is not a broker,
            exchange or investment adviser; it does not hold funds, place, modify or close orders,
            or provide financial, investment or tax advice. Backtests, stress tests and simulations
            are hypothetical, rely on modelled costs and fills, and do not predict future
            performance. Trading leveraged and crypto products carries a high risk of loss.
            Decisions you make, and their risk, remain your own.
          </p>
          <p className="mt-4 text-xs text-on-surface-variant">© {YEAR} FortaFlow</p>
        </div>
      </Container>
    </footer>
  );
}
