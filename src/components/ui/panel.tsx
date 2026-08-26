import type { ReactNode } from "react";
import { cn } from "@/lib/utils";

/**
 * The product's standard surface.
 *
 * `min-w-0` is load-bearing. A Panel is almost always a grid or flex item, and such an
 * item's automatic minimum size is *content-based* — the track cannot resolve narrower
 * than its contents. Most Panels hold a chart, and a Recharts `ResponsiveContainer`
 * measures its parent and emits a fixed-width `<svg>`; that width then becomes the floor,
 * so the track can never shrink back. Because the repo's `minmax(0,…)` tracks are written
 * with breakpoint prefixes (`xl:grid-cols-2`), the protection is absent at exactly the
 * widths that need it, and the grid falls back to one implicit `auto` track on a phone.
 * `min-w-0` overrides the automatic minimum here so every Panel is free to shrink. It is
 * inert when a Panel is an ordinary block child, where `min-width: auto` already computes
 * to 0. Same reasoning `ChartFrame` records in `landing/Showcase.tsx`.
 */
export function Panel({
  children,
  className,
  padded = true,
}: {
  children: ReactNode;
  className?: string;
  padded?: boolean;
}) {
  return (
    <section
      className={cn(
        "min-w-0 rounded-lg border border-outline-variant bg-surface-container",
        padded && "p-5",
        className,
      )}
    >
      {children}
    </section>
  );
}

export function PanelHeader({
  title,
  action,
  subtitle,
  className,
}: {
  title: ReactNode;
  subtitle?: ReactNode;
  action?: ReactNode;
  className?: string;
}) {
  return (
    <header
      className={cn(
        "grid grid-cols-[minmax(0,1fr)_auto] items-center gap-3 border-b border-outline-variant pb-4",
        className,
      )}
    >
      <div className="min-w-0">
        <h3 className="truncate type-section-title text-on-surface">{title}</h3>
        {subtitle ? (
          <p className="mt-0.5 truncate type-meta text-on-surface-variant">{subtitle}</p>
        ) : null}
      </div>
      {action ? <div className="shrink-0">{action}</div> : null}
    </header>
  );
}

export function SectionLabel({ children, className }: { children: ReactNode; className?: string }) {
  return <span className={cn("label-caps text-on-surface-variant", className)}>{children}</span>;
}
