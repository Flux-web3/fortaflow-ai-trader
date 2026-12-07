/**
 * FFB-134 — the credential seal. The Edge tier can seal but never open; the gateway opens only
 * for the exact connection, user, server, login and read-only purpose it was sealed for.
 */
import { describe, expect, test } from "bun:test";

import {
  GatewaySealError,
  importGatewayPublicKey,
  openInGateway,
  sealForGateway,
  type GatewayBinding,
} from "../../supabase/functions/integrations/core/gatewaySeal";
import { keys } from "./helpers";

const binding: GatewayBinding = {
  connectionId: "11111111-1111-4111-8111-111111111111",
  userId: "22222222-2222-4222-8222-222222222222",
  server: "FortaSim-Demo",
  login: "5551234",
  purpose: "mt5-investor-readonly",
};

describe("gateway seal", () => {
  test("round trip for the exact binding", async () => {
    const { pub, priv } = await keys();
    const sealed = await sealForGateway(pub, { investorPassword: "inv-S3cret!" }, binding);
    expect(sealed.ciphertext.startsWith("g1.")).toBe(true);
    expect(sealed.keyVersion).toMatch(/^[0-9a-f]{12}$/);
    expect(sealed.keyVersion).toBe(priv.fingerprint);
    expect(JSON.stringify(sealed)).not.toContain("inv-S3cret!");
    expect(await openInGateway(priv, sealed, binding)).toEqual({ investorPassword: "inv-S3cret!" });
  });

  test("a blob moved to another connection, user, server or login does not open", async () => {
    const { pub, priv } = await keys();
    const sealed = await sealForGateway(pub, { investorPassword: "x-1234" }, binding);
    for (const k of ["connectionId", "userId", "server", "login"] as const) {
      await expect(
        openInGateway(priv, sealed, { ...binding, [k]: `${binding[k]}0` }),
      ).rejects.toThrow(GatewaySealError);
    }
  });

  test("a trade-capable purpose cannot be sealed or opened by the read-only build", async () => {
    const { pub, priv } = await keys();
    const bad = { ...binding, purpose: "mt5-trade-execution" } as unknown as GatewayBinding;
    await expect(sealForGateway(pub, { p: "x" }, bad)).rejects.toThrow(GatewaySealError);
    const sealed = await sealForGateway(pub, { p: "xxxx" }, binding);
    await expect(openInGateway(priv, sealed, bad)).rejects.toThrow(GatewaySealError);
  });

  test("tampering, a wrong key, or another key version all fail the same way", async () => {
    const a = await keys();
    const b = await keys();
    const sealed = await sealForGateway(a.pub, { investorPassword: "secret-pw" }, binding);
    const [f, epk, ct] = sealed.ciphertext.split(".");
    const flipped = `${f}.${epk}.${ct!.slice(0, -4)}${ct!.slice(-4) === "AAAA" ? "BBBB" : "AAAA"}`;
    await expect(
      openInGateway(a.priv, { ...sealed, ciphertext: flipped }, binding),
    ).rejects.toThrow(GatewaySealError);
    await expect(openInGateway(b.priv, sealed, binding)).rejects.toThrow(GatewaySealError);
    await expect(
      openInGateway(b.priv, { ...sealed, keyVersion: b.priv.fingerprint }, binding),
    ).rejects.toThrow(GatewaySealError);
    const err = await openInGateway(b.priv, sealed, binding).catch((e: Error) => e.message);
    expect(err).toBe("The sealed credential could not be opened.");
  });

  test("every seal uses a fresh ephemeral key and IV", async () => {
    const { pub } = await keys();
    const s1 = await sealForGateway(pub, { investorPassword: "same-password" }, binding);
    const s2 = await sealForGateway(pub, { investorPassword: "same-password" }, binding);
    expect(s1.ciphertext).not.toBe(s2.ciphertext);
    expect(s1.iv).not.toBe(s2.iv);
  });

  test("the Edge tier refuses a private key where the public key belongs", async () => {
    const { pair } = await keys();
    await expect(importGatewayPublicKey(pair.privateJwk)).rejects.toThrow(/PUBLIC JWK/);
    // And with only the public key there is no API to open anything: the open path needs a
    // GatewayPrivateKey, which `importGatewayPublicKey` cannot produce.
    const pub = await importGatewayPublicKey(pair.publicJwk);
    expect(pub.key.usages).toEqual([]);
  });

  test("empty binding fields are refused", async () => {
    const { pub } = await keys();
    await expect(sealForGateway(pub, { p: "x" }, { ...binding, login: " " })).rejects.toThrow(
      GatewaySealError,
    );
  });
});
