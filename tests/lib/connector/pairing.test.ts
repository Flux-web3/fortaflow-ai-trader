/**
 * The test `src/lib/connector/pairing.ts:26` names.
 *
 * That module's doc comment promises this file exists and says what it is for: "so
 * `tests/lib/connector/pairing.test.ts` can pin the two halves together: the server is free
 * to widen the code, but a wider code silently overflowing a fixed-width panel is the sort
 * of break no typecheck sees." It did not exist. This is it, and the two halves are:
 *
 *   1. the constants the client duplicates from the server, held against their originals,
 *   2. `pairingRemainingMs` / `pairingLive`, the clock arithmetic, which is the part of the
 *      pairing panel that can be wrong while looking entirely plausible.
 *
 * WHY A DUPLICATED CONSTANT NEEDS A TEST RATHER THAN A SHARED IMPORT
 *
 * Because the import is not available in either direction, and the reason is a deployment
 * boundary rather than a missing barrel file. `supabase/functions/integrations/repo/connector.ts`
 * is Deno code that runs inside an Edge Function; the browser bundle cannot import from
 * `supabase/functions/` — that tree is not part of the Vite graph, and pulling one module in
 * would drag a server-side dependency chain into client JavaScript, which is exactly how a
 * service-role-shaped thing ends up shipped to a browser. And the server cannot import from
 * `src/lib/` either: Edge Functions are deployed from `supabase/functions/` alone, so an
 * import reaching up into the app source would resolve locally and then fail on deploy.
 *
 * So the number genuinely has to be written twice. What makes that safe is not discipline —
 * discipline is what fails eight months later when somebody changes the server and has no
 * reason to suspect a browser constant mirrors it — it is a test that fails loudly the
 * moment the two copies disagree. This file is only reachable from `bun test`, which is the
 * one place that can load both sides at once: `tsconfig.tests.json` type-checks the app and
 * the functions together, and `repo/connector.ts` imports nothing but types
 * (`./port.ts`, `../sync/ports.ts`), so it loads under Bun with no Deno globals involved.
 *
 * WHAT THIS FILE CANNOT PIN
 *
 * The server's `CODE_LENGTH` directly. It is `const CODE_LENGTH = 12` at
 * `repo/connector.ts:95` and is module-private — not exported, so not importable, and not
 * this file's to change. The pin goes through `PAIRING_CODE_BITS` instead, which *is*
 * exported and which `repo/connector.ts:97` says is exported for precisely this purpose:
 * "60 bits, stated so a test can assert the length and the alphabet did not drift."
 *
 * That is a real guard rather than a restatement, because widening the code means raising
 * the bit count — the two are the same fact — and raising the bit count breaks the assertion
 * below. But it is a two-hop guard and worth saying so: a change to `CODE_LENGTH` that left
 * `PAIRING_CODE_BITS` at 60 would leave the server's own doc comments self-contradictory and
 * would slide past this test.
 *
 * That last hop is closed elsewhere, and without exporting anything.
 * `tests/security/connector-pairing.test.ts` calls `generatePairingCode()` two hundred times
 * and requires every result to match `/^[0-9ABCDEFGHJKMNPQRSTVWXYZ]{12}$/`, which pins the
 * private constant by its output instead of by its name. Read the two together: this file
 * says the client and the server agree on the number, that one says the server's number is
 * twelve.
 *
 * IMPORTS ARE RELATIVE, WITH EXPLICIT `.ts`
 *
 * No `@/…` here. `tests/support/index.ts:13-23` has the detail: Bun resolves `paths` from
 * the root `tsconfig.json` rather than from `tsconfig.tests.json`, so an alias would
 * type-check and then fail at runtime with "Cannot find module".
 */

import { describe, expect, test } from "bun:test";

import {
  PAIRING_CODE_LENGTH,
  PAIRING_TTL_MS,
  pairingLive,
  pairingRemainingMs,
} from "../../../src/lib/connector/pairing.ts";
import {
  PAIRING_CODE_BITS,
  PAIRING_CODE_TTL_MS,
} from "../../../supabase/functions/integrations/repo/connector.ts";

/* ------------------------------------------------------------------ */
/* Half 1: the constants duplicated across the function boundary       */
/* ------------------------------------------------------------------ */

/**
 * Bits carried by one symbol of the code.
 *
 * `repo/connector.ts:62` draws every symbol from `CODE_ALPHABET`, which is Crockford's
 * base32 — the ten digits plus the uppercase letters minus I, L, O and U:
 *
 *     "0123456789ABCDEFGHJKMNPQRSTVWXYZ"
 *
 * Ten digits and twenty-two letters is exactly 32 symbols, and the draw is uniform over all
 * of them (`% CODE_ALPHABET.length` is unbiased because 256 is an exact multiple of 32,
 * which `repo/connector.ts:118` states outright). A uniform draw from 32 possibilities
 * carries log2(32) = 5 bits, so a code of N symbols carries 5N bits and a bit budget of B
 * bits is a code of B / 5 symbols. That is the whole relationship: 12 symbols, 60 bits.
 *
 * Written as a named constant rather than inlined because a bare `expect(12).toBe(60 / 5)`
 * tells a reader nothing about where the 5 came from, and a reader who cannot reconstruct
 * the arithmetic cannot tell a broken assertion from a stale one.
 */
const BITS_PER_SYMBOL = 5;

describe("the constants the browser duplicates from the server", () => {
  test("PAIRING_TTL_MS is the server's PAIRING_CODE_TTL_MS", () => {
    // Drift in either direction is a lie told to a trader about a credential. Too long, and
    // the panel runs a countdown on a code the server has already discarded and will refuse
    // — the trader types twelve correct characters and is told they are invalid. Too short,
    // and the panel retires a code that still works, mid-setup, for no reason.
    expect(PAIRING_TTL_MS).toBe(PAIRING_CODE_TTL_MS);
  });

  test("PAIRING_CODE_LENGTH is the server's bit budget at five bits per symbol", () => {
    // A bit budget that is not a whole number of symbols means the alphabet changed and this
    // arithmetic no longer describes the code. Checked first so that case reads as its own
    // failure rather than surfacing as a confusing off-by-a-fraction below.
    expect(PAIRING_CODE_BITS % BITS_PER_SYMBOL).toBe(0);

    // 60 bits / 5 bits per symbol = 12 symbols, which is `CODE_LENGTH` at
    // `repo/connector.ts:95` and `PAIRING_CODE_LENGTH` in the client. The client constant
    // exists because the panel reserves horizontal room for the code; a server that widens
    // the code to 16 symbols raises the bit budget to 80, fails this line, and so cannot
    // reach production without somebody looking at the panel that has to display it.
    expect(PAIRING_CODE_LENGTH).toBe(PAIRING_CODE_BITS / BITS_PER_SYMBOL);
  });
});

/* ------------------------------------------------------------------ */
/* Half 2: the clock arithmetic                                        */
/* ------------------------------------------------------------------ */

/**
 * A fixed instant, and every number below is expressed against it.
 *
 * 1_700_000_000_000 ms is 2023-11-14T22:13:20.000Z. Nothing here calls `Date.now()`: the
 * function under test takes both of its clock readings as arguments precisely so a test does
 * not have to, and an expectation that depended on wall-clock time would be a flaky test
 * sitting in the middle of the suite that guards a countdown.
 */
const MINT = 1_700_000_000_000;

/** `MINT + PAIRING_TTL_MS`, i.e. 1_700_000_600_000. The server's honest deadline. */
const EXPIRES_AT = "2023-11-14T22:23:20.000Z";

describe("pairingRemainingMs", () => {
  test("returns the straightforward figure when the two clocks agree", () => {
    // One minute after the mint, on a browser whose clock matches the server's. Both bounds
    // independently say nine minutes, which is what makes this the baseline: any later case
    // that disagrees with 540_000 is disagreeing because of skew and nothing else.
    const remaining = pairingRemainingMs({
      expiresAt: EXPIRES_AT,
      receivedAtMs: MINT,
      nowMs: MINT + 60_000,
    });

    expect(remaining).toBe(540_000);
  });

  test("caps the answer by elapsed time when the browser clock runs behind the server's", () => {
    // THE FAILURE THE WHOLE DESIGN EXISTS TO PREVENT.
    //
    // The browser is five minutes slow. Eight real minutes have passed since the mint, so
    // two minutes remain. But the deadline is a server instant and `nowMs` is a slow browser
    // instant, so subtracting one from the other reports seven minutes — telling someone
    // they have time left on a code the server discarded.
    //
    // The second bound does not involve the server's clock at all. `receivedAtMs` and
    // `nowMs` are two readings of the *same* slow clock, so their difference is the real
    // elapsed time however wrong that clock is in absolute terms: 480_000. TTL minus that is
    // 120_000, and the minimum of the two bounds is what the function returns.
    const remaining = pairingRemainingMs({
      expiresAt: EXPIRES_AT,
      receivedAtMs: MINT - 300_000,
      nowMs: MINT + 480_000 - 300_000,
    });

    expect(remaining).toBe(120_000);

    // Stated separately because it is the property, not the arithmetic: the elapsed bound is
    // a ceiling, and the function may never report more than it allows. 420_000 is what the
    // deadline alone would have claimed.
    expect(remaining).toBeLessThan(420_000);
  });

  test("lets the deadline govern when the browser clock runs ahead, understating on purpose", () => {
    // The browser is five minutes fast. Two real minutes have passed, so eight minutes
    // remain and the elapsed bound says so. The deadline, read against a fast clock, says
    // three. The minimum takes three: the trader is told they have less time than they do.
    //
    // That is the deliberately-safe direction and not a bug to be fixed. A trader who
    // hurries against an understated countdown still pairs successfully; the code is live
    // for longer than the panel admits. Wrong in the other direction the code is simply
    // gone, and the error surfaces as "invalid code" with no explanation.
    const remaining = pairingRemainingMs({
      expiresAt: EXPIRES_AT,
      receivedAtMs: MINT + 300_000,
      nowMs: MINT + 120_000 + 300_000,
    });

    expect(remaining).toBe(180_000);
    expect(remaining).toBeLessThan(480_000);
  });

  test("a clock moved backwards after receipt cannot add time to the ceiling", () => {
    // `receivedAtMs` sits in the future: the machine picked up an NTP correction, or the user
    // changed the system clock, at some point after the mint response landed. So
    // `nowMs - receivedAtMs` is -500_000, and the `Math.max(0, …)` clamp at
    // `src/lib/connector/pairing.ts:86` is the only thing standing between that negative and
    // the subtraction on the next line, where `600_000 - (-500_000)` would come out as
    // 1_100_000 — over eighteen minutes of remaining life on a code that lives for ten.
    //
    // The deadline is deliberately far away here (twenty-five minutes out, a server clock
    // well ahead of this browser's) so that the elapsed bound is the one that governs. With
    // a nearer deadline the minimum would mask the clamp and the test would pass whether the
    // clamp were there or not.
    const remaining = pairingRemainingMs({
      expiresAt: "2023-11-14T22:38:20.000Z",
      receivedAtMs: MINT + 500_000,
      nowMs: MINT,
    });

    expect(remaining).toBe(PAIRING_TTL_MS);

    // The invariant behind the specific number: a full TTL is the most a freshly minted code
    // can ever have, so no combination of clock readings may exceed it.
    expect(remaining).toBeLessThanOrEqual(PAIRING_TTL_MS);
  });

  test("falls back to the elapsed bound when expiresAt cannot be parsed", () => {
    // `Date.parse` returns NaN, and NaN in a comparison would make every bound false and the
    // minimum meaningless. The function checks for it and drops to the elapsed bound.
    //
    // The answer must be positive, and zero would be the wrong answer even though it is the
    // superficially cautious one. A malformed timestamp is a reason to distrust that one
    // field, not evidence about the code: the code was minted, the browser watched it arrive,
    // and it has been one minute. Returning zero would retire a working credential and put
    // the trader in a mint-retry loop, where the next response is likely malformed in exactly
    // the same way.
    const remaining = pairingRemainingMs({
      expiresAt: "not a date",
      receivedAtMs: MINT,
      nowMs: MINT + 60_000,
    });

    expect(remaining).toBeGreaterThan(0);
    expect(remaining).toBe(540_000);

    // And the panel keeps showing the code, which is the point of the fallback.
    expect(pairingLive({ expiresAt: "not a date", receivedAtMs: MINT, nowMs: MINT + 60_000 })).toBe(
      true,
    );
  });

  test("clamps to exactly zero rather than going negative when both bounds are spent", () => {
    // Sixteen minutes and forty seconds after a ten-minute mint. Both bounds are -400_000,
    // so there is no minimum to hide behind — only the outer clamp. A negative would reach
    // the panel's countdown formatter and render as a growing negative timer, which reads as
    // a bug rather than as an expired code.
    const remaining = pairingRemainingMs({
      expiresAt: EXPIRES_AT,
      receivedAtMs: MINT,
      nowMs: MINT + 1_000_000,
    });

    expect(remaining).toBe(0);
    expect(remaining).toBeGreaterThanOrEqual(0);
  });

  test("honours a deadline the server brought forward, even with time left on the TTL", () => {
    // The other direction of the minimum, and the reason elapsed-time-only would not do. One
    // minute in, the elapsed bound says nine minutes remain — but `expiresAt` is already in
    // the past, because the server shortened the lifetime or invalidated this code by minting
    // another for the same connection. The deadline wins and the code is gone.
    const remaining = pairingRemainingMs({
      expiresAt: "2023-11-14T22:13:20.000Z",
      receivedAtMs: MINT,
      nowMs: MINT + 60_000,
    });

    expect(remaining).toBe(0);
  });
});

describe("pairingLive", () => {
  test("zero remaining is not live", () => {
    // The boundary in the direction that matters: `> 0` and not `>= 0`. A code with nothing
    // left must not be offered, and an off-by-one here would leave an expired code on screen
    // indefinitely, since remaining stays pinned at 0 by the clamp above and would stay
    // "live" forever rather than for one extra millisecond.
    const input = { expiresAt: EXPIRES_AT, receivedAtMs: MINT, nowMs: MINT + 1_000_000 };

    expect(pairingRemainingMs(input)).toBe(0);
    expect(pairingLive(input)).toBe(false);
  });

  test("one millisecond remaining is live", () => {
    // The boundary from the other side, so the pair of tests fixes the predicate exactly at
    // `remaining > 0` rather than merely somewhere near it. Both bounds land on 1 ms here:
    // 599_999 ms of elapsed time against a 600_000 ms TTL, and a deadline one millisecond
    // after `nowMs`.
    const input = { expiresAt: EXPIRES_AT, receivedAtMs: MINT, nowMs: MINT + 599_999 };

    expect(pairingRemainingMs(input)).toBe(1);
    expect(pairingLive(input)).toBe(true);
  });
});
