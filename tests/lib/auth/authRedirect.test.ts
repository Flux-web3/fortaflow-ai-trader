/**
 * The auth screen redirects a signed-in visitor at most once, and only while the router is
 * still on the auth screen (PR #30 Firefox CI: a late SIGNED_IN user update re-navigated
 * to /dashboard and aborted the visitor's next navigation).
 */
import { describe, expect, test } from "bun:test";
import { authScreenRedirect } from "../../../src/lib/auth/authRedirect";

const onboarded = { onboarded: true };

describe("authScreenRedirect", () => {
  test("a signed-in visitor on /login or /signup is sent on once", () => {
    expect(
      authScreenRedirect({
        pathname: "/login",
        isLoading: false,
        user: onboarded,
        alreadyRedirected: false,
      }),
    ).toBe("/dashboard");
    expect(
      authScreenRedirect({
        pathname: "/signup",
        isLoading: false,
        user: { onboarded: false },
        alreadyRedirected: false,
      }),
    ).toBe("/onboarding");
  });

  test("the late duplicate user update after sign-in does not redirect again", () => {
    // Sign-in already navigated (alreadyRedirected), and the router's pending location is
    // /dashboard while the next route loads; the SIGNED_IN listener then sets a new user.
    expect(
      authScreenRedirect({
        pathname: "/dashboard",
        isLoading: false,
        user: { ...onboarded },
        alreadyRedirected: true,
      }),
    ).toBeNull();
    expect(
      authScreenRedirect({
        pathname: "/login",
        isLoading: false,
        user: { ...onboarded },
        alreadyRedirected: true,
      }),
    ).toBeNull();
  });

  test("once the visitor has navigated elsewhere, nothing pulls them back", () => {
    expect(
      authScreenRedirect({
        pathname: "/strategies/new",
        isLoading: false,
        user: onboarded,
        alreadyRedirected: false,
      }),
    ).toBeNull();
  });

  test("no redirect while loading or signed out", () => {
    expect(
      authScreenRedirect({
        pathname: "/login",
        isLoading: true,
        user: onboarded,
        alreadyRedirected: false,
      }),
    ).toBeNull();
    expect(
      authScreenRedirect({
        pathname: "/login",
        isLoading: false,
        user: null,
        alreadyRedirected: false,
      }),
    ).toBeNull();
  });
});
