/**
 * TESTS ONLY: a custodian with a key made on the spot, and the seals they would sign. The real one
 * signs with scripts/ops/deletion-seal.ts; replay-drill.ts goes that way.
 */
import { generateKeyPairSync, sign } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  sealBody,
  sealName,
  sealText,
  type Seal,
} from "../../supabase/functions/account-data/witness.ts";

export function custodian(project: string) {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const key = publicKey.export({ type: "spki", format: "der" }).subarray(-32).toString("base64");
  /** File name and text of a signed seal. Without changes: the first, before any deletion. */
  const seal = (change: Partial<Seal> = {}): [string, string] => {
    const made: Seal = {
      version: 1,
      no: 1,
      project,
      made_at: new Date().toISOString(),
      previous: null,
      checkpoint: "c".repeat(64),
      deletions: 0,
      last: null,
      ...change,
    };
    const signature = sign(null, Buffer.from(sealBody(made)), privateKey).toString("base64");
    return [sealName(made.no), sealText(made, signature)];
  };
  return { key, seal };
}

/** A folder as the operator's tool takes it, with a first seal, and the options that name it. */
export function witnessFolder(project: string) {
  const dir = mkdtempSync(join(tmpdir(), "ff-witness-"));
  const by = custodian(project);
  writeFileSync(join(dir, by.seal()[0]), by.seal()[1]);
  return { ...by, dir, args: ["--witness", dir, "--key", by.key, "--max-age", "24"] };
}
