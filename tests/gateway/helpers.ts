/**
 * Shared fixtures for the FFB-134 gateway tests. Everything here is SIMULATED: a fake broker,
 * a fake ingest that applies the real connector mappers. None of it proves anything about a
 * real broker, a real MT5 terminal or the deployed Edge Function.
 */
import { mock } from "bun:test";

mock.module("npm:@supabase/supabase-js@2.112.3", () => ({
  createClient: () => {
    throw new Error("gateway tests must never construct a real Supabase client");
  },
}));

const { dealRow, orderRow, positionRow } =
  await import("../../supabase/functions/connector/ingest-rows.ts");
const { accountRow } = await import("../../supabase/functions/connector/ingest-map.ts");

import {
  generateGatewayKeyPair,
  importGatewayPrivateKey,
  importGatewayPublicKey,
  sealForGateway,
} from "../../supabase/functions/integrations/core/gatewaySeal";
import { MemoryControlPlane } from "../../gateway/src/controlPlane";
import { GatewayError } from "../../gateway/src/model";
import type {
  HeartbeatBody,
  IngestBody,
  IngestPort,
  IngestReceipt,
} from "../../gateway/src/ingest";
import { SimulatedBroker, type SimAccount } from "../../gateway/src/simulated";

export { accountRow, dealRow, orderRow, positionRow };

export const NOW = Date.UTC(2026, 10, 30, 12, 0, 0);
export const DAY = 86_400_000;
export const SERVER = "FortaSim-Demo";
export const OFFSET = 7200; // broker server clock is UTC+2

export async function sha256Hex(text: string): Promise<string> {
  const d = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
  return Array.from(d, (b) => b.toString(16).padStart(2, "0")).join("");
}

/** Server-time epoch seconds for a UTC instant. */
export const srv = (utcMs: number) => Math.floor(utcMs / 1000) + OFFSET;

export function account(login: string, over: Partial<SimAccount> = {}): SimAccount {
  return {
    server: SERVER,
    login,
    investorPassword: `inv-${login}-S3cret!`,
    masterPassword: `master-${login}-Tr4de!`,
    currency: "USD",
    balance: 10_000,
    equity: 10_150,
    positions: [
      {
        ticket: "9001",
        identifier: "9001",
        time: srv(NOW - 2 * DAY),
        timeMsc: srv(NOW - 2 * DAY) * 1000,
        type: 0,
        volume: 0.5,
        priceOpen: 1.08,
        priceCurrent: 1.083,
        swap: -1.2,
        profit: 150,
        sl: 0,
        tp: 1.1,
        symbol: "EURUSD",
        comment: "",
        externalId: "",
        magic: 0,
        reason: 0,
      },
      // Hedging account: a second position on the same symbol, opposite side.
      {
        ticket: "9002",
        identifier: "9002",
        time: srv(NOW - DAY),
        timeMsc: srv(NOW - DAY) * 1000,
        type: 1,
        volume: 0.2,
        priceOpen: 1.085,
        priceCurrent: 1.083,
        swap: 0,
        profit: 4,
        sl: 1.09,
        tp: 0,
        symbol: "EURUSD",
        comment: "",
        externalId: "",
        magic: 0,
        reason: 0,
      },
    ],
    openOrders: [
      {
        ticket: "7001",
        positionId: "0",
        positionById: "0",
        timeSetup: srv(NOW - DAY),
        timeSetupMsc: srv(NOW - DAY) * 1000,
        type: 2,
        state: 1,
        volumeInitial: 1,
        volumeCurrent: 1,
        priceOpen: 1.07,
        priceCurrent: 1.083,
        sl: 0,
        tp: 0,
        priceStoplimit: 0,
        symbol: "EURUSD",
        comment: "",
        externalId: "",
        magic: 0,
        reason: 0,
        typeTime: 0,
        typeFilling: 0,
      },
    ],
    historyOrders: [
      {
        ticket: "6001",
        positionId: "8001",
        positionById: "0",
        timeSetup: srv(NOW - 40 * DAY),
        timeDone: srv(NOW - 40 * DAY),
        type: 0,
        state: 4,
        volumeInitial: 1,
        volumeCurrent: 0,
        priceOpen: 1.05,
        priceCurrent: 1.05,
        sl: 0,
        tp: 0,
        priceStoplimit: 0,
        symbol: "EURUSD",
        comment: "",
        externalId: "",
        magic: 0,
        reason: 0,
        typeTime: 0,
        typeFilling: 0,
        time: srv(NOW - 40 * DAY),
      },
    ],
    deals: [
      {
        ticket: "5000",
        order: "0",
        positionId: "0",
        time: srv(NOW - 60 * DAY),
        timeMsc: srv(NOW - 60 * DAY) * 1000,
        type: 2,
        entry: 0,
        volume: 0,
        price: 0,
        commission: 0,
        swap: 0,
        profit: 10_000,
        fee: 0,
        symbol: "",
        comment: "deposit",
        externalId: "",
        magic: 0,
        reason: 0,
      },
      {
        ticket: "5001",
        order: "6001",
        positionId: "8001",
        time: srv(NOW - 40 * DAY),
        timeMsc: srv(NOW - 40 * DAY) * 1000,
        type: 0,
        entry: 0,
        volume: 1,
        price: 1.05,
        commission: -3.5,
        swap: 0,
        profit: 0,
        fee: 0,
        symbol: "EURUSD",
        comment: "",
        externalId: "",
        magic: 0,
        reason: 0,
      },
      {
        ticket: "5002",
        order: "6002",
        positionId: "8001",
        time: srv(NOW - 10 * DAY),
        timeMsc: srv(NOW - 10 * DAY) * 1000,
        type: 1,
        entry: 1,
        volume: 1,
        price: 1.07,
        commission: -3.5,
        swap: -2,
        profit: 200,
        fee: 0,
        symbol: "EURUSD",
        comment: "",
        externalId: "",
        magic: 0,
        reason: 0,
      },
    ],
    ...over,
  };
}

/** Stored rows, keyed exactly like the real ingest (user-scoped). */
export interface Stored {
  accounts: Map<string, Record<string, unknown>>;
  positions: Map<string, Record<string, unknown>>;
  orders: Map<string, Record<string, unknown>>;
  deals: Map<string, Record<string, unknown>>;
}

/**
 * A fake of `supabase/functions/connector` ingest: resolves the device by token hash (401
 * if unknown or revoked), stamps tenancy from the device, upserts with the REAL mappers on
 * the real conflict keys, and prunes positions only on a final push that includes the key.
 */
export class FakeIngest implements IngestPort {
  readonly stored: Stored = {
    accounts: new Map(),
    positions: new Map(),
    orders: new Map(),
    deals: new Map(),
  };
  readonly heartbeats: Array<{ userId: string; connectionId: string; body: HeartbeatBody }> = [];
  readonly bodies: IngestBody[] = [];
  failNext = 0;
  constructor(private readonly store: MemoryControlPlane) {}

  private async device(token: string) {
    const hash = await sha256Hex(token);
    for (const [connectionId, d] of this.store.devices) {
      if (d.tokenHash === hash && d.revokedAt === null) {
        const c = this.store.connections.get(connectionId)!;
        return { userId: c.userId, connectionId };
      }
    }
    throw new GatewayError("revoked", "401", false);
  }

  async heartbeat(token: string, body: HeartbeatBody): Promise<void> {
    const d = await this.device(token);
    this.heartbeats.push({ ...d, body });
  }

  async ingest(token: string, body: IngestBody): Promise<IngestReceipt> {
    if (this.failNext > 0) {
      this.failNext -= 1;
      throw new GatewayError("ingest_unavailable", "503", true);
    }
    const d = await this.device(token);
    this.bodies.push(body);
    const now = new Date(NOW).toISOString();
    const k = (...parts: unknown[]) => [d.userId, d.connectionId, ...parts].join("|");
    const accepted = { account: 0, positions: 0, orders: 0, deals: 0 };
    if (body.account) {
      const row = accountRow(body.account, now);
      if (row) {
        this.stored.accounts.set(k(row["external_id"]), { ...row, user_id: d.userId });
        accepted.account = 1;
      }
    }
    for (const p of body.positions ?? []) {
      const row = positionRow(p, now);
      if (row) {
        this.stored.positions.set(k(row["provider_symbol"], row["side"], p["ticket"]), {
          ...row,
          user_id: d.userId,
          ticket: p["ticket"],
        });
        accepted.positions += 1;
      }
    }
    for (const o of body.orders) {
      const row = orderRow(o, now);
      if (row) {
        this.stored.orders.set(k(row["external_id"]), { ...row, user_id: d.userId });
        accepted.orders += 1;
      }
    }
    for (const x of body.deals) {
      const row = dealRow(x, now);
      if (row) {
        this.stored.deals.set(k(row["external_id"]), { ...row, user_id: d.userId });
        accepted.deals += 1;
      }
    }
    if (body.final && Array.isArray(body.positions)) {
      const keep = new Set(body.positions.map((p) => String(p["ticket"])));
      for (const [key, row] of this.stored.positions) {
        if (key.startsWith(`${d.userId}|${d.connectionId}|`) && !keep.has(String(row["ticket"]))) {
          this.stored.positions.delete(key);
        }
      }
    }
    return { accepted };
  }
}

export async function keys() {
  const pair = await generateGatewayKeyPair();
  return {
    pub: await importGatewayPublicKey(pair.publicJwk),
    priv: await importGatewayPrivateKey(pair.privateJwk),
    pair,
  };
}

export function broker(...accounts: SimAccount[]): SimulatedBroker {
  const b = new SimulatedBroker();
  b.addServer(SERVER, OFFSET);
  for (const a of accounts) b.addAccount(a);
  b.now = () => NOW;
  return b;
}

let n = 0;
export const uuid = () => `${String(++n).padStart(8, "0")}-1111-4111-8111-${"a".repeat(12)}`;

/** The customer side of connecting: what the Edge action + SQL functions do. */
export async function connect(
  store: MemoryControlPlane,
  pub: Awaited<ReturnType<typeof keys>>["pub"],
  input: {
    userId: string;
    login: string;
    password: string;
    server?: string;
    connectionId?: string;
  },
  now = NOW,
): Promise<string> {
  const connectionId = input.connectionId ?? uuid();
  const server = input.server ?? SERVER;
  store.createConnection(
    {
      connectionId,
      userId: input.userId,
      platform: "mt5",
      server,
      login: input.login,
      consentAt: new Date(now).toISOString(),
      consentVersion: "mt-managed-readonly-v1",
      createdAt: new Date(now).toISOString(),
    },
    now,
  );
  const binding = {
    connectionId,
    userId: input.userId,
    server,
    login: input.login,
    purpose: "mt5-investor-readonly" as const,
  };
  store.storeCredential(connectionId, {
    sealed: await sealForGateway(pub, { investorPassword: input.password }, binding),
    binding,
  });
  return connectionId;
}
