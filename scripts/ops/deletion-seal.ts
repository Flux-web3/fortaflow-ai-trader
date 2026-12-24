/**
 * Sign a checkpoint of the deletion history. For the custodian, on a computer of their own: it needs
 * no network, and nothing here can reach FortaFlow. docs/operations/account-data-runbook.md says when.
 *
 *   bun scripts/ops/deletion-seal.ts key  --out FILE
 *       make the key pair. FILE is the private key, locked with the passphrase; the public key is printed.
 *   bun scripts/ops/deletion-seal.ts sign --private FILE --checkpoint FILE --fingerprint HEX --out DIR
 *           (--first | --last-checkpoint FILE --last-seal FILE) [--accept-missing NUMBER]
 *       compare the checkpoint with the last one this custodian signed, then sign it.
 *   bun scripts/ops/deletion-seal.ts check --key PUBLIC --seal FILE [--checkpoint FILE]
 *
 * The operator makes checkpoints and the custodian signs them; one person must not do both. The
 * fingerprint reaches the custodian another way than the file, by telephone for example.
 *
 * The passphrase comes from DELETION_SEAL_PASSPHRASE, never from the command line.
 */
import {
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  sign,
  type KeyObject,
} from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { parseArgs } from "node:util";
import { historyProblems, missingNumbers } from "../../supabase/functions/account-data/history.ts";
import {
  PUBLIC_KEY,
  readSeal,
  sealBody,
  sealName,
  sealText,
  sha256,
  signedBy,
  type Seal,
} from "../../supabase/functions/account-data/witness.ts";
import { compareWith, fingerprintOf, openCheckpoint, recordsIn } from "./deletion-checkpoint.ts";

export class Refused extends Error {}
const refuse = (why: string): never => {
  throw new Refused(why);
};
const MIN_PASSPHRASE = 16;

const publicOf = (key: KeyObject) =>
  createPublicKey(key).export({ type: "spki", format: "der" }).subarray(-32).toString("base64");

/** What a checkpoint's own records say: how many deletions, and which is the last. */
export function coverage(records: Record<string, string>): Pick<Seal, "deletions" | "last"> {
  const all = recordsIn(records);
  const last = all.reduce<(typeof all)[number] | null>(
    (a, b) => (a && Number(a["deletion_no"]) >= Number(b["deletion_no"]) ? a : b),
    null,
  );
  return {
    deletions: new Set(all.map((r) => r.id)).size,
    last: last && { no: Number(last["deletion_no"]), chain: String(last["chain"]) },
  };
}

async function main(argv: string[]) {
  const { values: o, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      out: { type: "string" },
      private: { type: "string" },
      key: { type: "string" },
      seal: { type: "string" },
      checkpoint: { type: "string" },
      fingerprint: { type: "string" },
      first: { type: "boolean", default: false },
      "last-checkpoint": { type: "string" },
      "last-seal": { type: "string" },
      "accept-missing": { type: "string", multiple: true, default: [] },
    },
  });
  const [command, ...rest] = positionals;
  if (rest.length > 0) refuse(`Unexpected: ${rest.join(" ")}`);
  const passphrase = () => {
    const text = process.env["DELETION_SEAL_PASSPHRASE"] ?? "";
    if (text.length < MIN_PASSPHRASE) {
      refuse(`DELETION_SEAL_PASSPHRASE needs ${MIN_PASSPHRASE} characters or more.`);
    }
    return text;
  };
  const file = (path: string | undefined, what: string) =>
    readFileSync(path ?? refuse(`Give --${what}.`), "utf8");

  if (command === "key") {
    const out = o.out ?? refuse("Give --out with the file for the private key.");
    if (existsSync(out)) refuse(`${out} exists. A key is never replaced.`);
    const { privateKey } = generateKeyPairSync("ed25519");
    const locked = { cipher: "aes-256-cbc", passphrase: passphrase() };
    writeFileSync(out, privateKey.export({ type: "pkcs8", format: "pem", ...locked }), {
      mode: 0o600,
      flag: "wx",
    });
    console.log(
      `OK       The private key is in ${out}. Whoever has it and the passphrase can sign: keep them apart, and away from the stores, the database and the operator.\n` +
        `         Public key, for "key" in DELETION_WITNESS and --key of the tools:\n         ${publicOf(privateKey)}`,
    );
    return;
  }

  const sealIn = (path: string | undefined, what: string) => {
    const text = file(path, what);
    const { seal, signature } = readSeal(basename(path!), text);
    return { text, seal, signature };
  };

  if (command === "check") {
    const key = PUBLIC_KEY.test(o.key ?? "") ? o.key! : refuse("Give --key with the public key.");
    const { seal, signature } = sealIn(o.seal, "seal");
    if (!(await signedBy(key, seal, signature))) refuse("This seal is not signed with that key.");
    if (o.checkpoint && fingerprintOf(file(o.checkpoint, "checkpoint")) !== seal.checkpoint) {
      refuse("This seal is for another checkpoint.");
    }
    console.log(`OK       ${JSON.stringify(seal)}`);
    return;
  }
  if (command !== "sign") refuse("Say key, sign or check.");

  const out = o.out ?? refuse("Give --out with the folder for the seal.");
  const privateKey = (() => {
    try {
      return createPrivateKey({ key: file(o.private, "private"), passphrase: passphrase() });
    } catch (error) {
      if (error instanceof Refused) throw error;
      return refuse("The private key does not open with this passphrase.");
    }
  })();
  const text = file(o.checkpoint, "checkpoint");
  const print = o.fingerprint ?? refuse("Give --fingerprint as the operator told it.");
  const now = await openCheckpoint(text, print);

  if (o.first === Boolean(o["last-seal"] || o["last-checkpoint"])) {
    refuse("Give --last-checkpoint and --last-seal, or --first if nothing was ever signed.");
  }
  let previous: { seal: Seal; text: string } | null = null;
  if (!o.first) {
    const last = sealIn(o["last-seal"], "last-seal");
    if (!(await signedBy(publicOf(privateKey), last.seal, last.signature))) {
      // After a change of keys: --first is not right either, because the numbers go on.
      console.log(
        "WARNING  The last seal was signed with another key. That is right only just after a new key.",
      );
    }
    if (last.seal.project !== now.project) refuse(`The last seal is for ${last.seal.project}.`);
    if (Date.parse(now.made_at) <= Date.parse(last.seal.made_at)) {
      refuse("This checkpoint is not newer than the last one that was signed.");
    }
    const before = await openCheckpoint(
      file(o["last-checkpoint"], "last-checkpoint"),
      last.seal.checkpoint,
    );
    const { missing, changed } = compareWith(before, new Map(Object.entries(now.records)));
    if (missing.length + changed.length > 0) {
      refuse(
        `Do not sign. Since the last checkpoint records were removed or changed: ${[...missing, ...changed].join(", ")}`,
      );
    }
    previous = last;
  }
  if (Date.parse(now.made_at) > Date.now() + 5 * 60_000)
    refuse("The checkpoint is from the future.");
  const records = recordsIn(now.records);
  const unfit = await historyProblems(records);
  if (unfit.length > 0) {
    refuse(
      `Do not sign. The history does not fit: ${unfit.map((p) => `${p.no} ${p.problem}`).join(", ")}`,
    );
  }
  const gap = missingNumbers(records).find((no) => !o["accept-missing"].includes(String(no)));
  if (gap) refuse(`Do not sign. Deletion ${gap} has no record.`);

  const seal: Seal = {
    version: 1,
    no: (previous?.seal.no ?? 0) + 1,
    project: now.project,
    made_at: now.made_at,
    previous: previous && (await sha256(previous.text)),
    checkpoint: fingerprintOf(text),
    ...coverage(now.records),
  };
  const signature = sign(null, Buffer.from(sealBody(seal)), privateKey).toString("base64");
  const path = join(out, sealName(seal.no));
  writeFileSync(path, sealText(seal, signature), { flag: "wx" });
  console.log(
    `OK       ${path}: ${seal.deletions} deletions, the last is number ${seal.last?.no ?? 0}, read on ${seal.made_at}.\n` +
      `         Keep this file and the checkpoint. The next one is compared with them.`,
  );
}

if (import.meta.main) {
  main(process.argv.slice(2)).catch((error: unknown) => {
    console.error(
      error instanceof Refused
        ? `REFUSED  ${error.message}`
        : `FAILED   ${(error as Error).message}`,
    );
    process.exit(error instanceof Refused ? 2 : 1);
  });
}
