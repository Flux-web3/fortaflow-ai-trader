import { Link } from "@tanstack/react-router";
import { ArrowRight } from "lucide-react";
import { EquityCurveChart } from "@/components/charts";
import { Button } from "@/components/ui/button";
import { MetricCard } from "@/components/ui/metric-card";
import { cn } from "@/lib/utils";
import { AnchorLink, DemoCard } from "./_shared";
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
        <div className="grid gap-12 lg:grid-cols-2 lg:items-center lg:gap-16">
          {/* Copy first in the DOM so it stacks above the visual on narrow screens and
              reads first to a screen reader, regardless of the two-column layout. */}
          <div>
            <p className="label-caps mb-4 text-primary">Research · Backtest · Journal</p>

            <h1
              id="hero-title"
              className="font-display text-4xl font-bold tracking-tight text-balance text-on-surface md:text-6xl"
            >
              Analyze. <span className="text-primary">Test.</span> Evolve.
            </h1>

            <p className="mt-6 text-lg text-pretty text-on-surface-variant md:text-xl">
              Turn trading ideas into structured, testable logic — then let the data tell you what
              actually works.
            </p>

            <div className="mt-8 flex flex-col gap-3 sm:flex-row sm:items-center">
              <Button asChild size="lg">
                <Link to="/signup">
                  Get Started
                  <ArrowRight aria-hidden />
                </Link>
              </Button>
              <Button asChild variant="outline" size="lg">
                <AnchorLink to="product">Explore the product</AnchorLink>
              </Button>
            </div>

            <p className="mt-6 text-xs text-on-surface-variant">
              Not financial advice · Research &amp; journaling tool · No trade execution
            </p>
          </div>

          <div
            ref={ref}
            className={cn(
              "transition-all duration-700 ease-out",
              shown ? "translate-y-0 opacity-100" : "translate-y-4 opacity-0",
            )}
          >
            <DemoCard eyebrow="Backtest result" title="EMA pullback · BTC/USDT · 4H">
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
                      className="data-mono rounded-md border border-outline-variant bg-surface-container px-2.5 py-1 text-[11px] text-on-surface-variant"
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
