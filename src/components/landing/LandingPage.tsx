import { LandingNav } from "./LandingNav";
import { Hero } from "./Hero";
import { Problem } from "./Problem";
import { Workflow } from "./Workflow";
import { Capabilities } from "./Capabilities";
import { Methodology } from "./Methodology";
import { Roadmap } from "./Roadmap";
import { FinalCTA } from "./FinalCTA";
import { Footer } from "./Footer";

/**
 * The public landing page.
 *
 * The order is an argument: what FortaFlow is and what it looks like (Hero), why it exists
 * (Problem), how it works end to end (Workflow), everything it does today (Capabilities),
 * why its results can be trusted and where they can't (Methodology), what is next — kept
 * strictly after everything that exists, so shipped and planned never blur (Roadmap), then
 * one closing call to action.
 *
 * Seven content sections replace the previous ten. Removed or merged: CoreLoop, Showcase
 * and WhyFortaFlow (one story told three times — now Workflow); Features and Markets (now
 * Capabilities, which also lists the shipped capabilities the old page omitted); Trust (now
 * Methodology); FutureVision (now Roadmap, without the shipped features it wrongly listed
 * as unavailable). See docs/design-system.md, "Landing content audit".
 */
export function LandingPage() {
  return (
    <div className="min-h-screen bg-background font-sans text-on-surface">
      <a
        href="#main"
        className="sr-only z-[60] rounded-md bg-primary-container px-4 py-2 text-sm font-medium text-on-primary-container focus:not-sr-only focus:fixed focus:top-3 focus:left-3"
      >
        Skip to content
      </a>
      <LandingNav />
      <main id="main">
        <Hero />
        <Problem />
        <Workflow />
        <Capabilities />
        <Methodology />
        <Roadmap />
        <FinalCTA />
      </main>
      <Footer />
    </div>
  );
}
