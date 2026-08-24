import { useEffect, useRef, useState } from "react";

/**
 * Reveal-on-scroll, built so that content is *never* left invisible.
 *
 * The ordering here is deliberate and is the whole point of the hook:
 *
 * `shown` starts `true`, on the server and in the first client render alike. That
 * single initial value is what keeps this safe in three separate ways — the
 * server-rendered HTML shows finished content, a client with JS disabled or a
 * broken bundle keeps showing it, and hydration cannot mismatch on the className
 * because both renders agree. A hook that starts `false` gets all three wrong.
 *
 * Only after mount, inside the effect (the sole place `window` is touched), does
 * it opt *into* animating: bail out entirely for reduced motion or a missing
 * IntersectionObserver, and otherwise hide the element and wait for it to
 * intersect.
 *
 * Hiding after the first paint would normally flash — visible, then hidden, then
 * faded back in — so it only hides elements that are still below the fold, where
 * by definition the user cannot see the change. Anything already on screen when
 * the page loads simply stays visible and never animates, which is also the
 * behaviour you want for a hero.
 */
export function useReveal<T extends HTMLElement = HTMLDivElement>(rootMargin = "0px 0px -12% 0px") {
  const ref = useRef<T | null>(null);
  const [shown, setShown] = useState(true);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (typeof window === "undefined" || typeof IntersectionObserver === "undefined") return;

    // matchMedia is guarded rather than assumed: jsdom-based test environments
    // routinely ship without it, and throwing here would take the page down.
    const reduced = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;
    if (reduced) return;

    // Already on screen (or scrolled past) — leave it alone, see the note above.
    const rect = el.getBoundingClientRect();
    if (rect.top < window.innerHeight) return;

    setShown(false);

    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (!entry.isIntersecting) continue;
          setShown(true);
          observer.unobserve(entry.target);
        }
      },
      { rootMargin, threshold: 0.05 },
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, [rootMargin]);

  return { ref, shown };
}
