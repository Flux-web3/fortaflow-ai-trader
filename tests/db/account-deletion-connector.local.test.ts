/**
 * Where SPR-09's self-service deletion (0029, `account-data`) meets the MetaTrader 5 disconnect
 * (0031): an account is deleted while its own paired computers are sending. The deletion code,
 * the `connector` and `integrations` functions, Auth, Storage and Postgres are all real.
 */
import { memoryStore, memoryWitness } from "./memory-store.ts";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { join } from "node:path";
import type { SupabaseClient } from "@supabase/supabase-js";
import { deleteAccount, type DeletionPorts } from "../../supabase/functions/account-data/core.ts";
import type { RecordStore } from "../../supabase/functions/account-data/records.ts";
import { configured, startEdge, type TestUser } from "./edge-harness.ts";
import type { Witness } from "../../supabase/functions/account-data/witness.ts";

const { deletionPorts } = (await import(
  join(import.meta.dir, "../../supabase/functions/account-data/adapter.ts")
)) as {
  deletionPorts: (
    db: SupabaseClient,
    remove: (id: string) => Promise<void>,
    stores: readonly RecordStore[],
    witness: Witness,
  ) => DeletionPorts;
};
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);

(configured ? describe : describe.skip)("deleting an account whose computers are sending", () => {
  let edge: Awaited<ReturnType<typeof startEdge>>;
  beforeAll(async () => {
    edge = await startEdge();
  });
  afterAll(() => edge?.stop());

  const pair = async (user: TestUser): Promise<string> => {
    const { body } = await edge.api(user, {
      action: "connect",
      providerId: "metatrader5",
      credentials: {},
    });
    const { code } = (
      await edge.api(user, { action: "connector-pair", connectionId: body.connectionId })
    ).body;
    const device = { label: "Desk PC", platform: "mt5" };
    return (await edge.connector(null, { action: "pair", code, device })).body.deviceToken;
  };
  const push = (n: number) => {
    const now = new Date().toISOString();
    return {
      action: "ingest",
      runId: `run-${n}`,
      window: { from: now, to: now },
      final: true,
      account: { login: 555, server: "Demo", currency: "USD", balance: n, equity: n },
      positions: [{ ticket: n * 10 + 1, symbol: `POS${n}`, type: 0, volume: 1, priceOpen: 1.1 }],
      orders: [{ ticket: n * 10 + 2, symbol: "EURUSD", type: 0, volumeInitial: 1 }],
      deals: [
        { ticket: n * 10 + 3, symbol: "EURUSD", type: 0, volume: 1, price: 1.1, time: 1.7e9 },
      ],
    };
  };
  const outside = [memoryStore(), memoryStore()];
  const witness = memoryWitness("this project");
  const remove = (user: TestUser) =>
    deleteAccount(
      deletionPorts(
        edge.service,
        () => Promise.reject(new Error("no bridge client")),
        [...outside],
        witness,
      ),
      user.id,
      { proceedWithoutRemote: false },
    );

  test("it completes first time, leaves nothing, and every computer is refused", async () => {
    let refused = 0; // while the deletion was still running
    const first: string[] = [];
    for (let round = 0; round < 4; round += 1) {
      await Promise.all(
        Array.from({ length: 6 }, async (_, i) => {
          const user = await edge.user();
          const token = await pair(user);
          const image = await user.client.storage
            .from("journal-images")
            .upload(`${user.id}/a.png`, PNG, { contentType: "image/png" });
          expect(image.error).toBeNull();
          // However long the deletion takes, somebody is sending from before it to after it.
          let running = true;
          const senders = Array.from({ length: 6 }, async (_, n) => {
            while (running) {
              const { status } = await edge.connector(token, push(n + 1));
              if (running && status !== 200) refused += 1;
            }
          });
          await Bun.sleep(i * 12);
          const result = await remove(user);
          running = false;
          first.push(result.reason ?? result.status);
          await Promise.all(senders);
          for (let n = 0; n < 5 && (await remove(user)).status !== "completed"; n += 1);
          const left = await edge.service.rpc("account_footprint", { p_user: user.id });
          expect(left.data).toEqual({});
          expect((await edge.connector(token, push(9))).status).toBe(401);
        }),
      );
    }
    expect(refused).toBeGreaterThan(0); // the pushes really overlapped the deletion
    expect(first).toEqual(first.map(() => "completed"));
  }, 60_000);
});
