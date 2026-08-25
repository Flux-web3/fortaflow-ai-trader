import { cn } from "@/lib/utils";

function Skeleton({ className, ...props }: React.HTMLAttributes<HTMLDivElement>) {
  // `bg-primary/10` was a 10% brand violet: on a near-black canvas a /10 tint lifts
  // almost nothing, so the placeholder barely read, and what did read was tinted
  // violet — a loading block is not a branding surface. A real neutral surface step
  // gives a legible placeholder and keeps the palette calm.
  return (
    <div
      className={cn("animate-pulse rounded-md bg-surface-container-highest", className)}
      {...props}
    />
  );
}

export { Skeleton };
