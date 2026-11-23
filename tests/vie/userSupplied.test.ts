import { describe, expect, test } from "bun:test";
import { EntitlementRegistry } from "../../src/lib/vie/entitlements";
import { userSuppliedEntitlement } from "../../src/lib/vie/userSupplied";

const USER = "11111111-1111-4111-8111-111111111111";
const OTHER = "22222222-2222-4222-8222-222222222222";
const HASH = "a".repeat(64);

const attestation = {
  id: "attestation-001",
  userId: USER,
  sourceName: "My own exported price data",
  basis: "owned" as const,
  acknowledgedAt: "2026-11-22T10:00:00.000Z",
  statementVersion: "local-personal-data-v1" as const,
  acknowledged: true as const,
};

describe("per-file user-supplied entitlement", () => {
  test("is scoped to one user, personal profile and local environment", () => {
    const entitlement = userSuppliedEntitlement({ attestation, fileSha256: HASH });
    expect(entitlement.provider).toBe("user_supplied");
    expect(entitlement.scope).toEqual({ kind: "user", userId: USER });
    expect(entitlement.profiles).toEqual(["personal"]);
    expect(entitlement.environments).toEqual(["local"]);
    expect(entitlement.evidence.kind).toBe("user_attestation");
    expect(entitlement.evidence.ref).toContain(HASH);
    expect(userSuppliedEntitlement({ attestation, fileSha256: "b".repeat(64) }).id).not.toBe(
      entitlement.id,
    );
    expect(entitlement.operations).toContain("store");
    expect(entitlement.operations).toContain("backtest");
    expect(entitlement.operations).not.toContain("display_customer");
    expect(entitlement.operations).not.toContain("redistribute");
  });

  test("requires a valid file hash and explicit acknowledgement", () => {
    expect(() => userSuppliedEntitlement({ attestation, fileSha256: "bad" })).toThrow();
    expect(() =>
      userSuppliedEntitlement({
        attestation: { ...attestation, acknowledged: false as never },
        fileSha256: HASH,
      }),
    ).toThrow();
  });

  test("licensed and other-permission declarations require a reference", () => {
    expect(() =>
      userSuppliedEntitlement({
        attestation: { ...attestation, basis: "licensed" },
        fileSha256: HASH,
      }),
    ).toThrow("permission reference");
    expect(
      userSuppliedEntitlement({
        attestation: {
          ...attestation,
          basis: "licensed",
          permissionReference: "https://example.test/license",
        },
        fileSha256: HASH,
      }).status,
    ).toBe("approved_personal");
  });

  test("registry grants only the declared user's personal local operations", () => {
    const entitlement = userSuppliedEntitlement({ attestation, fileSha256: HASH });
    const registry = new EntitlementRegistry([entitlement]);
    const request = {
      provider: "user_supplied",
      dataset: "klines",
      operation: "store" as const,
      profile: "personal" as const,
      environment: "local" as const,
      venue: "binance" as const,
      productType: "spot" as const,
      channel: "user-supplied:ohlcv:v1",
      userId: USER,
      at: new Date("2026-11-22T11:00:00.000Z"),
    };
    expect(registry.authorise(request).allowed).toBe(true);
    expect(registry.authorise({ ...request, userId: OTHER }).allowed).toBe(false);
    expect(registry.authorise({ ...request, profile: "commercial" }).allowed).toBe(false);
    expect(registry.authorise({ ...request, environment: "staging" }).allowed).toBe(false);
    expect(registry.authorise({ ...request, operation: "display_customer" }).allowed).toBe(false);
  });
});
