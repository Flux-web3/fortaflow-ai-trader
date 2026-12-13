/**
 * The sign-up confirmation is a 6-digit code: the screen calls
 * verifyOtp({ email, token, type: "email" }), which Supabase documents as "Verify Signup
 * One-Time Password", and the code reaches the user only if the "confirmation" email
 * template carries {{ .Token }}. These three facts live in three files; this test keeps
 * them together so none can change alone.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

const read = (path: string) => readFileSync(new URL(`../../../${path}`, import.meta.url), "utf8");

describe("sign-up confirmation is one coherent OTP flow", () => {
  const template = read("supabase/templates/confirm_signup.html");
  const config = read("supabase/config.toml");
  const service = read("src/lib/services/authService.ts");

  test("the template carries the 6-digit code", () => {
    expect(template).toContain("{{ .Token }}");
  });

  test("the local stack sends that template for sign-up confirmation", () => {
    expect(config).toMatch(
      /\[auth\.email\.template\.confirmation\][^[]*content_path = "\.\/supabase\/templates\/confirm_signup\.html"/,
    );
  });

  test("the app verifies the code with type email, and resends with type signup", () => {
    expect(service).toMatch(/verifyOtp\(\{[^}]*type: "email"/);
    expect(service).toMatch(/resend\(\{ type: "signup"/);
  });
});
