import { LandingNav } from "./LandingNav";
import { Hero } from "./Hero";
import { Problem } from "./Problem";
import { CoreLoop } from "./CoreLoop";
import { Features } from "./Features";
import { Markets } from "./Markets";
import { WhyFortaFlow } from "./WhyFortaFlow";
import { FutureVision } from "./FutureVision";
import { Trust } from "./Trust";
import { Showcase } from "./Showcase";
import { FinalCTA } from "./FinalCTA";
import { Footer } from "./Footer";

/**
 * The public marketing page.
 *
 * The order below is an argument, not a menu, and it is worth stating because it is
 * easy to break by moving one section: the page opens with the promise (Hero), names
 * the problem it is answering (Problem), shows the working cycle that answers it
 * (CoreLoop), then lists what exists today (Features, Markets) before saying why that
 * matters (WhyFortaFlow). Only *after* the present tense is fully established does
 * FutureVision talk about the roadmap — putting it earlier would blur the line between
 * what ships and what is planned, which is the one distinction the page most needs to
 * keep sharp. Trust then states the limits of a backtest before Showcase displays any
 * large result, so the caveats are read first rather than as a footnote. FinalCTA
 * closes, and carries the community links as a footnote to its signup CTA.
 *
 * Two sections were removed rather than restyled. A separate "How it works" restated
 * CoreLoop's five steps as four, with "Analyze" renamed "Research", so the reader met
 * the same sequence twice; CoreLoop now owns the `how` anchor. A separate community
 * section was a second closing band directly above FinalCTA, competing with it for the
 * same click; its links now sit under FinalCTA's CTA, which owns the `about` anchor.
 *
 * `tone` alternates the section background to give the page a rhythm. It is passed
 * from here rather than baked into each section so the order can change without every
 * component needing an edit — the sections themselves have no opinion about what
 * surrounds them. FinalCTA is deliberately left on the base tone despite following
 * another base section: it renders its own raised inner panel, which would vanish
 * against a matching `alt` background.
 */
export function LandingPage() {
  return (
    <div className="min-h-screen bg-background font-sans text-on-surface">
      <LandingNav />
      <main>
        <Hero />
        <Problem tone="alt" />
        <CoreLoop tone="base" />
        <Features tone="alt" />
        <Markets tone="base" />
        <WhyFortaFlow tone="alt" />
        <FutureVision tone="base" />
        <Trust tone="alt" />
        <Showcase tone="base" />
        <FinalCTA tone="base" />
      </main>
      <Footer />
    </div>
  );
}
