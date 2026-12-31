/**
 * The release page, the tools and the code have to say the same, and nothing in the package may claim an approval,
 * hold a credential or name a person. Nothing here connects to anything.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const ROOT = resolve(import.meta.dir, "../..");
const read = (path: string) => readFileSync(join(ROOT, path), "utf8");
const DOCS = "docs/operations";
const release = read(`${DOCS}/production-release.md`);
const register = read(`${DOCS}/approval-register.md`);
const recovery = read(`${DOCS}/recovery-certification.md`);
const checklist = read(`${DOCS}/deletion-activation-checklist.md`);
const decisions = read(`${DOCS}/deletion-decision-register.md`);
const box = mkdtempSync(join(tmpdir(), "release-package-"));
afterAll(() => rmSync(box, { recursive: true, force: true }));

/** Rows of every table, as trimmed cells, without heads and rules. */
const rows = (text: string) =>
  text
    .split("\n")
    .filter((line) => line.startsWith("|") && !/^\|[ :|-]+\|$/.test(line))
    .map((line) =>
      line
        .slice(1, -1)
        .split("|")
        .map((cell) => cell.trim()),
    );
const ORDER = read("scripts/ops/release/order.txt")
  .split("\n")
  .filter((line) => line && !line.startsWith("#"))
  .map((line) => line.split(" ") as [string, string, string, string]);
const VERSIONS = ORDER.map(([version]) => version);

describe("the order", () => {
  test("every file is the one that was tested", () => {
    const sha = (path: string) =>
      createHash("sha256")
        .update(readFileSync(join(ROOT, path)))
        .digest("hex");
    expect(ORDER).toHaveLength(7);
    for (const [version, name, up, down] of ORDER) {
      expect(sha(`supabase/migrations/${version}_${name}.sql`)).toBe(up);
      expect(sha(`supabase/rollback/${version}_rollback.sql`)).toBe(down);
    }
  });

  test("every migration after production's is in the release or named as not in it", () => {
    const later = readdirSync(join(ROOT, "supabase/migrations"))
      .map((file) => file.slice(0, 4))
      .filter((version) => version > "0024")
      .sort();
    const out = later.filter((version) => !VERSIONS.includes(version));
    expect(out).toEqual(["0026", "0027"]);
    for (const version of out)
      expect(release).toMatch(new RegExp(`Not in this release:.*${version}`));
  });

  test("the page has the same order", () => {
    const table = release.slice(
      release.indexOf("### Migrations"),
      release.indexOf("### Functions"),
    );
    expect(
      rows(table)
        .slice(1)
        .map((row) => row[1]!.slice(0, 4)),
    ).toEqual(VERSIONS);
    expect(release).toContain(`in this order`);
    expect(release).toContain(VERSIONS.slice(1).join(", "));
  });

  test("the page names every function, and only connector does without the gateway's check", () => {
    const table = rows(
      release.slice(release.indexOf("### Functions"), release.indexOf("### Switches")),
    ).slice(1);
    const listed = table.flatMap((row) =>
      [...row[1]!.matchAll(/`([a-z-]+)`/g)].map((m) => ({ name: m[1]!, jwt: row[2] })),
    );
    const there = readdirSync(join(ROOT, "supabase/functions"), { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && entry.name !== "_shared")
      .map((entry) => entry.name);
    expect([...listed.map(({ name }) => name), "vie-alerts"].sort()).toEqual(there.sort());
    expect(listed.map(({ name }) => name).slice(0, 2)).toEqual(["connector", "integrations"]);
    expect(listed.at(-1)!.name).toBe("account-data");
    expect(listed.filter(({ jwt }) => jwt === "**false**").map(({ name }) => name)).toEqual([
      "connector",
    ]);
    const config = read("supabase/config.toml");
    expect(config.match(/^\s*verify_jwt\s*=\s*false/gm)).toHaveLength(1);
    expect(config).toMatch(/\[functions\.connector\]\nverify_jwt = false/);
  });

  test("the page names every secret that the functions read", () => {
    const names = new Set<string>();
    for (const file of readdirSync(join(ROOT, "supabase/functions"), {
      recursive: true,
    }) as string[]) {
      if (!file.endsWith(".ts") || file.startsWith("vie-alerts")) continue;
      const text = read(`supabase/functions/${file}`);
      for (const m of text.matchAll(/\(\s*"([A-Z]+_[A-Z0-9_]+)"/g))
        if (
          /^(SUPABASE|INTEGRATIONS|ACCOUNT|DELETION|CTRADER|ANTHROPIC|MARKET|RUN|ALLOWED)_/.test(
            m[1]!,
          )
        )
          names.add(m[1]!);
    }
    expect(names.size).toBeGreaterThan(17);
    for (const name of names) expect(release).toContain(name);
  });

  test("the page names every switch of the app", () => {
    const names = [...read("src/env.d.ts").matchAll(/readonly (VITE_\w+_ENABLED)/g)];
    expect(names).toHaveLength(5);
    for (const [, name] of names) expect(release).toContain(`\`${name}\``);
  });
});

describe("the gates", () => {
  const parts = release.split(/^## (?=Gate \d)/m).slice(1);

  test("there are eight, and each says what it needs, does, expects, records, stops at and undoes", () => {
    expect(parts.map((part) => part.slice(0, 6))).toEqual(
      [1, 2, 3, 4, 5, 6, 7, 8].map((n) => `Gate ${n}`),
    );
    for (const part of parts) {
      const has = (word: string) => part.includes(`**${word}**`);
      expect({
        gate: part.slice(0, 6),
        needs: has("Needs") || /\*\*Needs/.test(part),
        does: /```|Command/.test(part),
        expects: has("Expected") || /Expected|\| Pass /.test(part),
        records: has("Record"),
        stops: has("Stop if"),
        undoes: has("Undo"),
      }).toEqual({
        gate: part.slice(0, 6),
        needs: true,
        does: true,
        expects: true,
        records: true,
        stops: true,
        undoes: true,
      });
      expect(part).toMatch(new RegExp(`G${part[5]}`));
    }
  });

  test("every script that a page names exists", () => {
    for (const page of [release, recovery, checklist, read(`${DOCS}/README.md`)]) {
      for (const [path] of page.matchAll(/(?:scripts|supabase|tests|docs)\/[\w./-]+\.\w+/g))
        expect(() => read(path)).not.toThrow();
      for (const [, path] of page.matchAll(/\]\(([\w.-]+\.md)\)/g))
        expect(() => read(`${DOCS}/${path}`)).not.toThrow();
    }
  });

  test("nobody is told to push every migration, deploy every function or delete a person by hand", () => {
    for (const file of readdirSync(join(ROOT, DOCS)).filter((name) => name.endsWith(".md"))) {
      const text = read(`${DOCS}/${file}`);
      const commands = [...text.matchAll(/```bash\n([\s\S]*?)```/g)].map((m) => m[1]).join("\n");
      expect(commands).not.toMatch(/mviixxdgkwjbkqnsozkr[^\n]*db push|db push[^\n]*mviixx/);
      if (!/Not in use|Not part of the current release/.test(text))
        expect(commands).not.toMatch(/functions deploy\s+(--|$)|db push/m);
      expect(text).not.toContain("delete the user in the dashboard (**Authentication");
    }
    for (const old of [
      "release-runbook",
      "staging-edge-functions-and-auth",
      "vie-alerts-runbook",
      "journal-attribution-runbook",
    ])
      expect(read(`${DOCS}/${old}.md`).split("\n").slice(0, 8).join("\n")).toContain(
        "production-release.md",
      );
  });
});

describe("approvals", () => {
  const all = [...decisions.matchAll(/^\| (DD-\d+) /gm)].map((m) => m[1]!);
  const listed = rows(register).filter((row) => /^(G\d|DD-|D\d|R-)/.test(row[0]!));

  test("every decision is in the register, and all of them are open", () => {
    expect(all).toHaveLength(20);
    const ids = listed.map((row) => row[0]!);
    expect(new Set(ids).size).toBe(ids.length);
    for (const id of all) expect(ids).toContain(id);
    for (let i = 1; i <= 24; i += 1) expect(ids).toContain(`D${i}`);
    for (const [, id] of read(`${DOCS}/spr-09-owner-decisions.md`).matchAll(/^### (D\d+)\./gm))
      expect(ids).toContain(id!);
    for (const row of listed) expect([row[0], row.at(-1)]).toEqual([row[0], "Open"]);
    for (const row of rows(decisions).filter(([id]) => /^DD-/.test(id!)))
      expect([row[0], row.at(-1)]).toEqual([row[0], "Open"]);
    // Every gate that the page asks an approval for has its line.
    for (const [id] of release.matchAll(/\bG[1-8][abc]?\b/g))
      expect(ids.some((known) => known === id || known.startsWith(id))).toBe(true);
  });

  test("the activation checklist asks for every decision that blocks deletion, and is empty", () => {
    const needed = rows(decisions.slice(0, decisions.indexOf("## Can wait")))
      .map((row) => row[0]!)
      .filter((id) => id.startsWith("DD-"));
    expect(needed).toHaveLength(17);
    for (const id of needed) expect(checklist).toMatch(new RegExp(`${id}\\b`));
    const lines = rows(checklist).filter(([id]) => /^\d\.\d+$/.test(id!));
    expect(lines.length).toBeGreaterThan(28);
    for (const row of lines) {
      const cells = row[0]!.startsWith("1.") ? [row[2]] : row.slice(2);
      expect([row[0], ...cells]).toEqual([row[0], ...cells.map(() => "")]);
    }
  });

  test("the proposed limits are always called proposals", () => {
    for (const name of [
      "ACCOUNT_DELETION_SIGN_IN_SECONDS",
      "ACCOUNT_DELETION_HOLD_HOURS",
      "DELETION_CHECKPOINT_MAX_AGE_HOURS",
    ]) {
      const row = rows(release).find((cells) => cells[0] === `\`${name}\``);
      expect(row?.[2]).toContain("Proposed, pending approval");
    }
    expect(register).toContain("Every number is a proposal, pending approval.");
  });

  test("recovery is not certified, and the report is empty", () => {
    expect(recovery).toContain("**NOT CERTIFIED.** No production backup exists");
    const report = rows(recovery).filter(([id]) => /^R\d+$/.test(id!));
    expect(report).toHaveLength(24);
    for (const row of report) expect(row[2]).toBe("");
    expect(recovery).toMatch(/\| _none_ +\| +\| +\|/);
    expect(read(`${DOCS}/release-runbook.md`).match(/\| _none_ /g)).toHaveLength(2);
  });
});

test("the package holds no credential, key, address of a person or customer id", () => {
  const files = [
    ...["production-release", "recovery-certification", "approval-register", "README"].map(
      (name) => `${DOCS}/${name}.md`,
    ),
    ...(readdirSync(join(ROOT, "scripts/ops"), { recursive: true }) as string[])
      .filter((name) => /\.(sh|sql|txt|md|ts|crt)$/.test(name))
      .map((name) => `scripts/ops/${name}`),
  ];
  expect(files.length).toBeGreaterThan(25);
  const secrets = {
    "a token": /\beyJ[\w-]{10,}\.[\w-]{10,}|\bsb[ps]_[\w]{10,}|\bsk-[\w-]{16,}|\bgh[pousr]_\w{20,}/,
    "a private key": /-----BEGIN (?:[A-Z]+ )?PRIVATE KEY-----\s*\n[A-Za-z0-9+/=]{20,}/,
    "a password in an address":
      /postgres(?:ql)?:\/\/[^\s:"'`/]+:(?!postgres@127|x@127|\$|<|\.\.\.)[^\s@"'`]+@/,
    "an email address":
      /\b[\w.+-]+@(?!fortaflow\.example\.test|[\w.-]*\.?example\.test)[\w-]+\.(?!pooler)(?:com|org|net|ng|io|dev|co)\b/,
  };
  for (const file of files)
    for (const [what, pattern] of Object.entries(secrets))
      expect({ file, what, found: pattern.exec(read(file))?.[0] }).toEqual({
        file,
        what,
        found: undefined,
      });
});

describe("the tools refuse", () => {
  const bash = (args: string[], env: Record<string, string> = {}, input = "") => {
    const r = spawnSync("bash", args, {
      cwd: ROOT,
      encoding: "utf8",
      input,
      env: { PATH: process.env["PATH"] ?? "", HOME: box, PSQL: "true", ...env },
    });
    return { code: r.status, text: r.stdout + r.stderr };
  };
  const MIGRATE = "scripts/ops/release/migrate.sh";
  const ACCEPT = "scripts/ops/release/restore-acceptance.sh";
  const evidence = (name: string, text: string) => {
    writeFileSync(join(box, name), text);
    return join(box, name);
  };
  const stamp = (hours: number) =>
    new Date(Date.now() - hours * 3_600_000).toISOString().replace(/\.\d+Z$/, "Z");
  const passed = "RESULT: RESTORED AND VERIFIED ON THIS COMPUTER\n";
  const from = (mode: string, hours: number) =>
    `FortaFlow backup gate, ${mode}, started ${stamp(hours)}\n`;

  test("a migration on production without a good, new backup", () => {
    const cases: [string, string, string][] = [
      ["no file", join(box, "nothing.txt"), "no backup evidence"],
      ["a rehearsal", evidence("a", from("rehearsal", 1) + passed), "does not say when"],
      ["no result", evidence("b", from("production", 1)), "restored and passed"],
      [
        "one that failed",
        evidence("c", `${from("production", 1)}STOP  x\n${passed}`),
        "restored and passed",
      ],
      ["an old one", evidence("d", from("production", 25) + passed), "24 hours"],
      ["one from the future", evidence("e", from("production", -2) + passed), "24 hours"],
    ];
    for (const [what, path, says] of cases) {
      const { code, text } = bash([MIGRATE, "apply", "production", "0031", path]);
      expect({ what, code, says: text.includes(says) }).toEqual({ what, code: 1, says: true });
      expect(text).toContain("Nothing was changed.");
    }
  });

  test("another project, another host, or a password that is not typed", () => {
    const good = evidence("good", from("production", 1) + passed);
    const url = (ref: string, host = "aws-0-eu-west-1.pooler.supabase.com") =>
      `postgresql://postgres.${ref}@${host}:5432/postgres\n`;
    const tries: [string, string][] = [
      [url("otherprojectreference"), "different project"],
      [url("mviixxdgkwjbkqnsozkr", "evil.test"), "not this project's pooler"],
      [url("mviixxdgkwjbkqnsozkr"), "type the password yourself"],
    ];
    for (const [address, says] of tries) {
      const { code, text } = bash([MIGRATE, "apply", "production", "0031", good], {}, address);
      expect({ says, code, said: text.includes(says) }).toEqual({ says, code: 1, said: true });
    }
  });

  test("being traced, a wrong use, and a migration outside the release", () => {
    for (const script of [MIGRATE, ACCEPT, "scripts/ops/backup-gate/backup-gate.sh"]) {
      const { code, text } = bash(["-x", script, "status", "local"]);
      expect({ script, code, said: text.includes("tracing") }).toEqual({
        script,
        code: 2,
        said: true,
      });
    }
    expect(bash([MIGRATE, "apply", "production", "0031"]).code).toBe(2);
    expect(bash([MIGRATE, "push", "production"]).code).toBe(2);
    for (const version of ["0025", "0026", "0027", "0035", "."])
      expect(bash([MIGRATE, "apply", "local", version]).text).toContain("not part of this release");
  });

  test("an acceptance report on production", () => {
    const list = evidence("fp", "rows auth.users 1 x\nrole authenticator x\n");
    for (const user of [
      "postgres.mviixxdgkwjbkqnsozkr@h.test",
      "postgres@db.mviixxdgkwjbkqnsozkr.supabase.co",
    ]) {
      const [name, host] = user.split("@");
      const { code, text } = bash([ACCEPT, "integrity", list], {
        SUPABASE_DB_URL: `postgresql://${name}:x@${host}:5432/postgres`,
      });
      expect({ code, said: text.includes("that is production") }).toEqual({ code: 2, said: true });
    }
    expect(bash([ACCEPT, "integrity", evidence("empty", "")]).code).toBe(2);
  });
});
