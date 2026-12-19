/**
 * The browser harness's deployment preflight, offline.
 *
 * The metadata below has the shape of Vercel's v13 "get a deployment" object (the fields
 * the preflight reads; the rest omitted). The QA and production values are the ones
 * recorded in the PR #12 review on 18 November 2026: Preview
 * fortaflow-ai-trader-paz6t6yhu-flux-build.vercel.app on ccr-3406d4c6-7ca5we-qa-harness
 * at 941ece6, production fortaflow-ai-trader-246e1nizl-flux-build.vercel.app on main at
 * ce6fd36. Full SHAs below extend those prefixes with the real commits.
 *
 * The last describe block runs the harness itself with a fake `vercel` binary and a fake
 * Supabase that counts connections, to prove a refusal happens before the browser starts
 * and before any request reaches Supabase.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  assertPreviewHostShape,
  PRODUCTION_APP_HOSTS,
  validateDeployment,
  verifyPreviewDeployment,
  VERCEL_PROJECT_ID,
  VERCEL_TEAM_ID,
  type CliResult,
} from "../../scripts/qa/lib/vercel-preflight.mjs";

const QA_HOST = "fortaflow-ai-trader-paz6t6yhu-flux-build.vercel.app";
const QA_BRANCH = "ccr-3406d4c6-7ca5we-qa-harness";
const QA_SHA = "941ece63c055414bbf060716e2c3285050b7dc47";
const PROD_HOST = "fortaflow-ai-trader-246e1nizl-flux-build.vercel.app";
const MAIN_SHA = "ce6fd36125d022d1e1c6ec2525bda1a80f0ac949";

type Deployment = Record<string, unknown> & {
  meta?: Record<string, unknown>;
  gitSource?: Record<string, unknown>;
};

function qaPreview(overrides: Partial<Deployment> = {}): Deployment {
  return {
    id: "dpl_QA",
    url: QA_HOST,
    name: "fortaflow-ai-trader",
    readyState: "READY",
    target: null,
    projectId: VERCEL_PROJECT_ID,
    ownerId: VERCEL_TEAM_ID,
    alias: ["fortaflow-ai-trader-git-ccr-3406d4c6-7ca5we-q-5a7db0-flux-build.vercel.app"],
    meta: {
      githubOrg: "Flux-web3",
      githubRepo: "fortaflow-ai-trader",
      githubCommitOrg: "Flux-web3",
      githubCommitRepo: "fortaflow-ai-trader",
      githubCommitRef: QA_BRANCH,
      githubCommitSha: QA_SHA,
    },
    gitSource: {
      type: "github",
      org: "Flux-web3",
      repo: "fortaflow-ai-trader",
      ref: QA_BRANCH,
      sha: QA_SHA,
    },
    ...overrides,
  };
}

function productionDeployment(): Deployment {
  return qaPreview({
    id: "dpl_PROD",
    url: PROD_HOST,
    target: "production",
    alias: [...PRODUCTION_APP_HOSTS],
    meta: {
      githubOrg: "Flux-web3",
      githubRepo: "fortaflow-ai-trader",
      githubCommitRef: "main",
      githubCommitSha: MAIN_SHA,
    },
    gitSource: {
      type: "github",
      org: "Flux-web3",
      repo: "fortaflow-ai-trader",
      ref: "main",
      sha: MAIN_SHA,
    },
  });
}

const expected = { requestedHost: QA_HOST, branch: QA_BRANCH, sha: QA_SHA };
const cli = (result: Partial<CliResult>) => async (): Promise<CliResult> => ({
  code: 0,
  stdout: "",
  stderr: "",
  ...result,
});
const returning = (deployment: unknown) => cli({ stdout: JSON.stringify(deployment) });

describe("static host shape (no network)", () => {
  test.each([...PRODUCTION_APP_HOSTS])("refuses the production alias %s", (host) => {
    expect(() => assertPreviewHostShape("PREVIEW_URL", `https://${host}/dashboard`)).toThrow(
      /REFUSING TO RUN: .*PRODUCTION alias/,
    );
  });

  test("the three actual production aliases are the ones listed", () => {
    expect([...PRODUCTION_APP_HOSTS].sort()).toEqual([
      "fortaflow-ai-trader-flux-build.vercel.app",
      "fortaflow-ai-trader-git-main-flux-build.vercel.app",
      "fortaflow-ai-trader.vercel.app",
    ]);
  });

  test.each([
    "https://example.com",
    "https://evil.vercel.app",
    "https://fortaflow-ai-trader-abc123-forta-flow.vercel.app",
    `https://${QA_HOST}.attacker.example`,
    "https://other-project-abc123-flux-build.vercel.app",
  ])("refuses an arbitrary external host: %s", (url) => {
    expect(() => assertPreviewHostShape("PREVIEW_URL", url)).toThrow(/REFUSING TO RUN/);
  });

  test("refuses plain http and, outside local mode, localhost", () => {
    expect(() => assertPreviewHostShape("PREVIEW_URL", `http://${QA_HOST}`)).toThrow(/https/);
    expect(() => assertPreviewHostShape("PREVIEW_URL", "http://127.0.0.1:5397")).toThrow(
      /local mode/,
    );
    expect(
      assertPreviewHostShape("PREVIEW_URL", "http://127.0.0.1:5397", { allowLocal: true }),
    ).toEqual({ host: "127.0.0.1", local: true });
  });

  test("accepts the project's deployment-host shape", () => {
    expect(assertPreviewHostShape("PREVIEW_URL", `https://${QA_HOST}`)).toEqual({
      host: QA_HOST,
      local: false,
    });
  });
});

describe("deployment metadata (validateDeployment)", () => {
  test("accepts the current QA Preview and returns its unique URL", () => {
    expect(validateDeployment(qaPreview(), expected)).toMatchObject({
      url: `https://${QA_HOST}`,
      branch: QA_BRANCH,
      sha: QA_SHA,
      target: "preview",
    });
  });

  test("accepts the QA Preview reached through its branch alias, and returns the unique URL", () => {
    const alias = "fortaflow-ai-trader-git-ccr-3406d4c6-7ca5we-q-5a7db0-flux-build.vercel.app";
    expect(validateDeployment(qaPreview(), { ...expected, requestedHost: alias }).url).toBe(
      `https://${QA_HOST}`,
    );
  });

  test("refuses a unique production deployment URL", () => {
    expect(() =>
      validateDeployment(productionDeployment(), { ...expected, requestedHost: PROD_HOST }),
    ).toThrow(/target is PRODUCTION/);
  });

  test("refuses a Preview that carries a production alias", () => {
    expect(() =>
      validateDeployment(
        qaPreview({ alias: ["fortaflow-ai-trader-flux-build.vercel.app"] }),
        expected,
      ),
    ).toThrow(/PRODUCTION alias/);
  });

  test("refuses another target such as a custom environment", () => {
    expect(() => validateDeployment(qaPreview({ target: "staging" }), expected)).toThrow(
      /not Preview/,
    );
  });

  test("refuses a deployment that is not READY", () => {
    expect(() => validateDeployment(qaPreview({ readyState: "BUILDING" }), expected)).toThrow(
      /not READY/,
    );
  });

  test("refuses a Preview from the wrong repository", () => {
    const wrong = qaPreview();
    wrong.meta = { ...wrong.meta, githubOrg: "someone", githubCommitOrg: "someone" };
    wrong.gitSource = { ...wrong.gitSource, org: "someone" };
    expect(() => validateDeployment(wrong, expected)).toThrow(/another repository/);
  });

  test("refuses when metadata sources disagree about the repository", () => {
    const split = qaPreview();
    split.gitSource = { ...split.gitSource, repo: "fortaflow-fork" };
    expect(() => validateDeployment(split, expected)).toThrow(/disagrees about its repository/);
  });

  test("refuses another Vercel project or team", () => {
    expect(() => validateDeployment(qaPreview({ projectId: "prj_other" }), expected)).toThrow(
      /different Vercel project/,
    );
    expect(() => validateDeployment(qaPreview({ ownerId: "team_other" }), expected)).toThrow(
      /different Vercel team/,
    );
  });

  test("refuses a Preview built from main", () => {
    const fromMain = qaPreview();
    fromMain.meta = { ...fromMain.meta, githubCommitRef: "main" };
    fromMain.gitSource = { ...fromMain.gitSource, ref: "main" };
    expect(() => validateDeployment(fromMain, expected)).toThrow(/built from main/);
  });

  test("refuses a Preview from another branch", () => {
    const other = qaPreview();
    other.meta = { ...other.meta, githubCommitRef: "feature-x" };
    other.gitSource = { ...other.gitSource, ref: "feature-x" };
    expect(() => validateDeployment(other, expected)).toThrow(/expected ccr-3406d4c6/);
  });

  test("refuses a full-SHA mismatch", () => {
    expect(() =>
      validateDeployment(qaPreview(), {
        ...expected,
        sha: "a5349500000000000000000000000000000000aa",
      }),
    ).toThrow(/expected a53495000000/);
  });

  test("refuses an abbreviated expected SHA, even when it is a true prefix", () => {
    for (const short of ["941ece6", QA_SHA.slice(0, 39), QA_SHA.slice(0, 12)]) {
      expect(() => validateDeployment(qaPreview(), { ...expected, sha: short })).toThrow(
        /full 40-character/,
      );
    }
  });

  test("refuses a deployment whose own SHA is abbreviated", () => {
    const short = qaPreview();
    short.meta = { ...short.meta, githubCommitSha: "941ece6" };
    short.gitSource = { ...short.gitSource, sha: "941ece6" };
    expect(() => validateDeployment(short, expected)).toThrow(/not a full SHA/);
  });

  test("refuses absent team identity", () => {
    const { ownerId: _owner, ...noOwner } = qaPreview();
    expect(() => validateDeployment(noOwner, expected)).toThrow(
      /does not identify its owning team/,
    );
  });

  test("accepts team identity from team.id, and refuses inconsistent team metadata", () => {
    const { ownerId: _owner, ...nested } = qaPreview();
    expect(validateDeployment({ ...nested, team: { id: VERCEL_TEAM_ID } }, expected).sha).toBe(
      QA_SHA,
    );
    expect(() =>
      validateDeployment(qaPreview({ team: { id: "team_someone_else" } }), expected),
    ).toThrow(/different Vercel team/);
  });

  test("refuses absent or inconsistent project metadata", () => {
    const { projectId: _project, ...noProject } = qaPreview();
    expect(() => validateDeployment(noProject, expected)).toThrow(/no projectId/);
    expect(() => validateDeployment(qaPreview({ name: "another-project" }), expected)).toThrow(
      /name does not match/,
    );
  });

  test("refuses metadata without a target field, branch or SHA", () => {
    const { target: _target, ...noTarget } = qaPreview();
    expect(() => validateDeployment(noTarget, expected)).toThrow(/no target field/);
    expect(() => validateDeployment(qaPreview({ meta: {}, gitSource: {} }), expected)).toThrow(
      /no repository/,
    );
  });

  test("refuses a host that is neither the unique URL nor an alias", () => {
    expect(() =>
      validateDeployment(qaPreview(), {
        ...expected,
        requestedHost: "fortaflow-ai-trader-zzzz-flux-build.vercel.app",
      }),
    ).toThrow(/neither the deployment's unique URL/);
  });
});

describe("verifyPreviewDeployment (CLI runner injected)", () => {
  test("passes the current QA Preview", async () => {
    const result = await verifyPreviewDeployment(`https://${QA_HOST}`, {
      branch: QA_BRANCH,
      sha: QA_SHA,
      run: returning(qaPreview()),
    });
    expect(result.url).toBe(`https://${QA_HOST}`);
  });

  test("asks Vercel for exactly this deployment, scoped to the team", async () => {
    let seen: string[] = [];
    await verifyPreviewDeployment(`https://${QA_HOST}`, {
      branch: QA_BRANCH,
      sha: QA_SHA,
      run: async (args) => {
        seen = args;
        return { code: 0, stdout: JSON.stringify(qaPreview()), stderr: "" };
      },
    });
    expect(seen).toEqual([
      "api",
      `/v13/deployments/${QA_HOST}?withGitRepoInfo=true`,
      "--scope",
      "flux-build",
      "--raw",
    ]);
  });

  test.each([
    ["the CLI fails", cli({ code: 1, stderr: "not logged in" }), /could not read the deployment/],
    ["the CLI is missing", cli({ code: -1, stderr: "ENOENT" }), /could not read the deployment/],
    ["Vercel returns non-JSON", cli({ stdout: "<html>" }), /other than JSON/],
    ["Vercel returns an error object", returning({ error: { code: "forbidden" } }), /an error/],
  ])("refuses when %s", async (_label, run, message) => {
    await expect(
      verifyPreviewDeployment(`https://${QA_HOST}`, { branch: QA_BRANCH, sha: QA_SHA, run }),
    ).rejects.toThrow(message);
  });

  test("refuses an abbreviated QA_EXPECTED_SHA before calling Vercel", async () => {
    let called = false;
    await expect(
      verifyPreviewDeployment(`https://${QA_HOST}`, {
        branch: QA_BRANCH,
        sha: "941ece6",
        run: async () => {
          called = true;
          return { code: 0, stdout: JSON.stringify(qaPreview()), stderr: "" };
        },
      }),
    ).rejects.toThrow(/full 40-character/);
    expect(called).toBe(false);
  });

  test("refuses an expected branch of main before calling Vercel", async () => {
    let called = false;
    await expect(
      verifyPreviewDeployment(`https://${QA_HOST}`, {
        branch: "main",
        sha: QA_SHA,
        run: async () => {
          called = true;
          return { code: 0, stdout: "{}", stderr: "" };
        },
      }),
    ).rejects.toThrow(/never main|QA runs only on a branch Preview/);
    expect(called).toBe(false);
  });
});

describe("the harness refuses before the browser and before Supabase", () => {
  let dir = "";
  let server: Server;
  let port = 0;
  let connections = 0;

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "qa-preflight-"));
    server = createServer((socket) => {
      connections += 1;
      socket.destroy();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    port = (server.address() as { port: number }).port;
  });
  afterAll(() => {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  });

  /** A fake `vercel` that prints the given deployment JSON (or fails). */
  function fakeVercel(name: string, deployment: unknown, exitCode = 0): string {
    const json = join(dir, `${name}.json`);
    writeFileSync(json, JSON.stringify(deployment));
    const bin = join(dir, name);
    writeFileSync(bin, `#!/bin/sh\ncat '${json}'\nexit ${exitCode}\n`);
    chmodSync(bin, 0o755);
    return bin;
  }

  function runHarness(env: Record<string, string>) {
    return spawnSync("node", ["scripts/qa/two-tenant-browser-qa.mjs"], {
      cwd: join(import.meta.dir, "..", ".."),
      encoding: "utf8",
      timeout: 30_000,
      env: {
        PATH: process.env["PATH"] ?? "",
        HOME: dir,
        QA_OUT_DIR: join(dir, "out"),
        // A local "Supabase" that only counts connections; the allow-list accepts local
        // addresses, so only the deployment preflight stands between it and the harness.
        STAGING_SUPABASE_URL: `http://127.0.0.1:${port}`,
        STAGING_SUPABASE_ANON_KEY: "anon-placeholder",
        STAGING_SERVICE_ROLE_KEY: "service-placeholder",
        QA_EXPECTED_BRANCH: QA_BRANCH,
        QA_EXPECTED_SHA: QA_SHA,
        ...env,
      },
    });
  }

  test.each([
    ["a unique production URL", `https://${PROD_HOST}`, () => productionDeployment(), 0],
    [
      "a Preview from main",
      `https://${QA_HOST}`,
      () => {
        const d = qaPreview();
        d.meta = { ...d.meta, githubCommitRef: "main" };
        d.gitSource = { ...d.gitSource, ref: "main" };
        return d;
      },
      0,
    ],
    [
      "a mismatched SHA",
      `https://${QA_HOST}`,
      () =>
        qaPreview({
          meta: { ...qaPreview().meta, githubCommitSha: MAIN_SHA },
          gitSource: { ...qaPreview().gitSource, sha: MAIN_SHA },
        }),
      0,
    ],
    ["a failed inspection", `https://${QA_HOST}`, () => ({}), 1],
  ])("%s: exit 2, no browser, no Supabase connection", (_label, url, deployment, cliExit) => {
    const before = connections;
    const bin = fakeVercel(`vercel-${Math.random().toString(36).slice(2)}`, deployment(), cliExit);
    const result = runHarness({ PREVIEW_URL: url, QA_VERCEL_BIN: bin });
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("REFUSING TO RUN");
    expect(result.stdout).not.toContain("FortaFlow two-tenant QA ::");
    expect(connections).toBe(before);
  });

  test.each([
    ["the production domain", "https://fortaflow-ai-trader.vercel.app"],
    ["the team production alias", "https://fortaflow-ai-trader-flux-build.vercel.app"],
    ["the main-branch alias", "https://fortaflow-ai-trader-git-main-flux-build.vercel.app"],
    ["an arbitrary external host", "https://example.com"],
  ])("%s is refused statically, without calling Vercel", (_label, url) => {
    const marker = join(dir, `called-${Math.random().toString(36).slice(2)}`);
    const bin = join(dir, `vercel-marker-${Math.random().toString(36).slice(2)}`);
    writeFileSync(bin, `#!/bin/sh\ntouch '${marker}'\necho '{}'\n`);
    chmodSync(bin, 0o755);
    const before = connections;
    const result = runHarness({ PREVIEW_URL: url, QA_VERCEL_BIN: bin });
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("REFUSING TO RUN");
    expect(spawnSync("test", ["-e", marker]).status).not.toBe(0);
    expect(connections).toBe(before);
  });
});
