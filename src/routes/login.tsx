import { createFileRoute } from "@tanstack/react-router";
import { AuthScreen } from "@/components/auth/AuthScreen";

/**
 * Sign-in. Formerly `/`, which is now the marketing landing page.
 *
 * The route contributes nothing but the mode and the head — the screen itself is
 * shared with `/signup`, because the two are one form with different copy, one
 * different `autoComplete` value and a different submit handler branch. Splitting
 * them into two components would have duplicated the OAuth button, the emailed-code
 * step and the cooldown logic for the sake of a boolean.
 */
export const Route = createFileRoute("/login")({
  head: () => ({
    meta: [
      { title: "Log in — FortaFlow" },
      {
        name: "description",
        content:
          "Sign in to your FortaFlow strategy workspace to build, backtest and journal your trading strategies.",
      },
      // Not search-result material: `/` is the canonical entry point and the only
      // page that should be competing for the brand query.
      { name: "robots", content: "noindex" },
    ],
  }),
  component: LoginPage,
});

function LoginPage() {
  return <AuthScreen initialMode="signin" />;
}
