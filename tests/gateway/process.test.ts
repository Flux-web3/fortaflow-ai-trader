/**
 * FFB-134 — process-level isolation and the Wine runtime supervisor.
 *
 *  - ChildProcessRunner: a real OS process per account job, minimal environment, credential
 *    over stdin only, real HTTP ingest. Resource use is measured and printed.
 *  - WineMt5Runtime: driven by a FAKE terminal executable (fake-terminal.ts). Proves the
 *    supervisor's file handling, credential scrubbing and process control — NOT MetaTrader.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  mkdtempSync,
  existsSync,
  readFileSync,
  statSync,
  writeFileSync,
  mkdirSync,
  readdirSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { HttpIngestPort } from "../../gateway/src/ingest";
import { DEFAULT_LIMITS } from "../../gateway/src/model";
import { logger, Redactor } from "../../gateway/src/redact";
import { ChildProcessRunner } from "../../gateway/src/runners";
import { startupIni, WineMt5Runtime } from "../../gateway/src/wine";
import { runAccountJob } from "../../gateway/src/worker";
import { account, OFFSET, SERVER } from "./helpers";

const ROOT = new URL("../../", import.meta.url).pathname;
const tokens = new Map<string, string>(); // token → connection
const received: Array<{ auth: string; action: string; body: Record<string, unknown> }> = [];
let server: ReturnType<typeof Bun.serve>;

beforeAll(() => {
  server = Bun.serve({
    port: 0,
    async fetch(req) {
      const auth = (req.headers.get("authorization") ?? "").replace(/^Bearer /, "");
      const body = (await req.json()) as Record<string, unknown>;
      received.push({ auth, action: String(body["action"]), body });
      if (!tokens.has(auth)) return new Response("{}", { status: 401 });
      if (body["action"] === "ingest") {
        const n = (k: string) => (Array.isArray(body[k]) ? (body[k] as unknown[]).length : 0);
        return Response.json({
          ok: true,
          runId: body["runId"],
          accepted: {
            account: 1,
            positions: n("positions"),
            orders: n("orders"),
            deals: n("deals"),
          },
        });
      }
      return Response.json({ ok: true });
    },
  });
});
afterAll(() => server.stop(true));

const CONN = "c0ffee00-0000-4000-8000-000000000001";

describe("per-account worker process (ChildProcessRunner)", () => {
  test("runs a job in a separate process with no secrets in env, argv or output", async () => {
    const a = account("5551234");
    const dataRoot = mkdtempSync(join(tmpdir(), "ffgw-"));
    const sink: string[] = [];
    const token = "devtok-" + "9".repeat(40);
    tokens.set(token, CONN);
    const runner = new ChildProcessRunner({
      command: [process.execPath, join(ROOT, "gateway/src/workerMain.ts")],
      config: {
        runtime: "simulated",
        ingestUrl: `http://127.0.0.1:${server.port}/functions/v1/connector`,
        simFixture: JSON.stringify({ servers: [[SERVER, OFFSET]], accounts: [a] }),
      },
      dataRoot,
      memoryPerTerminalMiB: 512,
      sink: (l) => sink.push(l),
      env: {
        PATH: process.env["PATH"],
        SUPABASE_SERVICE_ROLE_KEY: "service-key-must-not-leak",
        GATEWAY_PRIVATE_JWK: '{"d":"x"}',
      },
    });
    expect(Object.keys(runner.childEnv(join(dataRoot, CONN))).sort()).toEqual(["HOME", "PATH"]);
    const t0 = performance.now();
    const outcome = await runner.run({
      job: {
        jobId: "job-1",
        kind: "backfill",
        connectionId: CONN,
        expected: { server: SERVER, login: "5551234" },
        windows: [{ from: Date.now() - 86_400_000 * 60, to: Date.now() }],
        workDir: join(dataRoot, CONN),
        timeoutMs: 30_000,
      },
      credential: { server: SERVER, login: "5551234", investorPassword: a.investorPassword },
      deviceToken: token,
    });
    const wallMs = Math.round(performance.now() - t0);
    expect(outcome.ok).toBe(true);
    if (outcome.ok) expect(outcome.accepted.deals).toBeGreaterThan(0);
    // The only bearer the ingest ever saw is this connection's device token.
    expect(new Set(received.map((r) => r.auth))).toEqual(new Set([token]));
    expect(received.map((r) => r.action)).toEqual(["heartbeat", "ingest"]);
    // Nothing secret in the child's logs or in what crossed the wire.
    const all = JSON.stringify({ sink, received });
    expect(all).not.toContain(a.investorPassword);
    expect(JSON.stringify(sink)).not.toContain(token);
    expect(statSync(join(dataRoot, CONN)).mode & 0o777).toBe(0o700);
    console.log(
      `[measure] child worker job wall time ${wallMs} ms (simulated terminal, includes process start)`,
    );
  }, 30_000);

  test("a crashed worker process is reported as a retryable crash, never as success", async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), "ffgw-"));
    const runner = new ChildProcessRunner({
      command: [process.execPath, "-e", "process.exit(9)"],
      config: {},
      dataRoot,
      memoryPerTerminalMiB: 512,
      sink: () => {},
    });
    const outcome = await runner.run({
      job: {
        jobId: "j",
        kind: "incremental",
        connectionId: CONN,
        expected: { server: SERVER, login: "1" },
        windows: [],
        workDir: join(dataRoot, CONN),
        timeoutMs: 5000,
      },
      credential: { server: SERVER, login: "1", investorPassword: "pw-xyz-123" },
      deviceToken: "t".repeat(40),
    });
    expect(outcome).toMatchObject({ ok: false, code: "terminal_crashed", retryable: true });
  });
});

// The managed gateway runs on Linux hosts only (Wine, POSIX process groups via `kill(-pid)`).
// On a Windows developer machine this suite is reported as skipped, not failed; Linux CI runs it.
describe.skipIf(process.platform === "win32")(
  "WineMt5Runtime supervisor (fake terminal — not MetaTrader)",
  () => {
    const PW = "inv-Wine-S3cret!";
    function template(): string {
      const t = mkdtempSync(join(tmpdir(), "ffgw-tpl-"));
      writeFileSync(join(t, "terminal64.exe"), "fake");
      writeFileSync(
        join(t, "fake-broker.json"),
        JSON.stringify({ login: "5551234", server: SERVER, investorPassword: PW }),
      );
      mkdirSync(join(t, "MQL5/Experts/FortaFlow"), { recursive: true });
      return t;
    }
    const rt = (dataRoot: string, tpl: string) =>
      new WineMt5Runtime({
        wine: [process.execPath, join(ROOT, "tests/gateway/fake-terminal.ts")],
        templateDir: tpl,
        dataRoot,
        pollMs: 20,
        helloTimeoutMs: 10_000,
        readTimeoutMs: 10_000,
      });

    test("startup config is read-only by construction", () => {
      const ini = startupIni({ server: SERVER, login: "1", investorPassword: "p" }, "EURUSD");
      expect(ini).toContain("AllowLiveTrading=0");
      expect(ini).toContain("AllowDllImport=0");
      expect(ini).toContain("KeepPrivate=0");
      expect(() =>
        startupIni(
          { server: SERVER, login: "1", investorPassword: "p\r\nAllowLiveTrading=1" },
          "EURUSD",
        ),
      ).toThrow();
    });

    test("login → read → stop: credential leaves the disk at hello; terminal env is minimal", async () => {
      const dataRoot = mkdtempSync(join(tmpdir(), "ffgw-data-"));
      const r = new Redactor();
      const runtime = rt(dataRoot, template());
      const t0 = performance.now();
      const outcome = await runAccountJob({
        job: {
          jobId: "j1",
          kind: "validate",
          connectionId: CONN,
          expected: { server: SERVER, login: "5551234" },
          windows: [{ from: Date.now() - 86_400_000, to: Date.now() }],
          workDir: join(dataRoot, CONN),
          timeoutMs: 20_000,
        },
        credential: { server: SERVER, login: "5551234", investorPassword: PW },
        deviceToken: "d".repeat(40),
        runtime,
        ingest: {
          heartbeat: async () => {},
          ingest: async () => ({ accepted: { account: 1, positions: 0, orders: 0, deals: 0 } }),
        },
        log: logger(r, () => {}),
        redactor: r,
        newId: () => crypto.randomUUID(),
      });
      const ms = Math.round(performance.now() - t0);
      expect(outcome.ok).toBe(true);
      const dir = join(dataRoot, CONN);
      const seen = JSON.parse(readFileSync(join(dir, "fake-seen.json"), "utf8")) as Record<
        string,
        unknown
      >;
      expect(seen).toMatchObject({
        login: "5551234",
        server: SERVER,
        allowLiveTrading: "0",
        keepPrivate: "0",
      });
      expect(seen["env"]).toEqual(["HOME", "PATH", "WINEDEBUG", "WINEPREFIX"]);
      expect(existsSync(join(dir, "config/fortaflow-start.ini"))).toBe(false);
      // No file anywhere in the instance still contains the password.
      const walk = (d: string): string[] =>
        readdirSync(d, { withFileTypes: true }).flatMap((e) =>
          e.isDirectory() ? walk(join(d, e.name)) : [join(d, e.name)],
        );
      // (fake-broker.json is the FAKE broker's own record of the password, i.e. test scaffolding.)
      for (const f of walk(dir).filter((f) => !f.endsWith("fake-broker.json"))) {
        expect(readFileSync(f).toString("utf8")).not.toContain(PW);
      }
      console.log(
        `[measure] fake-terminal validate job ${ms} ms (process spawn + file IPC only; NOT MT5 startup)`,
      );
      await runtime.purge(CONN);
      expect(existsSync(dir)).toBe(false);
    }, 30_000);

    test("a wrong password is detected from the UTF-16 journal as auth_failed; config scrubbed", async () => {
      const dataRoot = mkdtempSync(join(tmpdir(), "ffgw-data-"));
      const r = new Redactor();
      const outcome = await runAccountJob({
        job: {
          jobId: "j2",
          kind: "validate",
          connectionId: CONN,
          expected: { server: SERVER, login: "5551234" },
          windows: [],
          workDir: join(dataRoot, CONN),
          timeoutMs: 20_000,
        },
        credential: { server: SERVER, login: "5551234", investorPassword: "wrong-password" },
        deviceToken: "d".repeat(40),
        runtime: rt(dataRoot, template()),
        ingest: {
          heartbeat: async () => {},
          ingest: async () => ({ accepted: { account: 0, positions: 0, orders: 0, deals: 0 } }),
        },
        log: logger(r, () => {}),
        redactor: r,
        newId: () => crypto.randomUUID(),
      });
      expect(outcome).toMatchObject({ ok: false, code: "auth_failed", retryable: false });
      expect(existsSync(join(dataRoot, CONN, "config/fortaflow-start.ini"))).toBe(false);
    }, 30_000);

    test("instance paths are derived only from a UUID connection id", () => {
      const runtime = rt(mkdtempSync(join(tmpdir(), "ffgw-")), template());
      expect(() => runtime.dirFor("../../etc")).toThrow();
    });
  },
);

describe("HttpIngestPort", () => {
  test("401 is a non-retryable revoke; 5xx/429 retryable; other 4xx rejected", async () => {
    const mk = (status: number) =>
      new HttpIngestPort("http://x", async () => new Response("{}", { status }));
    await expect(
      mk(401).heartbeat("t", {
        terminalOnline: true,
        terminal: { build: 1, company: null, name: "x" },
        mt: { login: null, server: null },
      }),
    ).rejects.toMatchObject({ code: "revoked", retryable: false });
    await expect(
      mk(503).ingest("t", {
        runId: "r",
        window: { from: "a", to: "b" },
        final: true,
        orders: [],
        deals: [],
      }),
    ).rejects.toMatchObject({ code: "ingest_unavailable", retryable: true });
    await expect(
      mk(429).ingest("t", {
        runId: "r",
        window: { from: "a", to: "b" },
        final: true,
        orders: [],
        deals: [],
      }),
    ).rejects.toMatchObject({ retryable: true });
    await expect(
      mk(400).ingest("t", {
        runId: "r",
        window: { from: "a", to: "b" },
        final: true,
        orders: [],
        deals: [],
      }),
    ).rejects.toMatchObject({ code: "ingest_rejected", retryable: false });
  });
  test("limits default to a conservative freemium envelope", () => {
    expect(DEFAULT_LIMITS.maxConcurrentJobs).toBeLessThanOrEqual(2);
    expect(DEFAULT_LIMITS.maxInitialHistoryDays).toBeLessThanOrEqual(90);
  });
});
