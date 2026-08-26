/**
 * The pairing surface's security properties: who may mint a code, who may revoke a device,
 * and what the code leaves behind.
 *
 * WHY THIS FILE EXISTS BY NAME
 * `supabase/functions/integrations/repo/connector.ts:19` says it does. That module keeps a
 * hand-written copy of `sha256Hex` because it cannot import the connector function's copy —
 * `testability.test.ts` forbids the supabase-js and `Deno.env` imports that module carries,
 * and the dependency already runs connector -> integrations, so importing back would be a
 * cycle across a function boundary. Its stated mitigation is this file: pin the copy against
 * the published SHA-256 vectors, and the two copies agree with each other by both agreeing
 * with the standard. The claim was written before the test was, so until now it named a file
 * that did not exist — a mitigation nothing was checking.
 *
 * WHY THE PAIRING HALF COMPARES SOURCE TEXT AND NOT BEHAVIOUR
 * Pinning one copy against the standard is only half an argument. It proves the copy in
 * `integrations/repo/connector.ts` is SHA-256; it says nothing about the copy in
 * `supabase/functions/connector/shared.ts`, which is the side that hashes the code the
 * trader actually types. The obvious test — call both and compare — cannot be written here,
 * because the second copy cannot be loaded at all: `connector/shared.ts` opens with
 * `import ... from "npm:@supabase/supabase-js@2.112.3"` and reads `Deno.env`, and bun
 * resolves neither. Shimming the specifier to get at one three-line function would drag a
 * database client into a test about a hash.
 *
 * So the second copy is verified as text: extract the body of each `sha256Hex` and require
 * them to be character-for-character equal. The chain that gives is worth stating exactly,
 * because neither link carries it alone:
 *
 *   1. the vectors below prove THIS copy computes SHA-256 in lowercase hex;
 *   2. the text comparison proves the OTHER copy is the same characters;
 *   3. therefore the other copy computes the same digests, and pairing matches.
 *
 * Step 2 on its own would pass happily if somebody changed both copies to SHA-1 in the same
 * commit — equal text, wrong algorithm. That is why the text comparison additionally asserts
 * the tokens that make it SHA-256 and lowercase, rather than only equality. Step 1 on its own
 * would pass while the other copy drifted to anything at all. Together they close.
 *
 * WHY IT ASSERTS INDISTINGUISHABILITY RATHER THAN REFUSAL
 * The interesting failure on both connector actions is not "a stranger succeeded". It is
 * "a stranger was told the difference between a real id and a made-up one". `connector-pair`
 * is the one endpoint in this function whose success hands out a credential, so an existence
 * oracle there lets somebody enumerate other traders' connections while collecting a working
 * pairing code for each hit. The same reasoning as
 * `tests/security/tenancy-boundary.test.ts`, applied to the two actions it was written
 * before.
 *
 * WHY THE PAIRING TESTS DO NOT FAKE THE CLOCK
 * `connectorPairAction` closes over `systemClock` with no seam to inject through, so these
 * assert on shape, tenancy and persistence rather than on instants. Time-dependent
 * behaviour is `deriveDeviceStatus`, which does take its `now`, and that is where the
 * boundary is pinned below.
 */

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import {
  type ActionContext,
  connectorPairAction,
  connectorRevokeAction,
} from "../../supabase/functions/integrations/actions/connections.ts";
import { isIntegrationError } from "../../supabase/functions/integrations/core/errors.ts";
import type { Repo } from "../../supabase/functions/integrations/repo/port.ts";
import {
  CONNECTOR_TABLES,
  DEVICE_STALE_AFTER_MS,
  deriveDeviceStatus,
  generatePairingCode,
  PAIRING_CODE_BITS,
  PAIRING_CODE_TTL_MS,
  sha256Hex,
} from "../../supabase/functions/integrations/repo/connector.ts";
import { assertNoSecretsLogged, FakeLogger } from "../support/observability.ts";
import { inMemoryRepo, seedTwoTenants } from "../support/repo.ts";

/** Ids that are well-formed and belong to nobody, so "foreign" and "absent" are comparable. */
const MISSING_CONNECTION = "cccccccc-0000-4000-8000-00000000dead";
const MISSING_DEVICE = "dddddddd-0000-4000-8000-00000000dead";

/**
 * An `ActionContext` with only the members these two actions touch: the caller's id, the
 * repo, the log, and the request body. Building a real one would mean a keyring and an HTTP
 * transport to test a database filter.
 */
function contextFor(
  repo: ReturnType<typeof inMemoryRepo>,
  userId: string,
  body: Record<string, unknown>,
): { ctx: ActionContext; log: FakeLogger } {
  const log = new FakeLogger();
  const ctx = {
    caller: { userId },
    repo: repo as unknown as Repo,
    log,
    body,
  } as unknown as ActionContext;
  return { ctx, log };
}

/** The kind and message of whatever a call threw, or a loud failure if it threw nothing. */
async function failureOf(call: () => Promise<unknown>): Promise<{
  kind: string;
  message: string;
}> {
  try {
    await call();
  } catch (error: unknown) {
    return {
      kind: isIntegrationError(error) ? error.kind : `not an IntegrationError: ${typeof error}`,
      message: error instanceof Error ? error.message : String(error),
    };
  }
  throw new Error("The call was expected to fail and did not, so there is nothing to compare.");
}

/* ------------------------------------------------------------------ */
/* sha256Hex — the pinned copy                                         */
/* ------------------------------------------------------------------ */

describe("sha256Hex agrees with the standard, so both copies agree with each other", () => {
  // FIPS 180-2 / RFC 6234 appendix vectors. Pinned as literals rather than recomputed with
  // `crypto.subtle` here, which would only assert that the implementation equals itself.
  test("the empty string", async () => {
    expect(await sha256Hex("")).toBe(
      "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
    );
  });

  test('"abc"', async () => {
    expect(await sha256Hex("abc")).toBe(
      "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
    );
  });

  test("the 56-byte vector, which crosses a block boundary", async () => {
    expect(await sha256Hex("abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq")).toBe(
      "248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1",
    );
  });

  test("output is lowercase hex of exactly 64 characters", async () => {
    // Both properties are load-bearing rather than cosmetic. The column is compared with
    // `=`, so a copy that returned uppercase would match nothing the other copy ever wrote,
    // and 64 characters is what a dropped `padStart` stops being.
    for (const input of ["", "abc", "s", "fortaflow", "0123456789AB"]) {
      expect(await sha256Hex(input)).toMatch(/^[0-9a-f]{64}$/);
    }
  });

  test("a digest byte below 0x10 keeps both of its characters", async () => {
    // This is what `padStart(2, "0")` is for and it is the classic bug in this idiom:
    // `(0x04).toString(16)` is `"4"`, not `"04"`, so a copy that dropped the pad would
    // return 63 characters for this input and still look like a hash.
    //
    // `"abc"` above already exercises the pad — its digest contains the bytes 0x01, 0x03
    // and 0x00 — but only in the middle, where a missing nibble is invisible to a reader.
    // `"s"` is pinned as well because its digest STARTS with 0x04, so an unpadded copy
    // fails the length regex above and this equality at the first character.
    //
    // Not a FIPS vector: computed with `node:crypto` and reproducible with
    //   node -e 'console.log(require("node:crypto").createHash("sha256").update("s").digest("hex"))'
    expect(await sha256Hex("s")).toBe(
      "043a718774c572bd8a25adbeb1bfcd5c0256ae11cecf9f9c3f925d0e52beaf89",
    );
  });

  test("the hash is over UTF-8 bytes, not UTF-16 code units", async () => {
    // Both copies encode with `TextEncoder`. If one ever switched to a per-code-unit walk the
    // two would diverge only on non-ASCII input — and a pairing code is ASCII, so nothing in
    // the product would notice until something else reused the helper. `é` is one code unit
    // and two UTF-8 bytes, so the two readings cannot agree by accident.
    expect(await sha256Hex("é")).toBe(
      "4a99557e4033c3539de2eb65472017cad5f9557f7a0625a09f1c3f6e2ba69c4c",
    );
  });
});

/* ------------------------------------------------------------------ */
/* sha256Hex — the copy that cannot be imported                        */
/* ------------------------------------------------------------------ */

/**
 * The two files that each carry a hand-written `sha256Hex`.
 *
 * Resolved from `import.meta.url` rather than from the process working directory. `bun test`
 * can be invoked from the repository root or from `tests/`, and a cwd-relative `readFileSync`
 * would turn a directory change into a failing security test — or worse, into a passing one
 * reading the wrong file.
 */
const REPO_COPY = fileURLToPath(
  new URL("../../supabase/functions/integrations/repo/connector.ts", import.meta.url),
);
const CONNECTOR_COPY = fileURLToPath(
  new URL("../../supabase/functions/connector/shared.ts", import.meta.url),
);

/**
 * The text of the one `sha256Hex` declaration in a file, from `export` to its closing brace.
 *
 * The match runs from the start of a line to the next line that begins with `}` at column
 * zero. That is the function's own closing brace and not a nested one, because every line
 * inside the body is indented — which holds for both copies and is checked below by the
 * requirement that the extracted text still contains the digest call.
 *
 * WHAT IS NORMALISED, AND WHY ONLY THIS
 * Line endings only: `\r\n` becomes `\n`, and trailing whitespace comes off each line. Both
 * files are LF today with no tabs, so neither substitution changes anything right now; they
 * are here so that a CRLF checkout on Windows or an editor that trims differently cannot
 * fail this test for a reason that has nothing to do with the algorithm.
 *
 * Indentation is deliberately NOT normalised and comments are deliberately NOT stripped.
 * Both declarations are top-level, so their bodies are indented identically, and a change in
 * indentation would mean one of them had moved inside something — which is a change worth
 * failing on. Stripping comments would let a divergence be explained away in a comment that
 * the other copy does not have.
 */
function sha256HexSource(absolute: string): string {
  const text = readFileSync(absolute, "utf8").replace(/\r\n/g, "\n");
  const declaration = /^export async function sha256Hex\([\s\S]*?^\}/m.exec(text)?.[0] ?? "";
  return declaration
    .split("\n")
    .map((line) => line.replace(/\s+$/, ""))
    .join("\n");
}

/** How many times a file declares `sha256Hex`, so a second copy cannot hide behind the first. */
function declarationCount(absolute: string): number {
  const text = readFileSync(absolute, "utf8");
  return (text.match(/^export async function sha256Hex\(/gm) ?? []).length;
}

describe("the copy in connector/shared.ts is the same function, character for character", () => {
  /*
   * `connector/shared.ts` is read as text rather than imported. Its first import is
   * `npm:@supabase/supabase-js@2.112.3` and it reads `Deno.env`, neither of which bun can
   * resolve, so there is no version of this comparison that calls both functions. See the
   * header for why that is a property of the architecture rather than an oversight.
   */

  test("both files declare sha256Hex exactly once", () => {
    // Guards the extraction below. If a file grew a second declaration, the regex would
    // silently compare only the first and a divergent copy could ship underneath it.
    expect(declarationCount(REPO_COPY)).toBe(1);
    expect(declarationCount(CONNECTOR_COPY)).toBe(1);
  });

  test("the extraction actually found a function in each file", () => {
    // Without this, a rename or a signature change makes `sha256HexSource` return "" for
    // both files and the equality test below passes by comparing nothing to nothing. That
    // is the failure mode of every source-text assertion and the only one worth a test of
    // its own.
    for (const [label, absolute] of [
      ["integrations/repo/connector.ts", REPO_COPY],
      ["connector/shared.ts", CONNECTOR_COPY],
    ] as const) {
      const source = sha256HexSource(absolute);
      expect(source, `no sha256Hex declaration found in ${label}`).not.toBe("");
      expect(source, `the extracted ${label} body is missing its digest call`).toContain(
        "crypto.subtle.digest",
      );
    }
  });

  test("the two declarations are identical text", () => {
    // The assertion the header's step 2 rests on. Fails if either copy changes its hash,
    // its encoding, its padding or its case — the four ways pairing breaks silently.
    expect(sha256HexSource(CONNECTOR_COPY)).toBe(sha256HexSource(REPO_COPY));
  });

  test("the shared text is still the SHA-256, lowercase, zero-padded algorithm", () => {
    // Equality alone would be satisfied by two copies changed together in one commit —
    // equal text, wrong algorithm, and the vectors above only cover the importable side.
    // These tokens pin what the unimportable copy is actually doing.
    const source = sha256HexSource(CONNECTOR_COPY);

    expect(source).toContain('crypto.subtle.digest("SHA-256"');
    expect(source).toContain("new TextEncoder().encode(secret)");
    expect(source).toContain("toString(16)");
    expect(source).toContain('padStart(2, "0")');
    // `toString(16)` is lowercase by definition, so the only way to get uppercase hex into
    // that column is an explicit call. There must not be one.
    expect(source).not.toContain("toUpperCase");
    // SHA-1 and SHA-512 are the plausible wrong answers, both accepted by `subtle.digest`.
    expect(source).not.toContain("SHA-1");
    expect(source).not.toContain("SHA-512");
  });
});

/* ------------------------------------------------------------------ */
/* generatePairingCode — the shape the UI is built around              */
/* ------------------------------------------------------------------ */

describe("the pairing code is the shape the panel reserves room for", () => {
  test("twelve characters from Crockford's alphabet, and nothing else", () => {
    // Crockford base32 minus I, L, O and U — the pairs a person misreads off a screen. A
    // code containing one of those would be a code support has to spell out.
    for (let attempt = 0; attempt < 200; attempt += 1) {
      expect(generatePairingCode()).toMatch(/^[0-9ABCDEFGHJKMNPQRSTVWXYZ]{12}$/);
    }
  });

  test("twelve base32 symbols is the advertised sixty bits", () => {
    // `PAIRING_CODE_BITS` is quoted in the product copy and in the migration's threat notes,
    // so it has to follow the length rather than sit beside it as an independent number.
    expect(PAIRING_CODE_BITS).toBe(12 * 5);
  });

  test("draws vary, so the generator is not returning a constant", () => {
    const drawn = new Set<string>();
    for (let attempt = 0; attempt < 50; attempt += 1) drawn.add(generatePairingCode());
    expect(drawn.size).toBe(50);
  });
});

/* ------------------------------------------------------------------ */
/* deriveDeviceStatus — the three states and the boundary              */
/* ------------------------------------------------------------------ */

describe("device liveness is derived, and the middle state stays distinct", () => {
  const NOW = Date.parse("2026-08-26T12:00:00.000Z");
  const seenAgo = (ms: number) => new Date(NOW - ms).toISOString();

  test("a fresh heartbeat with the terminal up is connected", () => {
    expect(
      deriveDeviceStatus({ lastSeenAt: seenAgo(30_000), terminalOnline: true, nowMs: NOW }),
    ).toBe("connected");
  });

  test("a fresh heartbeat with the terminal down is terminal_offline, not offline", () => {
    // The distinction the whole three-state union exists for: this connector is alive and
    // reporting, MetaTrader is closed. Folding it into `offline` would tell a trader to go
    // and restart software that is already running.
    expect(
      deriveDeviceStatus({ lastSeenAt: seenAgo(30_000), terminalOnline: false, nowMs: NOW }),
    ).toBe("terminal_offline");
  });

  test("an unset terminal flag resolves to terminal_offline rather than connected", () => {
    // Null is "no heartbeat has said either way", and the safe reading is the one that does
    // not claim a terminal is feeding data on the strength of a column nothing set.
    expect(
      deriveDeviceStatus({ lastSeenAt: seenAgo(30_000), terminalOnline: null, nowMs: NOW }),
    ).toBe("terminal_offline");
  });

  test("the staleness boundary is inclusive of the window", () => {
    // Documented at `connector.ts:285-288` as an arbitrary-but-written-down choice, which is
    // exactly the kind of decision that reads as an accident if no test states it.
    expect(
      deriveDeviceStatus({
        lastSeenAt: seenAgo(DEVICE_STALE_AFTER_MS),
        terminalOnline: true,
        nowMs: NOW,
      }),
    ).toBe("connected");

    expect(
      deriveDeviceStatus({
        lastSeenAt: seenAgo(DEVICE_STALE_AFTER_MS + 1),
        terminalOnline: true,
        nowMs: NOW,
      }),
    ).toBe("offline");
  });

  test("a stale heartbeat is offline whatever the terminal flag says", () => {
    // Past the window the flag is a fact about the last time we heard from the machine, not
    // about now, so it must not be able to promote the row back to connected.
    for (const terminalOnline of [true, false, null]) {
      expect(
        deriveDeviceStatus({
          lastSeenAt: seenAgo(DEVICE_STALE_AFTER_MS * 2),
          terminalOnline,
          nowMs: NOW,
        }),
      ).toBe("offline");
    }
  });

  test("a device that paired and never reported is offline", () => {
    expect(deriveDeviceStatus({ lastSeenAt: null, terminalOnline: true, nowMs: NOW })).toBe(
      "offline",
    );
  });

  test("an unparseable timestamp is offline rather than a throw", () => {
    // One corrupt row must not take out the whole connections page.
    expect(
      deriveDeviceStatus({ lastSeenAt: "not a timestamp", terminalOnline: true, nowMs: NOW }),
    ).toBe("offline");
  });

  test("the stale window is a multiple of the connector's heartbeat, not an independent number", () => {
    // `connector/fortaflow_connector/config.py` sets a 60-second heartbeat; this is 3x, which
    // is two consecutive misses before a trader is told anything.
    expect(DEVICE_STALE_AFTER_MS).toBe(3 * 60 * 1_000);
  });
});

/* ------------------------------------------------------------------ */
/* connector-pair                                                      */
/* ------------------------------------------------------------------ */

describe("connector-pair mints only for the caller's own connections", () => {
  test("another trader's connection is refused identically to one that does not exist", async () => {
    const repo = inMemoryRepo();
    const ids = seedTwoTenants(repo);

    const foreign = await failureOf(async () => {
      const { ctx } = contextFor(repo, ids.alice, { connectionId: ids.bobConnection });
      return await connectorPairAction(ctx);
    });
    const absent = await failureOf(async () => {
      const { ctx } = contextFor(repo, ids.alice, { connectionId: MISSING_CONNECTION });
      return await connectorPairAction(ctx);
    });

    // The security property. Two different answers here would be an existence oracle on the
    // one action whose success hands out a credential.
    expect(foreign.kind).toBe(absent.kind);
    expect(foreign.message).toBe(absent.message);
    expect(foreign.kind).toBe("badRequest");

    // And not vacuous: the store can tell the two cases apart, so the equivalence is a fact
    // about the action rather than about the fixture.
    expect(repo.count("provider_connections", { id: ids.bobConnection })).toBe(1);
    expect(repo.count("provider_connections", { id: MISSING_CONNECTION })).toBe(0);
  });

  test("a refused mint writes no pairing row at all", async () => {
    // Not merely "the caller got an error" — a pairing row for Bob's connection minted under
    // Alice's scope would be a live credential nobody can see and nobody revokes.
    const repo = inMemoryRepo();
    const ids = seedTwoTenants(repo);

    await failureOf(async () => {
      const { ctx } = contextFor(repo, ids.alice, { connectionId: ids.bobConnection });
      return await connectorPairAction(ctx);
    });

    expect(repo.count(CONNECTOR_TABLES.pairings, {})).toBe(0);
  });

  test("a missing connectionId is refused before anything is written", async () => {
    const repo = inMemoryRepo();
    const ids = seedTwoTenants(repo);

    const failure = await failureOf(async () => {
      const { ctx } = contextFor(repo, ids.alice, {});
      return await connectorPairAction(ctx);
    });

    expect(failure.kind).toBe("badRequest");
    expect(repo.count(CONNECTOR_TABLES.pairings, {})).toBe(0);
  });

  test("the caller's own connection mints, so the refusals above are not blanket", async () => {
    const repo = inMemoryRepo();
    const ids = seedTwoTenants(repo);
    const { ctx } = contextFor(repo, ids.alice, { connectionId: ids.aliceConnection });

    const result = await connectorPairAction(ctx);

    expect(result.code).toMatch(/^[0-9ABCDEFGHJKMNPQRSTVWXYZ]{12}$/);
    expect(Number.isNaN(Date.parse(result.expiresAt))).toBe(false);
    expect(repo.count(CONNECTOR_TABLES.pairings, { connection_id: ids.aliceConnection })).toBe(1);
  });

  test("the row stores a hash and there is no column the plaintext could be in", async () => {
    // The claim `connectorPairAction`'s doc comment makes: after it returns, the plaintext
    // exists only in the response body. Asserted over every value of the persisted row, so a
    // future column that happened to carry it would fail here rather than in production.
    const repo = inMemoryRepo();
    const ids = seedTwoTenants(repo);
    const { ctx } = contextFor(repo, ids.alice, { connectionId: ids.aliceConnection });

    const { code } = await connectorPairAction(ctx);
    const row = repo.rows(CONNECTOR_TABLES.pairings)[0];

    expect(row).toBeDefined();
    expect(JSON.stringify(row)).not.toContain(code);
    expect(row?.["code_hash"]).toBe(await sha256Hex(code));

    // `claimed_at` explicitly null rather than absent: `invalidateUnclaimedPairings` filters
    // on `claimed_at: null`, which is an exact `=== null` match in the in-memory double and
    // an `is.null` in Postgres. An omitted column would make every re-mint miss.
    expect(row?.["claimed_at"]).toBe(null);
  });

  test("the code reaches no log line at any level", async () => {
    // A pairing code in a log is a pairing code in whatever ships the logs, and this one is
    // a credential for the ten minutes it lives.
    const repo = inMemoryRepo();
    const ids = seedTwoTenants(repo);
    const { ctx, log } = contextFor(repo, ids.alice, { connectionId: ids.aliceConnection });

    const { code } = await connectorPairAction(ctx);

    assertNoSecretsLogged(log, [code]);
    expect(log.entries).toHaveLength(0);
  });

  test("re-minting expires the previous unclaimed code instead of leaving two live", async () => {
    // Re-mint is the recovery path the panel offers when a code expires or a trader loses
    // it, so two live codes per connection would be the normal state rather than an edge
    // case. The old row's `expires_at` is moved to now; the row is kept for the record.
    const repo = inMemoryRepo();
    const ids = seedTwoTenants(repo);

    const first = await connectorPairAction(
      contextFor(repo, ids.alice, { connectionId: ids.aliceConnection }).ctx,
    );
    const second = await connectorPairAction(
      contextFor(repo, ids.alice, { connectionId: ids.aliceConnection }).ctx,
    );

    expect(second.code).not.toBe(first.code);
    expect(repo.count(CONNECTOR_TABLES.pairings, { connection_id: ids.aliceConnection })).toBe(2);

    const stillLive = repo
      .rows(CONNECTOR_TABLES.pairings)
      .filter((row) => Date.parse(String(row["expires_at"])) > Date.now());
    expect(stillLive).toHaveLength(1);
    expect(stillLive[0]?.["code_hash"]).toBe(await sha256Hex(second.code));
  });

  test("the advertised ten-minute life is what the row is written with", async () => {
    const repo = inMemoryRepo();
    const ids = seedTwoTenants(repo);
    const { ctx } = contextFor(repo, ids.alice, { connectionId: ids.aliceConnection });

    const before = Date.now();
    const { expiresAt } = await connectorPairAction(ctx);
    const life = Date.parse(expiresAt) - before;

    // A window rather than an equality: the action reads the real clock between these two
    // readings. Anything inside a second of the TTL is the TTL.
    expect(life).toBeGreaterThan(PAIRING_CODE_TTL_MS - 2_000);
    expect(life).toBeLessThanOrEqual(PAIRING_CODE_TTL_MS + 1_000);
  });
});

/* ------------------------------------------------------------------ */
/* connector-revoke                                                    */
/* ------------------------------------------------------------------ */

/** Alice owns `device-a`, Bob owns `device-b`. Neither is revoked yet. */
function seedDevices(
  repo: ReturnType<typeof inMemoryRepo>,
  ids: { alice: string; bob: string; aliceConnection: string; bobConnection: string },
): void {
  repo.seed(CONNECTOR_TABLES.devices, [
    {
      id: "device-a",
      user_id: ids.alice,
      connection_id: ids.aliceConnection,
      platform: "mt5",
      revoked_at: null,
    },
    {
      id: "device-b",
      user_id: ids.bob,
      connection_id: ids.bobConnection,
      platform: "mt5",
      revoked_at: null,
    },
  ]);
}

describe("connector-revoke revokes only the caller's own devices", () => {
  test("another trader's device is refused identically to one that does not exist", async () => {
    const repo = inMemoryRepo();
    const ids = seedTwoTenants(repo);
    seedDevices(repo, ids);

    const foreign = await failureOf(async () => {
      const { ctx } = contextFor(repo, ids.alice, { deviceId: "device-b" });
      return await connectorRevokeAction(ctx);
    });
    const absent = await failureOf(async () => {
      const { ctx } = contextFor(repo, ids.alice, { deviceId: MISSING_DEVICE });
      return await connectorRevokeAction(ctx);
    });

    expect(foreign.kind).toBe(absent.kind);
    expect(foreign.message).toBe(absent.message);
    expect(foreign.kind).toBe("badRequest");
    expect(foreign.message).toContain("That connector device does not exist.");

    expect(repo.count(CONNECTOR_TABLES.devices, { id: "device-b" })).toBe(1);
    expect(repo.count(CONNECTOR_TABLES.devices, { id: MISSING_DEVICE })).toBe(0);
  });

  test("a refused revoke leaves the other trader's device untouched", async () => {
    // The denial-of-service reading of the same bug: being unable to read Bob's device is
    // not much use if you can still kill it.
    const repo = inMemoryRepo();
    const ids = seedTwoTenants(repo);
    seedDevices(repo, ids);

    await failureOf(async () => {
      const { ctx } = contextFor(repo, ids.alice, { deviceId: "device-b" });
      return await connectorRevokeAction(ctx);
    });

    const bobDevice = repo.rows(CONNECTOR_TABLES.devices).find((row) => row["id"] === "device-b");
    expect(bobDevice?.["revoked_at"]).toBe(null);
  });

  test("the caller's own device revokes, so the refusals above are not blanket", async () => {
    const repo = inMemoryRepo();
    const ids = seedTwoTenants(repo);
    seedDevices(repo, ids);
    const { ctx } = contextFor(repo, ids.alice, { deviceId: "device-a" });

    expect(await connectorRevokeAction(ctx)).toEqual({ revoked: true });

    const own = repo.rows(CONNECTOR_TABLES.devices).find((row) => row["id"] === "device-a");
    expect(own?.["revoked_at"]).not.toBe(null);
  });

  test("revoking twice succeeds and does not rewrite when it happened", async () => {
    // The UI relies on this: a double click, a retry after a timeout that actually
    // succeeded, and a stale card in another tab all describe a machine that is already
    // disconnected. An error would say the revoke had failed, which is the opposite of the
    // truth. And the original timestamp is the trader's record of when the machine actually
    // lost access, so a second call must not move it.
    const repo = inMemoryRepo();
    const ids = seedTwoTenants(repo);
    seedDevices(repo, ids);

    await connectorRevokeAction(contextFor(repo, ids.alice, { deviceId: "device-a" }).ctx);
    const firstStamp = repo
      .rows(CONNECTOR_TABLES.devices)
      .find((row) => row["id"] === "device-a")?.["revoked_at"];

    expect(
      await connectorRevokeAction(contextFor(repo, ids.alice, { deviceId: "device-a" }).ctx),
    ).toEqual({ revoked: true });

    const secondStamp = repo
      .rows(CONNECTOR_TABLES.devices)
      .find((row) => row["id"] === "device-a")?.["revoked_at"];
    expect(secondStamp).toBe(firstStamp);
  });

  test("a device is revoked rather than deleted", async () => {
    // A deleted row frees its `token_hash` for a future collision to authenticate against,
    // and erases the trader's record of what was once connected.
    const repo = inMemoryRepo();
    const ids = seedTwoTenants(repo);
    seedDevices(repo, ids);

    await connectorRevokeAction(contextFor(repo, ids.alice, { deviceId: "device-a" }).ctx);

    expect(repo.count(CONNECTOR_TABLES.devices, { id: "device-a" })).toBe(1);
  });

  test("a missing deviceId is refused", async () => {
    const repo = inMemoryRepo();
    const ids = seedTwoTenants(repo);
    seedDevices(repo, ids);

    const failure = await failureOf(async () => {
      const { ctx } = contextFor(repo, ids.alice, {});
      return await connectorRevokeAction(ctx);
    });

    expect(failure.kind).toBe("badRequest");
  });
});
