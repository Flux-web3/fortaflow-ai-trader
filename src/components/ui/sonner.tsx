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
          // Some messages are several short paragraphs rather than one sentence — a
          // failed broker connection names the server, what to check and which server
          // names are recognised, and that is not readable as a run-on line. `pre-line`
          // keeps the newlines those messages already contain and changes nothing for
          // single-line ones, which is every other toast in the app.
          title: "group-[.toast]:whitespace-pre-line",
          description: "group-[.toast]:text-muted-foreground",
          actionButton:
            "group-[.toast]:bg-primary-container group-[.toast]:text-on-primary-container",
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
