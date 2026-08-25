/**
 * Who may drain the sync queue, and how much of it.
 *
 * `run-jobs` is the one action that accepts two different credentials and gives each a
 * different reach: a signed-in trader's session claims that trader's jobs, and the shared
 * scheduler secret claims across the deployment. Everything here is about the boundary
 * between those two, because the bug this closes was that there was no boundary — the
 * router hands every handler a service-role client, so the trader's tick drained everyone.
 *
 * WHY THIS IS NOT IN `jobs.test.ts`
 * The queue's own behaviour is asserted there against a Map and a fake clock, and that file
 * imports nothing but `sync/`. Asserting the *handler* means importing `actions/sync.ts`,
 * which pulls the provider registry and every provider module behind it. That is the only
 * runtime path from the test suite into the registry, so keeping it here means a broken
 * provider fails these fifteen tests instead of also taking down the thirty queue tests
 * next door, which have nothing to do with any provider.
 */

import { describe, expect, test } from "bun:test";
import { readFileSync, readdirSync } from "node:fs";

import { fakeLogger, assertNoSecretsIn } from "../support/observability.ts";
import { inMemoryRepo } from "../support/repo.ts";
import type { Row } from "../support/repo.ts";
import { JOB_COLUMNS, TABLES } from "../../supabase/functions/integrations/repo/tables.ts";
import {
  RUN_JOBS_SECRET_HEADER,
  classifySchedulerCredential,
  runJobsAction,
} from "../../supabase/functions/integrations/actions/sync.ts";

/**
 * A realistic shared secret, and three near-misses that a careless compare would accept.
 *
 * `WRONG_LAST_BYTE` differs from the real one only in its final character, `WRONG_PREFIX`
 * is a strict prefix of it, and `WRONG_LONGER` has it as a prefix. Between them they fail
 * a `startsWith`, a length check and a prefix compare, which are the three shapes a
 * hand-rolled secret comparison usually degrades into. They are all long enough to search
 * a string for without matching by coincidence.
 */
const SCHEDULER_SECRET = "fortaflow-run-jobs-9f3c1e7a5b2d40861cf2";
const WRONG_LAST_BYTE = "fortaflow-run-jobs-9f3c1e7a5b2d40861cf3";
const WRONG_PREFIX = "fortaflow-run-jobs-9f3c1e7a";
const WRONG_LONGER = "fortaflow-run-jobs-9f3c1e7a5b2d40861cf2-extra";

/**
 * Two structural casts, copied from `tests/sync/jobs.test.ts:40` and `engine.test.ts:75`.
 *
 * The double satisfies the port by shape rather than by declaration, so something has to
 * bridge them. Both suppressions are here because both linters have an opinion and only one
 * of them is reading this file: `deno-lint-ignore` is the form the `supabase/functions` tree
 * uses and is what the two sibling test files carry, and it does nothing under ESLint, which
 * is what actually lints `tests/`. The sibling files still fail `no-explicit-any` for that
 * reason; they are left alone rather than swept into this change.
 */
/** A repo cast to the port's shape. The double implements it structurally. */
// deno-lint-ignore no-explicit-any
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const asRepo = (repo: unknown): any => repo;

/** A context cast to the handler's shape. The literal below satisfies it structurally. */
// deno-lint-ignore no-explicit-any
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const asContext = (context: unknown): any => context;

/** Arrange one runnable queue row for `userId`. */
function seedJob(repo: ReturnType<typeof inMemoryRepo>, userId: string): string {
  const id = crypto.randomUUID();
  repo.seed(TABLES.jobs, [
    {
      [JOB_COLUMNS.id]: id,
      [JOB_COLUMNS.userId]: userId,
      [JOB_COLUMNS.connectionId]: "conn-a",
      [JOB_COLUMNS.accountId]: "acct-a",
      [JOB_COLUMNS.mode]: "incremental",
      [JOB_COLUMNS.scope]: ["executions"],
      [JOB_COLUMNS.status]: "queued",
      [JOB_COLUMNS.phase]: "Waiting to start",
      [JOB_COLUMNS.progressDone]: 0,
      [JOB_COLUMNS.progressTotal]: null,
      [JOB_COLUMNS.attempts]: 0,
      [JOB_COLUMNS.lockedUntil]: null,
      [JOB_COLUMNS.error]: null,
      [JOB_COLUMNS.startedAt]: null,
      [JOB_COLUMNS.finishedAt]: null,
    },
  ]);
  return id;
}

const jobRow = (repo: ReturnType<typeof inMemoryRepo>, id: string): Row => {
  const found = repo.rows(TABLES.jobs).find((row) => row[JOB_COLUMNS.id] === id);
  if (!found) throw new Error(`no job row ${id}`);
  return found;
};

/**
 * A `run-jobs` context whose budget is already spent.
 *
 * WHY `budgetMs: 0`
 * It makes the tick claim its jobs and then release every one of them without running any,
 * so the scope of the *claim* — the thing being authorized — is observable without a
 * provider, a keyring, a decrypted credential or a network call. `runSync` is never
 * invoked, so `engineFor` is never reached, and `transportFor` throwing proves it: if this
 * test ever starts opening a transport, the assertion below stops being about authorization
 * and somebody should know.
 */
const tickContext = (
  repo: ReturnType<typeof inMemoryRepo>,
  over: { userId?: string; unattended?: boolean; body?: Record<string, unknown> } = {},
) =>
  asContext({
    caller: { userId: over.userId ?? "alice", token: "a-user-jwt" },
    config: { budgetMs: 0 },
    repo: asRepo(repo),
    log: fakeLogger(),
    body: over.body ?? {},
    transportFor: () => {
      throw new Error("run-jobs opened a transport on a tick whose budget was already spent");
    },
    ...(over.unattended === undefined ? {} : { unattended: over.unattended }),
  });

describe("the scheduler credential", () => {
  /**
   * The unattended path the hole existed for.
   *
   * Before this, `identify()` demanded a user JWT for every action, so a scheduled tick got
   * 401 and the browser poll was the only thing advancing the queue — which is exactly why
   * a signed-in trader ended up holding a deployment-wide privilege.
   */
  test("a valid secret is verified", async () => {
    expect(await classifySchedulerCredential(SCHEDULER_SECRET, SCHEDULER_SECRET)).toBe("verified");
  });

  /**
   * The browser's path, and the reason `absent` is a state of its own.
   *
   * `useSyncJobs` in `src/components/integrations/queries.ts` posts `{action:"run-jobs"}`
   * with only its Supabase session, so no scheduler header is present. That must not be an
   * error — it is the normal case — and it must not be global either.
   */
  test("no header at all is absent, not verified and not rejected", async () => {
    expect(await classifySchedulerCredential(null, SCHEDULER_SECRET)).toBe("absent");
    expect(await classifySchedulerCredential(undefined, SCHEDULER_SECRET)).toBe("absent");
    expect(await classifySchedulerCredential("   ", SCHEDULER_SECRET)).toBe("absent");
  });

  /**
   * THE ONE THAT MATTERS MOST.
   *
   * A wrong secret must be `rejected`, never `absent`. If it came back `absent` the router
   * would send it to `identify()`, and a caller who guessed the header name and got the
   * secret wrong would be quietly downgraded to whatever a user can do rather than refused.
   */
  test("a wrong secret is rejected outright and never downgraded to the user path", async () => {
    for (const wrong of [WRONG_LAST_BYTE, WRONG_PREFIX, WRONG_LONGER, "", " x "]) {
      const verdict = await classifySchedulerCredential(wrong, SCHEDULER_SECRET);
      // The empty and whitespace cases are `absent` by design — nothing was offered.
      const expected = wrong.trim() === "" ? "absent" : "rejected";
      expect(verdict).toBe(expected);
      expect(verdict).not.toBe("verified");
    }
  });

  /**
   * A deployment with no secret set has no scheduler, and must not have an open door.
   *
   * The dangerous reading of "unset" is "no check to perform". Anyone who guessed the
   * header name would then get global scope on a deployment that had simply not been
   * configured yet.
   */
  test("an unset RUN_JOBS_SECRET rejects rather than admits", async () => {
    expect(await classifySchedulerCredential(SCHEDULER_SECRET, null)).toBe("rejected");
    expect(await classifySchedulerCredential(SCHEDULER_SECRET, undefined)).toBe("rejected");
    expect(await classifySchedulerCredential(SCHEDULER_SECRET, "   ")).toBe("rejected");
  });

  /** The verdict is three literals. Neither secret can ride out on it. */
  test("neither secret escapes in the verdict", async () => {
    for (const presented of [SCHEDULER_SECRET, WRONG_LAST_BYTE]) {
      const verdict = await classifySchedulerCredential(presented, SCHEDULER_SECRET);
      assertNoSecretsIn(verdict, [SCHEDULER_SECRET, WRONG_LAST_BYTE], "the verdict");
    }
  });

  /**
   * The compare reads every byte, so a wrong secret takes the same work as a right one.
   *
   * A `===` on a secret returns at the first differing byte, which makes the response time
   * a function of how many leading bytes the attacker already has — that is how a secret
   * gets guessed one character at a time. Asserted on the source rather than by timing,
   * because a timing assertion over a 32-byte digest is noise on any real machine: the
   * guarantee is that the loop is unconditional and accumulates with `|=`.
   */
  test("the comparison is constant time over the whole digest", () => {
    const source = readFileSync("supabase/functions/integrations/actions/sync.ts", "utf8");
    const compare = /const constantTimeEqual[\s\S]*?\n};/.exec(source)?.[0] ?? "";

    expect(compare).not.toBe("");
    // No early exit inside the loop, and every byte folded into one accumulator.
    expect(compare).toContain("difference |=");
    expect(compare.slice(compare.indexOf("for ("))).not.toContain("return false");
    // Digested first, so the loop length is fixed and cannot leak the secret's length.
    expect(source).toContain(`crypto.subtle.digest("SHA-256"`);
  });

  /**
   * The header is deliberately not `Authorization`, and deliberately not CORS-allowed.
   *
   * Both properties are load-bearing rather than incidental: a separate header is what
   * makes "wrong secret" distinguishable from "user JWT", and its absence from
   * `access-control-allow-headers` is what stops a browser sending it cross-origin at all.
   */
  test("the header is its own, and no browser may send it", () => {
    expect(RUN_JOBS_SECRET_HEADER).toBe("x-run-jobs-secret");

    const router = readFileSync("supabase/functions/integrations/index.ts", "utf8");
    const allowed = /access-control-allow-headers":\s*"([^"]+)"/.exec(router)?.[1] ?? "";
    expect(allowed).not.toContain(RUN_JOBS_SECRET_HEADER);
  });

  /**
   * `RUN_JOBS_SECRET` is server-side, and this is what makes that a fact rather than an
   * intention.
   *
   * Vite inlines anything it can reach from `src/`, so a single reference there — even in a
   * comment that later becomes code, even behind an `import.meta.env` guard — is a secret
   * shipped to every browser that loads the app. And the read itself has to stay in
   * `index.ts`, which is one of the three files permitted to touch the runtime global at
   * all; a second read somewhere else is a second place it can be logged from.
   */
  test("the secret is read in exactly one place and is absent from the browser bundle", () => {
    const sources = (root: string): string[] =>
      readdirSync(root, { recursive: true, encoding: "utf8" })
        .filter((entry) => /\.(ts|tsx)$/.test(entry))
        .map((entry) => `${root}/${entry}`.replace(/\\/g, "/"));

    const readers = sources("supabase/functions").filter((file) =>
      readFileSync(file, "utf8").includes(`env.get("RUN_JOBS_SECRET")`),
    );
    expect(readers).toEqual(["supabase/functions/integrations/index.ts"]);

    const inBundle = sources("src").filter((file) =>
      readFileSync(file, "utf8").includes("RUN_JOBS_SECRET"),
    );
    expect(inBundle).toEqual([]);
  });

  /**
   * The secret buys `run-jobs` and nothing else.
   *
   * A shared secret held by a scheduler is a long-lived credential with no user behind it,
   * so its blast radius is whatever the router will accept it for. If it ever unlocked
   * `connections-list` or a credential action, one leaked environment variable would read
   * every trader's data instead of advancing a queue.
   */
  test("the scheduler credential unlocks only run-jobs", () => {
    const router = readFileSync("supabase/functions/integrations/index.ts", "utf8");
    const unattended = /UNATTENDED_ACTIONS = new Set\(\[([^\]]*)\]\)/.exec(router)?.[1] ?? "";

    expect(unattended.match(/"[^"]+"/g)).toEqual([`"run-jobs"`]);
  });
});

describe("run-jobs scopes the queue to the credential it was given", () => {
  /** Alice with two runnable jobs, Bob with three. */
  const twoTraders = () => {
    const repo = inMemoryRepo();
    const alice = [seedJob(repo, "alice"), seedJob(repo, "alice")];
    const bob = [seedJob(repo, "bob"), seedJob(repo, "bob"), seedJob(repo, "bob")];
    return { repo, alice, bob };
  };

  const claims = (repo: ReturnType<typeof inMemoryRepo>): string[] =>
    repo.operations.filter((operation) => operation.startsWith("claimJobs"));

  /**
   * THE HOLE, CLOSED.
   *
   * A signed-in trader's tick may touch their own jobs and nothing else. Before this, the
   * same request drained the whole deployment: it spent other traders' provider rate-limit
   * budget and reported their queue depth back as `remaining`.
   */
  test("a user-scoped tick claims only its own jobs and counts only its own", async () => {
    const { repo, bob } = twoTraders();

    const result = await runJobsAction(tickContext(repo, { userId: "alice" }));

    expect(claims(repo)).toEqual(["claimJobs (2)"]);
    expect(result.remaining).toBe(2);
    // Bob's rows were never touched: still queued, never leased, never attempted.
    for (const id of bob) {
      const row = jobRow(repo, id);
      expect(row[JOB_COLUMNS.status]).toBe("queued");
      expect(row[JOB_COLUMNS.attempts]).toBe(0);
      expect(row[JOB_COLUMNS.lockedUntil]).toBeNull();
    }
  });

  /**
   * The unattended path keeps the behaviour the queue was designed for.
   *
   * A scheduler serves the whole deployment and has no trader to be, so it claims across
   * traders — which is the correct worker model and the reason the queue functions are
   * granted to `service_role` alone.
   */
  test("a verified scheduler tick claims across traders", async () => {
    const { repo } = twoTraders();

    const result = await runJobsAction(tickContext(repo, { unattended: true }));

    expect(claims(repo)).toEqual(["claimJobs (5)"]);
    expect(result.remaining).toBe(5);
  });

  /**
   * A rejected secret cannot become global scope by being falsy.
   *
   * The router refuses a wrong secret before a handler runs, so this is defence in depth
   * on the handler's own default: global scope needs `unattended === true`, and every other
   * value — false, absent, a future refactor that forgets it — is the caller's own id.
   */
  test("unattended false is user scope, not global", async () => {
    const { repo } = twoTraders();

    const result = await runJobsAction(tickContext(repo, { userId: "bob", unattended: false }));

    expect(claims(repo)).toEqual(["claimJobs (3)"]);
    expect(result.remaining).toBe(3);
  });

  /**
   * Neither credential is a rejection, not a global drain.
   *
   * Unreachable through the router — `identify()` returns a verified uuid or throws — so
   * this pins the handler's own behaviour if a context ever arrives with no identity at
   * all. The failure mode being guarded against is the empty id reaching the claim, where a
   * loosened predicate would read it as "no filter".
   */
  test("a context with neither credential is refused", async () => {
    const { repo } = twoTraders();

    await expect(runJobsAction(tickContext(repo, { userId: "" }))).rejects.toThrow(/signed in/i);
    expect(claims(repo)).toEqual([]);
  });
});
