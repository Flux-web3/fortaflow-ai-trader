import { createFileRoute } from "@tanstack/react-router";
import { AuthScreen } from "@/components/auth/AuthScreen";

/**
 * Sign-up. The destination of every "Get started" on the landing page, and of the
 * toggle at the foot of `/login`.
 *
 * A real route rather than `/login?mode=signup` because this is the URL the
 * marketing page, any future ad and any invite link will point at, and those want
 * something short and quotable that survives being pasted into a chat.
 */
export const Route = createFileRoute("/signup")({
  head: () => ({
    meta: [
      { title: "Create your account — FortaFlow" },
      {
        name: "description",
        content:
          "Create a FortaFlow account and start building structured, testable trading strategies you can backtest before risking anything.",
      },
      // Not search-result material: `/` is the canonical entry point and the only
      // page that should be competing for the brand query.
      { name: "robots", content: "noindex" },
    ],
  }),
  component: SignupPage,
});

function SignupPage() {
  return <AuthScreen initialMode="signup" />;
}
