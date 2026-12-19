import { cva } from "class-variance-authority";

/**
 * Button styles, in their own module so `button.tsx` exports only components (React Fast
 * Refresh) and so non-button elements — a link styled as a button, the alert dialog's
 * actions, pagination — can share the exact same variants.
 */
export const buttonVariants = cva(
  "inline-flex items-center justify-center gap-2 whitespace-nowrap rounded-md text-sm font-medium cursor-pointer transition-[color,background-color,border-color,box-shadow,transform] duration-150 active:translate-y-px focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background disabled:pointer-events-none disabled:opacity-50 disabled:cursor-not-allowed [&_svg]:pointer-events-none [&_svg]:size-4 [&_svg]:shrink-0",
  {
    variants: {
      variant: {
        // The solid action fill is --primary-container (Ledger Blue) with white text,
        // not --primary: the azure that reads as text on the dark canvas is too light
        // to carry white type at 4.5:1. The 1px inset highlight gives the fill an
        // edge on the near-black canvas without a drop shadow, which composites to
        // nothing there and reads as generic softness in light mode.
        default:
          "bg-primary-container text-on-primary-container shadow-[inset_0_1px_0_0_oklch(1_0_0/0.14)] hover:bg-primary-container/88",
        destructive: "bg-destructive text-destructive-foreground hover:bg-destructive/90",
        outline: "border border-input bg-transparent hover:bg-accent hover:text-accent-foreground",
        secondary: "bg-secondary text-secondary-foreground hover:bg-secondary/80",
        ghost: "hover:bg-accent hover:text-accent-foreground",
        // Neutral text with a permanent underline, so a link is never identified by
        // colour alone (SC 1.4.1) and inline links do not turn paragraphs blue.
        link: "text-on-surface underline underline-offset-4 hover:decoration-2",
      },
      size: {
        default: "h-9 px-4 py-2",
        sm: "h-8 rounded-md px-3 text-xs",
        lg: "h-10 rounded-md px-8",
        icon: "h-9 w-9",
      },
    },
    defaultVariants: {
      variant: "default",
      size: "default",
    },
  },
);
