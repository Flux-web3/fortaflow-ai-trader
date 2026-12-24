/** The custodian's tool: what it signs, and what it must not (scripts/ops/deletion-seal.ts). */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fingerprintOf, writeCheckpoint } from "../../../scripts/ops/deletion-checkpoint.ts";
import { chainOf } from "../../../supabase/functions/account-data/history.ts";
import {
  recordName,
  recordOf,
  recordText,
} from "../../../supabase/functions/account-data/records.ts";
import { readSeal, sha256, signedBy } from "../../../supabase/functions/account-data/witness.ts";

const dir = mkdtempSync(join(tmpdir(), "ff-seal-"));
afterAll(() => rmSync(dir, { recursive: true }));
const at = (name: string) => join(dir, name);
const PASSPHRASE = "sixteen letters or more";

async function tool(args: string[], passphrase = PASSPHRASE) {
  const child = Bun.spawn(["bun", "scripts/ops/deletion-seal.ts", ...args], {
    env: { ...process.env, DELETION_SEAL_PASSPHRASE: passphrase },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, err, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { out: out + err, code };
}
async function newKey(name: string) {
  const { out } = await tool(["key", "--out", at(name)]);
  return /^ +([A-Za-z0-9+/]{43}=)$/m.exec(out)![1]!;
}
/** The first `count` deletions, always the same ones. */
async function records(count: number, change: Record<number, object> = {}) {
  const files: Record<string, string> = {};
  let before: string | null = null;
  for (let no = 1; no <= count; no += 1) {
    const row: Record<string, unknown> = {
      id: `00000000-0000-4000-8000-${String(no).padStart(12, "0")}`,
      subject_digest: String(no).repeat(64),
      status: "completed",
      deletion_no: no,
      deleting_at: "2026-01-01T00:00:00.000Z",
      previous_chain: before,
      ...change[no],
    };
    row["chain"] = await chainOf(recordOf(row));
    before = row["chain"] as string;
    const record = recordOf(row);
    files[recordName(record)] = await recordText(record);
  }
  return files;
}
let made = 0;
async function checkpoint(files: Record<string, string>, more: object = {}) {
  made += 1;
  const text = writeCheckpoint({
    project: "p.test",
    made_at: new Date(Date.now() - HOUR + made * 1000).toISOString(),
    previous: null,
    records: files,
    ...more,
  });
  const file = at(`checkpoint-${made}.json`);
  writeFileSync(file, text);
  return { file, print: fingerprintOf(text) };
}
const HOUR = 3_600_000;
type Made = Awaited<ReturnType<typeof checkpoint>>;
let folders = 0;
async function sign(
  now: Made,
  last: { made: Made; seal: string } | null,
  more: string[] = [],
  key = "key.pem",
  passphrase = PASSPHRASE,
) {
  folders += 1;
  const out = mkdtempSync(at(`out-${folders}-`));
  const answer = await tool(
    [
      ...[
        "sign",
        "--private",
        at(key),
        "--checkpoint",
        now.file,
        "--fingerprint",
        now.print,
        "--out",
        out,
      ],
      ...(last ? ["--last-checkpoint", last.made.file, "--last-seal", last.seal] : ["--first"]),
      ...more,
    ],
    passphrase,
  );
  return {
    ...answer,
    seal: join(out, `seal-${last ? Number(/seal-(\d+)\.json$/.exec(last.seal)![1]) + 1 : 1}.json`),
  };
}

describe("signing", async () => {
  const key = await newKey("key.pem");

  test("the private key is locked, readable by its owner only, and never replaced", async () => {
    expect(readFileSync(at("key.pem"), "utf8")).toStartWith(
      "-----BEGIN ENCRYPTED PRIVATE KEY-----",
    );
    expect(statSync(at("key.pem")).mode & 0o777).toBe(0o600);
    const [again, short] = await Promise.all([
      tool(["key", "--out", at("key.pem")]),
      tool(["key", "--out", at("short.pem")], "too short"),
    ]);
    expect([again.code, short.code]).toEqual([2, 2]);
  });

  test("a first and a second checkpoint, which the function accepts", async () => {
    const [one, two] = [await checkpoint(await records(1)), await checkpoint(await records(3))];
    const first = await sign(one, null);
    expect(first).toMatchObject({ code: 0 });
    const second = await sign(two, { made: one, seal: first.seal });
    expect(second).toMatchObject({ code: 0 });
    const text = readFileSync(second.seal, "utf8");
    const { seal, signature } = readSeal("seal-2.json", text);
    expect(seal).toMatchObject({
      no: 2,
      deletions: 3,
      checkpoint: two.print,
      previous: await sha256(readFileSync(first.seal, "utf8")),
    });
    expect(seal.last?.no).toBe(3);
    expect(await signedBy(key, seal, signature)).toBe(true);
    // Nothing about a person: no digest, no address, no receipt id.
    expect(text).not.toMatch(/1{64}|2{64}|3{64}|00000000-0000/);
    const check = (...more: string[]) =>
      tool(["check", "--key", key, "--seal", second.seal, ...more]);
    const [good, other] = await Promise.all([
      check("--checkpoint", two.file),
      check("--checkpoint", one.file),
    ]);
    expect([good.code, other.code]).toEqual([0, 2]);
  }, 20_000);

  test("what it does not sign", async () => {
    const whole = await records(3);
    const names = Object.keys(whole);
    const without = (no: number) =>
      Object.fromEntries(Object.entries(whole).filter(([name]) => name !== names[no - 1]));
    const old = await checkpoint(await records(1), {
      made_at: new Date(Date.now() - 9 * HOUR).toISOString(),
    });
    const before = await checkpoint(whole);
    const last = { made: before, seal: (await sign(before, null)).seal };
    const later = () => checkpoint(whole);
    const all: [string, Promise<{ out: string; code: number }>, RegExp][] = [
      ["the latest removed", sign(await checkpoint(without(3)), last), /removed or changed/],
      [
        "one in the middle removed",
        sign(await checkpoint(without(2)), null),
        /does not fit|has no record/,
      ],
      ["rolled back", sign(old, last), /not newer/],
      ["the same again", sign(before, last), /not newer/],
      [
        "another history of the same length",
        sign(await checkpoint(await records(3, { 2: { subject_digest: "9".repeat(64) } })), last),
        /removed or changed/,
      ],
      [
        "another project",
        sign(await checkpoint(whole, { project: "q.test" }), last),
        /is for p\.test/,
      ],
      [
        "from the future",
        sign(await checkpoint(whole, { made_at: new Date(Date.now() + HOUR).toISOString() }), last),
        /future/,
      ],
      [
        "a fingerprint that is not the one told",
        sign({ ...(await later()), print: "0".repeat(64) }, last),
        /fingerprint/i,
      ],
      [
        "another last checkpoint",
        sign(await later(), { made: old, seal: last.seal }),
        /fingerprint/i,
      ],
      [
        "a wrong passphrase",
        sign(await later(), last, [], "key.pem", "not the passphrase!"),
        /does not open/,
      ],
      ["--first and a last one", sign(await later(), last, ["--first"]), /Give --last/],
    ];
    for (const [what, answer, says] of all) {
      const { out, code } = await answer;
      expect([what, code === 0, out]).toEqual([what, false, expect.stringMatching(says)]);
    }
    // A new key goes on with the numbers, and says that it is another.
    await newKey("next.pem");
    const next = await sign(await later(), last, [], "next.pem");
    expect(next.out).toContain("signed with another key");
    expect(next.code).toBe(0);
  }, 30_000);
});
