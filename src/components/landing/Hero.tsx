import { Link } from "@tanstack/react-router";
import { ArrowRight } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useAuth } from "@/lib/auth/AuthProvider";
import { AnchorLink, Container, Eyebrow } from "./_shared";
import { ProductPreview } from "./ProductPreview";

/**
 * The hero, and the page's only <h1>.
 *
 * Copy first, then the product — full width, below the fold line on most laptops' first
 * screen edge, so the visual is a real look at the app rather than a thumbnail squeezed
 * beside the headline. The headline states the job in six words; the lead says what the
 * product does, for whom, and the one thing it refuses to hide (assumptions). The fine
 * print under the CTAs states the three things FortaFlow is not, because a trading
 * product that leaves that ambiguous above the fold is making an implied claim.
 */
export function Hero() {
  const { user } = useAuth();

  return (
    <section aria-labelledby="hero-title" className="relative isolate overflow-hidden">
      <div aria-hidden className="bg-hairline-grid absolute inset-0 -z-10" />
      <div aria-hidden className="bg-hero-glow absolute inset-0 -z-10" />

      <Container className="pt-16 pb-20 md:pt-24 md:pb-28">
        <div className="animate-rise max-w-3xl">
          <Eyebrow className="mb-6">Strategy research &amp; validation</Eyebrow>

          <h1
            id="hero-title"
            className="font-display text-4xl leading-[1.05] font-semibold tracking-[-0.035em] text-balance text-on-surface sm:text-5xl lg:text-[3.5rem]"
          >
            Test the strategy <span className="text-primary">before you trust it.</span>
          </h1>

          <p className="mt-6 max-w-2xl text-lg leading-relaxed text-pretty text-on-surface-variant">
            FortaFlow turns a trading idea into explicit, versioned rules, backtests them on crypto
            and forex history with every cost and assumption stated, and shows you where the result
            holds up&nbsp;— and where it breaks.
          </p>

          <div className="mt-9 flex flex-col gap-3 sm:flex-row sm:items-center">
            {user ? (
              <Button asChild size="lg" className="h-11 px-6">
                <Link to="/dashboard">
                  Open your dashboard
                  <ArrowRight aria-hidden />
                </Link>
              </Button>
            ) : (
              <Button asChild size="lg" className="h-11 px-6">
                <Link to="/signup">
                  Create your account
                  <ArrowRight aria-hidden />
                </Link>
              </Button>
            )}
            <Button asChild variant="outline" size="lg" className="h-11 px-6">
              <AnchorLink to="workflow">See how it works</AnchorLink>
            </Button>
          </div>

          <p className="mt-6 text-xs text-on-surface-variant">
            Research software, not a broker. FortaFlow places no trades and gives no financial
            advice.
          </p>
        </div>

        <div className="animate-rise mt-14 min-w-0 md:mt-20" style={{ animationDelay: "120ms" }}>
          <ProductPreview />
        </div>
      </Container>
    </section>
  );
}
