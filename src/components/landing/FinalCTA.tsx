import { Link } from "@tanstack/react-router";
import { ArrowRight } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useAuth } from "@/lib/auth/AuthProvider";
import { Container } from "./_shared";

/**
 * The closing call to action — the page's second and last CTA, after the reader has
 * seen the product, its method and its limits. A signed-in visitor is sent to their
 * dashboard instead of being asked to create an account they already have.
 */
export function FinalCTA() {
  const { user } = useAuth();

  return (
    <section
      aria-labelledby="final-cta-title"
      className="relative isolate overflow-hidden border-t border-outline-variant"
    >
      <div aria-hidden className="bg-hairline-grid absolute inset-0 -z-10 rotate-180" />
      <div aria-hidden className="bg-hero-glow absolute inset-0 -z-10 rotate-180" />
      <Container className="py-24 text-center md:py-32">
        <h2
          id="final-cta-title"
          className="mx-auto max-w-2xl font-display text-3xl font-semibold tracking-[-0.025em] text-balance text-on-surface md:text-[2.5rem] md:leading-[1.1]"
        >
          Find out what your strategy is worth — before the market tells you.
        </h2>
        <p className="mx-auto mt-5 max-w-xl text-base leading-relaxed text-pretty text-on-surface-variant md:text-lg">
          Define it, test it and stress it in one workspace. Start with a strategy you already
          trade.
        </p>
        <div className="mt-9 flex flex-col justify-center gap-3 sm:flex-row">
          {user ? (
            <Button asChild size="lg" className="h-11 px-6">
              <Link to="/dashboard">
                Open your dashboard
                <ArrowRight aria-hidden />
              </Link>
            </Button>
          ) : (
            <>
              <Button asChild size="lg" className="h-11 px-6">
                <Link to="/signup">
                  Create your account
                  <ArrowRight aria-hidden />
                </Link>
              </Button>
              <Button asChild variant="outline" size="lg" className="h-11 px-6">
                <Link to="/login">Log in</Link>
              </Button>
            </>
          )}
        </div>
      </Container>
    </section>
  );
}
