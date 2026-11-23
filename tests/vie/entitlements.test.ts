/**
 * FFB-092 §5 entitlement gate: deny by default; personal ≠ commercial ≠ synthetic.
 * Conformance tests 12, 13, 16, 17, 18, plus registry invariants and the audit trail.
 */
import { describe, expect, test } from "bun:test";
import {
  type AccessRequest,
  type Entitlement,
  EntitlementDenied,
  EntitlementRegistry,
  RegistryError,
  requireEntitlement,
} from "../../src/lib/vie/entitlements";
import {
  defaultRegistry,
  personalEntitlements,
  SYNTHETIC_ENTITLEMENT,
} from "../../src/lib/vie/registry";

const OWNER = "owner-user-id";
const registry = defaultRegistry({ ownerUserId: OWNER });
const AT = new Date("2026-11-23T00:00:00Z");
const req = (over: Partial<AccessRequest> = {}): AccessRequest => ({
  provider: "binance_vision",
  dataset: "klines",
  operation: "backtest",
  profile: "personal",
  environment: "local",
  venue: "binance",
  productType: "spot",
  channel: "binance-vision:spot:klines",
  userId: OWNER,
  at: AT,
  ...over,
});
const P1 = personalEntitlements({ ownerUserId: OWNER }).find(
  (e) => e.id === "P1-binance-vision-personal",
) as Entitlement;

describe("deny by default", () => {
  test("an unknown provider has no entitlement", () => {
    const d = registry.authorise(req({ provider: "kaiko" }));
    expect(d).toMatchObject({ allowed: false, reason: "no_entitlement", entitlementId: null });
  });
  test("the default registry holds no commercial approval", () => {
    expect(registry.entitlements.some((e) => e.status === "approved_commercial")).toBe(false);
  });
});

describe("personal track (P1 Binance Vision, published terms)", () => {
  test("the owner may backtest personally, locally; the decision cites the evidence", () => {
    const d = registry.authorise(req());
    expect(d.allowed).toBe(true);
    expect(d.entitlementId).toBe("P1-binance-vision-personal");
    expect(d.evidence?.kind).toBe("published_terms");
    expect(d.restrictions.join(" ")).toMatch(/non-production/);
  });
  test("16: a personal entitlement never satisfies the commercial profile or customer display", () => {
    expect(registry.authorise(req({ profile: "commercial" })).reason).toBe(
      "personal_cannot_grant_commercial",
    );
    expect(registry.authorise(req({ operation: "display_customer" })).reason).toBe(
      "operation_not_granted",
    );
    expect(registry.authorise(req({ operation: "redistribute" })).allowed).toBe(false);
  });
  test("another user cannot ride the owner's personal entitlement", () => {
    expect(registry.authorise(req({ userId: "someone-else" })).reason).toBe("scope_mismatch");
    expect(registry.authorise(req({ userId: undefined as unknown as string })).allowed).toBe(false);
  });
  test("personal data stays local: staging and production are denied", () => {
    expect(registry.authorise(req({ environment: "production" })).reason).toBe(
      "environment_not_granted",
    );
  });
  test("13: a provider restriction is enforced per operation (AI processing and export not granted)", () => {
    expect(registry.authorise(req({ operation: "ai_process" })).reason).toBe(
      "operation_not_granted",
    );
    expect(registry.authorise(req({ operation: "export" })).reason).toBe("operation_not_granted");
  });
  test("datasets and products outside the row are not covered", () => {
    expect(registry.authorise(req({ dataset: "book_depth" })).reason).toBe("no_entitlement");
    expect(registry.authorise(req({ productType: "inverse_perpetual" })).reason).toBe(
      "no_entitlement",
    );
  });

  test("a scoped entitlement denies when a required dimension is omitted", () => {
    expect(registry.authorise(req({ venue: undefined })).reason).toBe("no_entitlement");
    expect(registry.authorise(req({ productType: undefined })).reason).toBe("no_entitlement");
    const channelScoped = new EntitlementRegistry([
      { ...P1, channels: ["binance-vision:spot:klines"] },
    ]);
    expect(channelScoped.authorise(req({ channel: undefined })).reason).toBe("no_entitlement");
  });

  test("OKX is restricted for FortaFlow by §9.4(b) even on public endpoints", () => {
    const d = registry.authorise(req({ provider: "okx_public", venue: "okx" }));
    expect(d.allowed).toBe(false);
    expect(d.reason).toBe("status_denies");
    expect(d.status).toBe("restricted");
  });

  test("Tardis remains pending until subscription and full terms are verified", () => {
    const d = registry.authorise(req({ provider: "tardis" }));
    expect(d.allowed).toBe(false);
    expect(d.reason).toBe("status_denies");
    expect(d.status).toBe("pending_review");
  });
  test("Market History permits only the three qualified VIE historical-bar scopes", () => {
    const cases = [
      {
        venue: "binance",
        productType: "spot",
        channel: "market-history:crypto/spot:binance:bars",
        entitlementId: "P3A-market-history-binance-spot",
      },
      {
        venue: "binance",
        productType: "linear_perpetual",
        channel: "market-history:crypto/perps:binance:bars",
        entitlementId: "P3B-market-history-binance-linear",
      },
      {
        venue: "bybit",
        productType: "linear_perpetual",
        channel: "market-history:crypto/perps:bybit:bars",
        entitlementId: "P3C-market-history-bybit-linear",
      },
    ] as const;
    for (const item of cases) {
      const decision = registry.authorise(
        req({
          provider: "market_history",
          dataset: "klines",
          venue: item.venue,
          productType: item.productType,
          channel: item.channel,
        }),
      );
      expect(decision.allowed).toBe(true);
      expect(decision.entitlementId).toBe(item.entitlementId);
    }

    expect(
      registry.authorise(
        req({
          provider: "market_history",
          dataset: "klines",
          venue: "okx",
          channel: "market-history:crypto/spot:binance:bars",
        }),
      ).allowed,
    ).toBe(false);
    expect(
      registry.authorise(
        req({
          provider: "market_history",
          dataset: "klines",
          channel: "market-history:crypto/spot:binance:bars",
          operation: "display_customer",
        }),
      ).allowed,
    ).toBe(false);
    expect(
      registry.authorise(
        req({
          provider: "market_history",
          dataset: "funding",
          channel: "market-history:crypto/perps:binance:bars",
          productType: "linear_perpetual",
        }),
      ).allowed,
    ).toBe(false);
  });
});

describe("statuses that deny", () => {
  test("12: unapproved (pending_review, restricted) and expired entitlements deny", () => {
    expect(registry.authorise(req({ provider: "binance_rest" })).reason).toBe("status_denies");
    expect(
      registry.authorise(
        req({
          provider: "market_history",
          dataset: "funding",
          channel: "market-history:historical-bars",
        }),
      ).allowed,
    ).toBe(false);
    expect(
      registry.authorise(req({ provider: "yahoo_chart", venue: undefined, productType: undefined }))
        .status,
    ).toBe("restricted");
    const dated = new EntitlementRegistry([
      { ...P1, id: "dated", expiresAt: "2026-11-23T00:00:00Z" },
    ]);
    expect(dated.authorise(req({ at: new Date("2026-11-22T12:00:00Z") })).allowed).toBe(true);
    expect(dated.authorise(req({ at: AT })).reason).toBe("expired");
    expect(dated.authorise(req({ at: new Date("2026-01-01T00:00:00Z") })).reason).toBe(
      "not_yet_effective",
    );
    const revoked = new EntitlementRegistry([{ ...P1, status: "revoked" }]);
    expect(revoked.authorise(req()).reason).toBe("status_denies");
  });
  test("requireEntitlement throws with the full decision attached", () => {
    try {
      requireEntitlement(registry, req({ provider: "yahoo_chart" }));
      throw new Error("expected a denial");
    } catch (e) {
      expect(e).toBeInstanceOf(EntitlementDenied);
      expect((e as EntitlementDenied).decision.evaluated.length).toBeGreaterThan(0);
    }
  });
});

describe("registry invariants (validated on load)", () => {
  test("17: approved_commercial without contract evidence is refused", () => {
    const bad: Entitlement = {
      ...P1,
      id: "c1",
      status: "approved_commercial",
      scope: { kind: "tenant_all" },
      profiles: ["commercial"],
      evidence: { kind: "provider_statement", ref: "an email", checkedAt: "2026-11-22" },
    };
    expect(() => new EntitlementRegistry([bad])).toThrow(RegistryError);
    const good = {
      ...bad,
      evidence: { kind: "contract" as const, ref: "signed order form #1", checkedAt: "2026-11-22" },
    };
    const r = new EntitlementRegistry([good]);
    expect(r.authorise(req({ profile: "commercial", userId: "any-tenant-user" })).allowed).toBe(
      true,
    );
  });
  test("a personal approval cannot rest on a search snippet or grant customer display", () => {
    expect(
      () =>
        new EntitlementRegistry([
          { ...P1, evidence: { kind: "search_snippet", ref: "x", checkedAt: "2026-11-22" } },
        ]),
    ).toThrow(/cannot approve personal use/);
    expect(() => new EntitlementRegistry([{ ...P1, operations: ["display_customer"] }])).toThrow(
      RegistryError,
    );
    expect(() => new EntitlementRegistry([{ ...P1, profiles: ["commercial"] }])).toThrow(
      RegistryError,
    );
    expect(() => new EntitlementRegistry([{ ...P1, scope: { kind: "tenant_all" } }])).toThrow(
      RegistryError,
    );
  });
  test("18: synthetic_only applies only to synthetic data", () => {
    expect(
      () => new EntitlementRegistry([{ ...SYNTHETIC_ENTITLEMENT, provider: "binance_vision" }]),
    ).toThrow(/only to provider "synthetic"/);
    expect(
      registry.authorise(
        req({
          provider: "synthetic",
          profile: "development",
          userId: undefined as unknown as string,
        }),
      ).allowed,
    ).toBe(true);
    expect(registry.authorise(req({ provider: "synthetic", profile: "commercial" })).reason).toBe(
      "profile_not_granted",
    );
  });
  test("duplicate ids are refused", () => {
    expect(() => new EntitlementRegistry([P1, P1])).toThrow(/duplicate/);
  });
});
