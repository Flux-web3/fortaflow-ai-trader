/**
 * FFB-134 — the customer-facing Edge actions for the FortaFlow-managed MT5 gateway.
 */
import { describe, expect, test } from "bun:test";

import {
  managedConnectAction,
  managedRevokeAction,
  type ManagedContext,
  type ManagedGatewayPort,
} from "../../supabase/functions/integrations/actions/managed";
import {
  generateGatewayKeyPair,
  importGatewayPrivateKey,
  openInGateway,
  type GatewaySealed,
} from "../../supabase/functions/integrations/core/gatewaySeal";

const USER = "aaaaaaaa-0000-4000-8000-00000000000a";
const CONN = "cccccccc-0000-4000-8000-00000000000c";
const PW = "inv-Edge-S3cret!";

async function harness(over: Partial<ManagedGatewayPort> = {}) {
  const pair = await generateGatewayKeyPair();
  const calls: string[] = [];
  const logs: string[] = [];
  let stored: GatewaySealed | null = null;
  const port: ManagedGatewayPort = {
    create: async (i) => {
      calls.push(`create:${i.server}:${i.login}:${i.consentVersion}`);
      return CONN;
    },
    storeCredential: async (id, s) => {
      calls.push(`store:${id}`);
      stored = s;
    },
    revoke: async (id) => {
      calls.push(`revoke:${id}`);
      return true;
    },
    remove: async (id) => {
      calls.push(`remove:${id}`);
      return true;
    },
    ...over,
  };
  const ctx = (
    body: Record<string, unknown>,
    jwk: string | null = JSON.stringify(pair.publicJwk),
  ): ManagedContext => ({
    caller: { userId: USER },
    body,
    config: jwk === null ? {} : { mtGatewaySealPublicJwk: jwk },
    log: { info: (m, f) => logs.push(`${m} ${JSON.stringify(f ?? {})}`) },
    port,
  });
  return { pair, calls, logs, ctx, stored: () => stored };
}

const valid = {
  platform: "mt5",
  server: "FortaSim-Demo",
  login: "5551234",
  investorPassword: PW,
  consent: true,
};

describe("managed-connect", () => {
  test("creates, seals to the gateway key (bound to the caller), stores — and returns no secret", async () => {
    const h = await harness();
    const out = await managedConnectAction(h.ctx({ ...valid, userId: "someone-else" }));
    expect(out).toEqual({ connectionId: CONN, state: "pending" });
    expect(h.calls).toEqual([
      `create:FortaSim-Demo:5551234:mt-managed-readonly-v1`,
      `store:${CONN}`,
    ]);
    const sealed = h.stored()!;
    expect(JSON.stringify(sealed)).not.toContain(PW);
    const priv = await importGatewayPrivateKey(h.pair.privateJwk);
    // Bound to the JWT user, not the body's `userId`.
    expect(
      await openInGateway(priv, sealed, {
        connectionId: CONN,
        userId: USER,
        server: "FortaSim-Demo",
        login: "5551234",
        purpose: "mt5-investor-readonly",
      }),
    ).toEqual({ investorPassword: PW });
    await expect(
      openInGateway(priv, sealed, {
        connectionId: CONN,
        userId: "someone-else",
        server: "FortaSim-Demo",
        login: "5551234",
        purpose: "mt5-investor-readonly",
      }),
    ).rejects.toThrow();
    expect(JSON.stringify(out) + h.logs.join()).not.toContain(PW);
  });

  test("refuses any master/trading password field outright", async () => {
    const h = await harness();
    for (const f of ["password", "masterPassword", "tradingPassword"]) {
      await expect(managedConnectAction(h.ctx({ ...valid, [f]: "x" }))).rejects.toThrow(/INVESTOR/);
    }
    expect(h.calls).toEqual([]);
  });

  test("validates platform, server, login, password and consent before touching the database", async () => {
    const h = await harness();
    const bad: Array<[Record<string, unknown>, RegExp]> = [
      [{ ...valid, platform: "mt4" }, /MetaTrader 5/],
      [{ ...valid, server: "" }, /trade-server/],
      [{ ...valid, server: "Broker\nLive" }, /trade-server/],
      [{ ...valid, login: "12ab" }, /digits/],
      [{ ...valid, investorPassword: "" }, /investor/],
      [{ ...valid, investorPassword: "a\nb-cd" }, /investor/],
      [{ ...valid, consent: false }, /Consent/],
      [{ ...valid, consent: "yes" }, /Consent/],
    ];
    for (const [body, msg] of bad)
      await expect(managedConnectAction(h.ctx(body))).rejects.toThrow(msg);
    expect(h.calls).toEqual([]);
  });

  test("fails closed when the deployment has no gateway seal key", async () => {
    const h = await harness();
    await expect(managedConnectAction(h.ctx(valid, null))).rejects.toMatchObject({
      kind: "notSupported",
    });
    expect(h.calls).toEqual([]);
  });

  test("refuses a PRIVATE key configured where the public key belongs", async () => {
    const h = await harness();
    await expect(
      managedConnectAction(h.ctx(valid, JSON.stringify(h.pair.privateJwk))),
    ).rejects.toThrow(/PUBLIC/);
  });

  test("a failed credential store removes the half-created connection", async () => {
    const h = await harness({
      storeCredential: async () => {
        throw new Error(`db said no for ${PW}`);
      },
    });
    const err = await managedConnectAction(h.ctx(valid)).catch((e: Error) => e);
    expect(h.calls).toEqual([
      `create:FortaSim-Demo:5551234:mt-managed-readonly-v1`,
      `remove:${CONN}`,
    ]);
    expect(String((err as Error).message)).not.toContain(PW);
  });
});

describe("managed-revoke", () => {
  test("revoke by default; purge deletes; not-found and not-yours read the same", async () => {
    const h = await harness();
    expect(await managedRevokeAction(h.ctx({ connectionId: CONN }))).toEqual({
      revoked: true,
      purged: false,
    });
    expect(await managedRevokeAction(h.ctx({ connectionId: CONN, purge: true }))).toEqual({
      revoked: true,
      purged: true,
    });
    expect(h.calls).toEqual([`revoke:${CONN}`, `remove:${CONN}`]);
    await expect(managedRevokeAction(h.ctx({ connectionId: "not-a-uuid" }))).rejects.toThrow(
      /does not exist/,
    );
    const h2 = await harness({
      revoke: async () => {
        throw new Error("that connection does not exist");
      },
    });
    await expect(managedRevokeAction(h2.ctx({ connectionId: CONN }))).rejects.toThrow(
      /does not exist/,
    );
  });
});
