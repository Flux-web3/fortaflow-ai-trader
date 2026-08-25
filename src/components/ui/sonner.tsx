import { Toaster as Sonner } from "sonner";

type ToasterProps = React.ComponentProps<typeof Sonner>;

const Toaster = ({ ...props }: ToasterProps) => {
  return (
    <Sonner
      className="toaster group"
      toastOptions={{
        classNames: {
          // A toast is a floating layer, so it takes the popover surface and token
          // elevation, not the canvas colour plus a stock `shadow-lg`. `border-border`
          // keeps a 1px hairline rather than the shadow doing the separating.
          toast:
            "group toast group-[.toaster]:bg-popover group-[.toaster]:text-popover-foreground group-[.toaster]:border group-[.toaster]:border-border group-[.toaster]:shadow-[var(--shadow-elevation-2)]",
          description: "group-[.toast]:text-muted-foreground",
          actionButton: "group-[.toast]:bg-primary group-[.toast]:text-primary-foreground",
          // Cancel is the quiet action: a real surface step and normal body text,
          // so it reads as secondary without relying on a washed-out tint.
          cancelButton:
            "group-[.toast]:bg-surface-container-highest group-[.toast]:text-on-surface",
        },
      }}
      {...props}
    />
  );
};

export { Toaster };
