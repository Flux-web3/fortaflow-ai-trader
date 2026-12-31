import { afterAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

/** The backup gate must refuse a wrong target before it asks for a password. Nothing here connects. */
const GATE = resolve(import.meta.dir, "../../scripts/ops/backup-gate/backup-gate.sh");
const REF = "mviixxdgkwjbkqnsozkr";
const HOST = "aws-0-eu-west-1.pooler.supabase.com";
const box = realpathSync(mkdtempSync(join(tmpdir(), "backup-gate-test-")));
afterAll(() => rmSync(box, { recursive: true, force: true }));

function run(args: string[], input = "", env: Record<string, string> = {}) {
  const r = spawnSync("bash", args, {
    input: `${input}\n`,
    encoding: "utf8",
    env: { PATH: process.env["PATH"] ?? "", HOME: box, BACKUP_DIR: join(box, "out"), ...env },
  });
  return { code: r.status, text: r.stdout + r.stderr };
}

describe("backup gate: connection guard", () => {
  const url = (user: string, host = HOST, rest = ":5432/postgres") =>
    `postgresql://${user}@${host}${rest}`;
  const cases: [string, string, string][] = [
    ["another project", url("postgres.otherprojectreference"), "different project"],
    ["no project", url("postgres"), "different project"],
    ["a longer project name", url(`postgres.${REF}x`), "different project"],
    ["the transaction port", url(`postgres.${REF}`, HOST, ":6543/postgres"), "SESSION pooler"],
    [
      "another region",
      url(`postgres.${REF}`, "aws-0-eu-west-2.pooler.supabase.com"),
      "not this project's pooler",
    ],
    ["a look-alike host", url(`postgres.${REF}`, `${HOST}.evil.test`), "not this project's pooler"],
    [
      "dots that are not dots",
      url(`postgres.${REF}`, "aws-0-eu-west-1xpoolerxsupabase.com"),
      "not this project's pooler",
    ],
    ["this computer", url(`postgres.${REF}`, "localhost"), "not this project's pooler"],
    [
      "options that redirect it",
      url(`postgres.${REF}`, HOST, ":5432/postgres?host=evil.test&sslmode=disable"),
      "not the session pooler",
    ],
    ["another database", url(`postgres.${REF}`, HOST, ":5432/other"), "not the session pooler"],
    ["two hosts", url(`postgres.${REF}@evil.test`), "not the session pooler"],
    ["a keyword string", `host=${HOST} user=postgres.${REF}`, "not the session pooler"],
    ["nothing", "", "not the session pooler"],
  ];
  for (const [name, input, why] of cases)
    test(`refuses ${name}`, () => {
      const r = run([GATE, "--production"], input);
      expect(r.code).toBe(1);
      expect(r.text).toContain(why);
      expect(r.text).toContain("GATE NOT PASSED");
      expect(r.text).not.toContain("Database password");
    });

  test("refuses a pasted password and does not repeat or save it", () => {
    const r = run([GATE, "--production"], url(`postgres.${REF}:Pasted-Secret-1`), {
      BACKUP_DIR: join(box, "pasted"),
    });
    expect(r.code).toBe(1);
    expect(r.text).toContain("leave the password out");
    expect(r.text).not.toContain("Pasted-Secret-1");
    for (const d of readdirSync(join(box, "pasted"))) {
      expect(readdirSync(join(box, "pasted", d))).toEqual(["evidence.txt"]);
      expect(readFileSync(join(box, "pasted", d, "evidence.txt"), "utf8")).not.toContain(
        "Pasted-Secret-1",
      );
    }
  });
});

describe("backup gate: how it is started", () => {
  test("a missing, mistyped or extra option never means production", () => {
    for (const args of [[], ["--prodution"], ["--rehearse", "--production"]]) {
      const r = run([GATE, ...args]);
      expect(r.code).toBe(2);
      expect(r.text).toContain("usage:");
    }
  });

  test("refuses to run while tracing, which would print passwords", () => {
    expect(run(["-x", GATE, "--production"]).code).toBe(2);
  });

  test("refuses to keep a backup inside a Git repository", () => {
    const repo = join(box, "repo");
    mkdirSync(repo);
    spawnSync("git", ["init", "-q", repo]);
    const r = run([GATE, "--production"], "", { BACKUP_DIR: join(repo, "out") });
    expect(r.code).toBe(2);
    expect(r.text).toContain("inside a Git repository");
  });
});

test("backup gate: cleanup accepts only a folder the script made and marked", () => {
  const source = readFileSync(GATE, "utf8");
  const decide = /^made_here\(\) \{[\s\S]*?^\}/m.exec(source)?.[0] ?? "";
  expect(decide).not.toMatch(/\brm\b/);
  const make = (name: string, marked: boolean) => {
    mkdirSync(join(box, name));
    if (marked) writeFileSync(join(box, name, ".fortaflow-gate"), "");
    return join(box, name);
  };
  const own = make("fortaflow-gate.BBBBBBBB", true);
  symlinkSync(make("elsewhere", true), join(box, "fortaflow-gate.CCCCCCCC"));
  const no = [
    "",
    ".",
    "..",
    "/",
    box,
    join(box, "elsewhere"),
    join(box, "missing"),
    join(box, "fortaflow-gate.CCCCCCCC"),
    make("fortaflow-gate.AAAAAAAA", false),
    `${own}/`,
    `${box}/elsewhere/../fortaflow-gate.BBBBBBBB`,
    "fortaflow-gate.BBBBBBBB",
  ];
  const says = (path: string) =>
    spawnSync("bash", ["-c", `${decide}\nmade_here "$1"`, "_", path], { cwd: box }).status === 0;
  expect(says(own)).toBe(true);
  expect(no.filter(says)).toEqual([]);
  // The only recursive removal in the script is the guarded one.
  expect(source.match(/\brm -r[a-z]*\b.*/g)).toEqual(['rm -rf -- "${d:?}"']);
});
