import { Link } from "@tanstack/react-router";
import { ArrowRight } from "lucide-react";
import { EquityCurveChart } from "@/components/charts";
import { Button } from "@/components/ui/button";
import { MetricCard } from "@/components/ui/metric-card";
import { cn } from "@/lib/utils";
import { AnchorLink, DemoCard, Eyebrow } from "./_shared";
import { HERO_CONDITIONS, HERO_EQUITY, HERO_METRICS } from "./demo-data";
import { useReveal } from "./useReveal";

/**
 * The hero, and the page's only `<h1>`.
 *
 * It deliberately does *not* own the `#product` anchor. Two sections wanted it — this
 * one and `Showcase` — and only one element may carry an id, so it went to the section
 * that actually answers the question the link asks: "Product" in the top bar should
 * land on the recreated builder, research and results surfaces, not scroll the user
 * back to the top of the page they are already looking at. The secondary CTA below
 * therefore points at `#product` too, and both now resolve to `Showcase`.
 *
 * Every figure in the visual is fabricated for illustration; `DemoCard` renders the
 * Illustrative chip that says so, and the microline under the CTAs states the three
 * things FortaFlow is not: advice, a broker, or an execution venue.
 */
export function Hero() {
  const { ref, shown } = useReveal<HTMLDivElement>();

  return (
    <section
      aria-labelledby="hero-title"
      className="scroll-mt-20 bg-background px-5 pt-16 pb-20 md:px-8 md:pt-24 md:pb-28"
    >
      <div className="mx-auto w-full max-w-6xl">
        {/* `lg:items-start`, not `lg:items-center`. The demo card is 610px tall against the
            copy column's 267px — a ratio no amount of rewrapping closes, because the card's
            chart and 2x2 metric strip are both load-bearing. Centring split that 343px
            difference into 179px above the headline and 164px below it, and the half above
            landed directly under the logo in the spot the eye enters the page, leaving the
            two columns sharing no horizontal line at all: the copy's eyebrow sat 145px below
            the card's. Every other section on the page opens on one line. Top-aligning gives
            the hero the same property and moves the remaining space below finished text,
            where it reads as the section breathing rather than as a gap the layout forgot
            to fill. */}
        <div className="grid gap-12 lg:grid-cols-2 lg:items-start lg:gap-16">
          {/* Copy first in the DOM so it stacks above the visual on narrow screens and
              reads first to a screen reader, regardless of the two-column layout.
              `max-w-2xl` caps the measure while this column is full-width; it is lifted
              at lg, where the two-column grid is already doing the capping. */}
          <div className="max-w-2xl lg:max-w-none">
            <Eyebrow>Research · Backtest · Journal</Eyebrow>

            {/* Top rung of the landing type ladder documented in `_shared.tsx`:
                text-4xl / md:text-5xl. Not md:text-6xl — 60px is a poster, and at that
                size a three-word tagline stops being read and starts being looked at. */}
            <h1
              id="hero-title"
              className="font-display text-4xl font-bold tracking-tight text-balance text-on-surface md:text-5xl"
            >
              {/* Solid `text-on-surface`, no accented word. The tagline with "Test." in
                  brand purple is the *mark*, and it stays the mark in the logo and the
                  banners — but on the page it was the one coloured phrase in a design
                  whose whole premise is that colour is reserved and not decorative, so
                  it read as an inconsistency rather than a signature. The word order
                  carries the meaning without it.

                  It was never a clipped gradient either: `--brand-gradient-from`
                  (#5b008f) against the near-black canvas measures 1.76:1, which no
                  amount of tuning makes legible. */}
              Analyze. Test. Evolve.
            </h1>

            <p className="mt-6 text-lg text-pretty text-on-surface-variant md:text-xl">
              Turn trading ideas into structured, testable logic — then let the data tell you what
              actually works.
            </p>

            <div className="mt-8 flex flex-col gap-3 sm:flex-row sm:items-center">
              {/* h-11: `size="lg"` is 40px, and these are the page's primary targets. */}
              <Button asChild size="lg" className="h-11">
                <Link to="/signup">
                  Get Started
                  <ArrowRight aria-hidden />
                </Link>
              </Button>
              <Button asChild variant="outline" size="lg" className="h-11">
                <AnchorLink to="product">Explore the product</AnchorLink>
              </Button>
            </div>

            <p className="mt-6 text-xs text-on-surface-variant">
              Not financial advice · Research &amp; journaling tool · No trade execution
            </p>
          </div>

          {/* `min-w-0` is load-bearing, not defensive. This div is the grid item, and a grid
              item's automatic minimum size is *content-based* — the track can never resolve
              narrower than what it holds. The card below contains a Recharts
              `ResponsiveContainer`, which measures its parent and emits a fixed-width `<svg>`;
              that svg's width then becomes the floor, so the single implicit `auto` track at
              base width stuck at 359px and pushed the page 59px past a 320px viewport.
              `min-w-0` overrides the automatic minimum so the track is free to shrink.
              Same reasoning `ChartFrame` records in `Showcase.tsx`. */}
          <div
            ref={ref}
            className={cn(
              "min-w-0 transition-all duration-700 ease-out",
              shown ? "translate-y-0 opacity-100" : "translate-y-4 opacity-0",
            )}
          >
            <DemoCard
              eyebrow="Backtest result"
              title="EMA pullback · BTC/USDT · 4H"
              // The long form, and only here. This is the first product visual a visitor
              // meets, it sits in the opening viewport beside the headline, and it shows
              // the most persuasive numbers on the page with the least context around
              // them — so this is the one chip that should spell out "demo data" rather
              // than rely on the reader unpacking "Illustrative". Every other DemoCard
              // keeps the default: one card earning the extra two words is the point,
              // and all of them doing it would just be noise.
              chipLabel="Illustrative demo data"
            >
              <EquityCurveChart data={HERO_EQUITY} height={220} />

              {/* Two columns at every width: the card is half the grid on large screens,
                  so a four-across strip would crush each value to a few characters. */}
              <div className="mt-4 grid grid-cols-2 gap-3">
                {HERO_METRICS.map((metric) => (
                  <MetricCard
                    key={metric.label}
                    label={metric.label}
                    value={metric.value}
                    tone={metric.tone}
                    {...(metric.hint ? { hint: metric.hint } : {})}
                  />
                ))}
              </div>

              <div className="mt-4">
                <p className="label-caps mb-2 text-on-surface-variant">Entry conditions</p>
                <div className="flex flex-wrap gap-2">
                  {HERO_CONDITIONS.map((condition) => (
                    <span
                      key={condition}
                      // -high, not -container: these sit *inside* a DemoCard, which is
                      // itself painted surface-container in both schemes, so a matching
                      // fill left the chip as a bare outline. text-xs rather than an
                      // off-scale text-[11px] — the ladder's smallest prose rung is
                      // 12px, and one pixel below it bought nothing but a new step.
                      className="data-mono rounded-md border border-outline-variant bg-surface-container-high px-2.5 py-1 text-xs text-on-surface-variant"
                    >
                      {condition}
                    </span>
                  ))}
                </div>
              </div>
            </DemoCard>
          </div>
        </div>
      </div>
    </section>
  );
}
