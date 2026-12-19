import type { ReactNode } from "react";
import { Link, useRouterState } from "@tanstack/react-router";
import { ArrowLeft, Info, TriangleAlert, OctagonAlert } from "lucide-react";
import { cn } from "@/lib/utils";

/**
 * The layout vocabulary for analytical screens.
 *
 * `Panel` is a bordered box, and a page built only from Panels reads as a grid of
 * same-weight cards: everything is a container, so nothing is a hierarchy. These pieces
 * separate the jobs instead:
 *
 *   PageHeader     what this is, the facts that identify it, and what you can do to it
 *   SubNav         sibling views of one object (a run's result, Monte Carlo, stress)
 *   StatStrip      the handful of numbers a reader needs before anything else, ruled,
 *                  not boxed, so they read as one measurement row
 *   ReportSection  a titled region separated by whitespace and a hairline, not a card
 *   Frame          the one place a border earns its keep: around a chart or a table,
 *                  where the edge is the plot or grid boundary
 *   FactList       label/value pairs (assumptions, provenance, settings) as a dl
 *   Callout        a notice that changes how to read the page, with a severity rule
 *
 * None of them fetch or compute; they take already-formatted values, so a redesign of a
 * screen never moves a calculation.
 */

export function PageHeader({
  back,
  eyebrow,
  title,
  meta,
  actions,
  children,
  className,
}: {
  back?: { to: string; label: string; params?: Record<string, string> };
  eyebrow?: ReactNode;
  title: ReactNode;
  meta?: ReactNode;
  actions?: ReactNode;
  children?: ReactNode;
  className?: string;
}) {
  return (
    <header className={cn("flex flex-col gap-4", className)}>
      {back ? (
        <Link
          to={back.to}
          {...(back.params ? { params: back.params } : {})}
          className="inline-flex w-fit items-center gap-1.5 rounded-sm type-meta text-on-surface-variant transition-colors hover:text-on-surface focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <ArrowLeft className="h-3.5 w-3.5" aria-hidden="true" /> {back.label}
        </Link>
      ) : null}
      <div className="flex flex-col gap-4 lg:flex-row lg:items-end lg:justify-between">
        <div className="min-w-0">
          {eyebrow ? (
            <p className="label-caps mb-2 flex items-center gap-2 text-primary">{eyebrow}</p>
          ) : null}
          <h2 className="type-page-title text-balance text-on-surface">{title}</h2>
          {meta ? (
            <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 type-meta text-on-surface-variant">
              {meta}
            </div>
          ) : null}
        </div>
        {actions ? (
          <div className="flex shrink-0 flex-wrap items-center gap-2">{actions}</div>
        ) : null}
      </div>
      {children}
    </header>
  );
}

/** A dot-separated fact for PageHeader's meta row. */
export function MetaItem({ children, mono }: { children: ReactNode; mono?: boolean }) {
  return (
    <span
      className={cn(
        "inline-flex items-center gap-1.5 [&+&]:before:mr-1.5 [&+&]:before:text-outline [&+&]:before:content-['·']",
        mono && "data-mono",
      )}
    >
      {children}
    </span>
  );
}

/**
 * Route-level tabs for views of the same object. Links, not a tablist: each view is its
 * own URL, so it can be bookmarked, shared and opened in a new tab, and the browser's
 * back button walks between them. `aria-current="page"` carries the selection.
 */
export function SubNav({
  items,
  label,
}: {
  label: string;
  items: { to: string; params?: Record<string, string>; label: string; exact?: boolean }[];
}) {
  const pathname = useRouterState({ select: (s) => s.location.pathname });
  return (
    <nav aria-label={label} className="-mx-1 overflow-x-auto border-b border-outline-variant">
      <ul className="flex min-w-max gap-1 px-1">
        {items.map((item) => {
          const href = Object.entries(item.params ?? {}).reduce(
            (path, [k, v]) => path.replace(`$${k}`, v),
            item.to,
          );
          const active = item.exact ? pathname === href : pathname.startsWith(href);
          return (
            <li key={item.to}>
              <Link
                to={item.to}
                {...(item.params ? { params: item.params } : {})}
                aria-current={active ? "page" : undefined}
                className={cn(
                  "relative inline-flex h-10 items-center px-3 type-value transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                  active
                    ? "font-semibold text-on-surface after:absolute after:inset-x-3 after:-bottom-px after:h-0.5 after:rounded-full after:bg-primary"
                    : "text-on-surface-variant hover:text-on-surface",
                )}
              >
                {item.label}
              </Link>
            </li>
          );
        })}
      </ul>
    </nav>
  );
}

export type StatTone = "neutral" | "positive" | "negative" | "warning";
const statTone: Record<StatTone, string> = {
  neutral: "text-on-surface",
  positive: "text-success",
  negative: "text-destructive",
  warning: "text-warning",
};

export interface StatItem {
  label: string;
  value: ReactNode;
  tone?: StatTone;
  hint?: ReactNode;
}

/**
 * One measurement row. Cells are divided by hairlines (the grid's gap shows the frame's
 * outline colour through), so on a phone the strip wraps to two columns and keeps its
 * rules rather than collapsing into a stack of separate tiles.
 */
export function StatStrip({
  items,
  className,
  columns,
}: {
  items: StatItem[];
  className?: string;
  /** Desktop column count; defaults to the number of items. */
  columns?: number;
}) {
  const cols = columns ?? items.length;
  return (
    <dl
      className={cn(
        // An odd last cell spans the row on the two-column phone layout, so the frame
        // colour behind the grid never shows through as an empty tile.
        "grid grid-cols-2 gap-px overflow-hidden rounded-lg border border-outline-variant bg-outline-variant max-md:[&>div:last-child:nth-child(odd)]:col-span-2",
        cols >= 6 ? "md:grid-cols-3 xl:grid-cols-6" : "",
        cols === 5 ? "md:grid-cols-5" : "",
        cols === 4 ? "md:grid-cols-4" : "",
        cols === 3 ? "md:grid-cols-3" : "",
        className,
      )}
    >
      {items.map((item) => (
        <div
          key={item.label}
          className="flex min-w-0 flex-col gap-1.5 bg-surface-container-lowest px-4 py-3.5"
        >
          <dt className="label-caps truncate text-on-surface-variant">{item.label}</dt>
          <dd className={cn("truncate type-metric", statTone[item.tone ?? "neutral"])}>
            {item.value}
          </dd>
          {item.hint ? (
            <dd className="truncate type-meta text-on-surface-variant">{item.hint}</dd>
          ) : null}
        </div>
      ))}
    </dl>
  );
}

export function ReportSection({
  id,
  title,
  description,
  action,
  children,
  className,
  bare,
}: {
  id?: string;
  title: ReactNode;
  description?: ReactNode;
  action?: ReactNode;
  children: ReactNode;
  className?: string;
  /** Drop the top rule, for the first section under a header. */
  bare?: boolean;
}) {
  const headingId = id ? `${id}-title` : undefined;
  return (
    <section
      id={id}
      aria-labelledby={headingId}
      className={cn(
        "min-w-0 scroll-mt-20",
        !bare && "border-t border-outline-variant pt-6",
        className,
      )}
    >
      <div className="mb-4 flex flex-wrap items-end justify-between gap-x-4 gap-y-2">
        <div className="min-w-0">
          <h3 id={headingId} className="type-section-title text-on-surface">
            {title}
          </h3>
          {description ? (
            <p className="mt-1 max-w-3xl type-meta text-on-surface-variant">{description}</p>
          ) : null}
        </div>
        {action ? <div className="flex shrink-0 items-center gap-2">{action}</div> : null}
      </div>
      {children}
    </section>
  );
}

/**
 * A settings-style group: what it is and why it matters on the left, the controls on the
 * right. The description column carries the explanation a card header would otherwise
 * truncate, so the controls can sit in a plain card. Stacks below `lg`.
 */
export function SplitSection({
  id,
  title,
  description,
  children,
  className,
}: {
  id?: string;
  title: ReactNode;
  description?: ReactNode;
  children: ReactNode;
  className?: string;
}) {
  const headingId = id ? `${id}-title` : undefined;
  return (
    <section
      id={id}
      aria-labelledby={headingId}
      className={cn(
        "grid scroll-mt-20 gap-4 border-t border-outline-variant py-8 first:border-t-0 first:pt-0 lg:grid-cols-[minmax(0,300px)_minmax(0,1fr)] lg:gap-10",
        className,
      )}
    >
      <div className="min-w-0">
        <h3 id={headingId} className="type-section-title text-on-surface">
          {title}
        </h3>
        {description ? (
          <p className="mt-1.5 type-meta text-on-surface-variant">{description}</p>
        ) : null}
      </div>
      <div className="min-w-0">{children}</div>
    </section>
  );
}

/** A bordered plot or table boundary, with an optional caption bar. */
export function Frame({
  title,
  meta,
  action,
  children,
  className,
  bodyClassName,
}: {
  title?: ReactNode;
  meta?: ReactNode;
  action?: ReactNode;
  children: ReactNode;
  className?: string;
  bodyClassName?: string;
}) {
  return (
    <div
      className={cn(
        "min-w-0 overflow-hidden rounded-lg border border-outline-variant bg-surface-container-lowest",
        className,
      )}
    >
      {title || action ? (
        <div className="flex min-h-11 flex-wrap items-center justify-between gap-x-3 gap-y-1 border-b border-outline-variant px-4 py-2">
          <div className="flex min-w-0 flex-wrap items-baseline gap-x-2">
            {title ? (
              <span className="label-caps whitespace-nowrap text-on-surface">{title}</span>
            ) : null}
            {meta ? (
              <span className="min-w-0 type-meta text-on-surface-variant">{meta}</span>
            ) : null}
          </div>
          {action ? <div className="flex items-center gap-2">{action}</div> : null}
        </div>
      ) : null}
      <div className={cn("p-4", bodyClassName)}>{children}</div>
    </div>
  );
}

export interface Fact {
  label: ReactNode;
  value: ReactNode;
  tone?: StatTone;
  mono?: boolean;
}

/** Label/value pairs, one per ruled line; two columns from `md` when `split`. */
export function FactList({
  facts,
  split,
  className,
}: {
  facts: Fact[];
  split?: boolean;
  className?: string;
}) {
  return (
    <dl className={cn("grid grid-cols-1", split && "md:grid-cols-2 md:gap-x-8", className)}>
      {facts.map((f, i) => (
        <div
          key={i}
          className="flex items-baseline justify-between gap-4 border-b border-outline-variant/70 py-2.5"
        >
          <dt className="min-w-0 type-value text-on-surface-variant">{f.label}</dt>
          <dd
            className={cn(
              "shrink-0 text-right type-value tabular-nums",
              f.mono !== false && "data-mono",
              statTone[f.tone ?? "neutral"],
            )}
          >
            {f.value}
          </dd>
        </div>
      ))}
    </dl>
  );
}

const calloutTone = {
  info: { rule: "before:bg-primary", icon: Info, iconClass: "text-primary" },
  warning: { rule: "before:bg-warning", icon: TriangleAlert, iconClass: "text-warning" },
  danger: { rule: "before:bg-destructive", icon: OctagonAlert, iconClass: "text-destructive" },
} as const;

/**
 * A notice with a severity rule down its leading edge. The rule and the icon carry the
 * severity together with the title's wording, so it never rests on colour alone.
 */
export function Callout({
  tone = "info",
  title,
  children,
  action,
  className,
  role,
}: {
  tone?: keyof typeof calloutTone;
  title?: ReactNode;
  children?: ReactNode;
  action?: ReactNode;
  className?: string;
  role?: "status" | "alert";
}) {
  const t = calloutTone[tone];
  const Icon = t.icon;
  return (
    <div
      role={role}
      className={cn(
        "relative flex flex-col gap-3 overflow-hidden rounded-md bg-surface-container py-3 pl-5 pr-4 before:absolute before:inset-y-0 before:left-0 before:w-[3px] sm:flex-row sm:items-start",
        t.rule,
        className,
      )}
    >
      <Icon
        className={cn("mt-0.5 hidden h-4 w-4 shrink-0 sm:block", t.iconClass)}
        aria-hidden="true"
      />
      <div className="min-w-0 flex-1 type-value text-on-surface-variant">
        {title ? <p className="font-semibold text-on-surface">{title}</p> : null}
        {children ? <div className={cn(title && "mt-1")}>{children}</div> : null}
      </div>
      {action ? <div className="shrink-0">{action}</div> : null}
    </div>
  );
}

/** A centred empty or error state that does not pretend to be a card of content. */
export function EmptyState({
  icon,
  title,
  children,
  action,
  className,
}: {
  icon?: ReactNode;
  title: ReactNode;
  children?: ReactNode;
  action?: ReactNode;
  className?: string;
}) {
  return (
    <div
      className={cn(
        "flex flex-col items-center gap-3 rounded-lg border border-dashed border-outline-variant px-6 py-14 text-center",
        className,
      )}
    >
      {icon ? (
        <div className="flex h-10 w-10 items-center justify-center rounded-md bg-surface-container-high text-on-surface-variant">
          {icon}
        </div>
      ) : null}
      <h3 className="type-section-title text-on-surface">{title}</h3>
      {children ? (
        <div className="max-w-md type-value text-on-surface-variant">{children}</div>
      ) : null}
      {action ? <div className="mt-2 flex flex-wrap justify-center gap-2">{action}</div> : null}
    </div>
  );
}
