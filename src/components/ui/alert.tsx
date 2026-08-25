import * as React from "react";
import { cva, type VariantProps } from "class-variance-authority";

import { cn } from "@/lib/utils";

const alertVariants = cva(
  // Icon colour deliberately does NOT live here. When the base sets
  // `[&>svg]:text-foreground` and a variant sets `[&>svg]:text-destructive`, the two
  // have identical specificity and the outcome rests on twMerge stripping the base
  // and on Tailwind's utility ordering. Severity is half of a destructive alert's
  // non-colour signal (SC 1.4.1), so it should not depend on that. Each variant
  // states its own icon colour.
  "relative w-full rounded-lg border px-4 py-3 text-sm [&>svg+div]:translate-y-[-3px] [&>svg]:absolute [&>svg]:left-4 [&>svg]:top-4 [&>svg~*]:pl-7",
  {
    variants: {
      variant: {
        // `bg-transparent`, not `bg-background`: an alert is placed inside a card or
        // a panel far more often than on the canvas, and painting the canvas colour
        // punches a dark hole through its host. The border defines the alert.
        default: "bg-transparent text-foreground [&>svg]:text-on-surface-variant",
        destructive:
          "border-destructive bg-transparent text-destructive [&>svg]:text-destructive",
      },
    },
    defaultVariants: {
      variant: "default",
    },
  },
);

const Alert = React.forwardRef<
  HTMLDivElement,
  React.HTMLAttributes<HTMLDivElement> & VariantProps<typeof alertVariants>
>(({ className, variant, ...props }, ref) => (
  <div ref={ref} role="alert" className={cn(alertVariants({ variant }), className)} {...props} />
));
Alert.displayName = "Alert";

const AlertTitle = React.forwardRef<HTMLParagraphElement, React.HTMLAttributes<HTMLHeadingElement>>(
  ({ className, ...props }, ref) => (
    <h5
      ref={ref}
      className={cn("mb-1 font-medium leading-none tracking-tight", className)}
      {...props}
    />
  ),
);
AlertTitle.displayName = "AlertTitle";

const AlertDescription = React.forwardRef<
  HTMLParagraphElement,
  React.HTMLAttributes<HTMLParagraphElement>
>(({ className, ...props }, ref) => (
  <div ref={ref} className={cn("text-sm [&_p]:leading-relaxed", className)} {...props} />
));
AlertDescription.displayName = "AlertDescription";

export { Alert, AlertTitle, AlertDescription };
