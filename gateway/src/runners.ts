/**
 * How a job reaches a terminal.
 *
 *  - `InProcessRunner`: calls `runAccountJob` directly. Tests only.
 *  - `ChildProcessRunner`: one OS process per account job (`workerMain.ts`). The child gets a
 *    MINIMAL environment (no service key, no private key, no other account's anything); its
 *    one credential and one device token arrive over stdin and are never placed in argv or
 *    env (both are visible to other processes on the host). Its stdout carries only the
 *    secret-free outcome. The manager can kill it at any time (revoke, lease loss, timeout).
 */
import { spawn, type ChildProcess } from "node:child_process";
import { mkdir, rm } from "node:fs/promises";

import { GatewayError } from "./model";
import type { JobRunner, RunnerInput } from "./manager";
import type { IngestPort } from "./ingest";
import { logger, Redactor, type Sink } from "./redact";
import type { TerminalRuntime } from "./runtime";
import { runAccountJob, type JobOutcome } from "./worker";

export class InProcessRunner implements JobRunner {
  private readonly active = new Set<string>();
  readonly killed: string[] = [];
  readonly purged: string[] = [];
  constructor(
    private readonly runtime: TerminalRuntime,
    private readonly ingest: IngestPort,
    private readonly sink: Sink,
    private readonly memoryPerTerminalMiB = 512,
  ) {}

  async run(input: RunnerInput): Promise<JobOutcome> {
    this.active.add(input.job.connectionId);
    const redactor = new Redactor();
    try {
      return await runAccountJob({
        ...input,
        runtime: this.runtime,
        ingest: this.ingest,
        redactor,
        log: logger(redactor, this.sink, { connectionId: input.job.connectionId }),
        newId: () => crypto.randomUUID(),
      });
    } finally {
      this.active.delete(input.job.connectionId);
    }
  }
  async kill(connectionId: string) {
    this.killed.push(connectionId);
  }
  async purge(connectionId: string) {
    this.purged.push(connectionId);
    await this.runtime.purge(connectionId);
  }
  load() {
    return {
      liveTerminals: this.active.size,
      reservedMemoryMiB: this.active.size * this.memoryPerTerminalMiB,
    };
  }
}

/** Environment variables a worker child may inherit. Everything else is dropped. */
export const CHILD_ENV_ALLOW = ["PATH", "LANG", "TZ", "WINEDEBUG"] as const;

export interface ChildRunnerOptions {
  /** e.g. ["bun", "gateway/src/workerMain.ts"] */
  command: string[];
  /** Non-secret runtime configuration passed to the child (runtime kind, ingest URL, paths). */
  config: Record<string, string>;
  dataRoot: string;
  memoryPerTerminalMiB: number;
  sink: Sink;
  env?: NodeJS.ProcessEnv;
}

export class ChildProcessRunner implements JobRunner {
  private readonly children = new Map<string, ChildProcess>();
  constructor(private readonly o: ChildRunnerOptions) {}

  childEnv(workDir: string): Record<string, string> {
    const src = this.o.env ?? process.env;
    const env: Record<string, string> = { HOME: workDir };
    for (const k of CHILD_ENV_ALLOW) if (src[k] !== undefined) env[k] = src[k] as string;
    return env;
  }

  async run(input: RunnerInput): Promise<JobOutcome> {
    const { job } = input;
    await mkdir(job.workDir, { recursive: true, mode: 0o700 });
    const [cmd, ...args] = this.o.command;
    const child = spawn(cmd!, args, {
      env: this.childEnv(job.workDir),
      stdio: ["pipe", "pipe", "pipe"],
      cwd: process.cwd(),
    });
    this.children.set(job.connectionId, child);
    const redactor = new Redactor();
    redactor.add(input.credential.investorPassword);
    redactor.add(input.deviceToken);
    let out = "";
    child.stdout!.on("data", (d) => (out += String(d)));
    child.stderr!.on("data", (d) => {
      for (const line of String(d).split("\n")) if (line.trim()) this.o.sink(redactor.text(line));
    });
    child.stdin!.end(JSON.stringify({ ...input, config: this.o.config }));
    const timeout = setTimeout(() => child.kill("SIGKILL"), job.timeoutMs + 5000);
    const code: number | null = await new Promise((r) => child.on("close", (c) => r(c)));
    clearTimeout(timeout);
    this.children.delete(job.connectionId);
    const last = out.trim().split("\n").pop() ?? "";
    try {
      const parsed = JSON.parse(last) as { outcome?: JobOutcome };
      if (parsed.outcome) return parsed.outcome;
    } catch {
      /* fall through */
    }
    const e = new GatewayError("terminal_crashed", `The account worker exited (${code}).`, true);
    return {
      ok: false,
      code: e.code,
      retryable: true,
      message: e.message,
      discardCredential: false,
      metrics: {
        startupMs: null,
        totalMs: 0,
        reads: 0,
        rows: { positions: 0, orders: 0, deals: 0 },
      },
    };
  }

  async kill(connectionId: string) {
    this.children.get(connectionId)?.kill("SIGKILL");
  }

  async purge(connectionId: string) {
    if (!/^[0-9a-f-]{36}$/i.test(connectionId)) return;
    await rm(`${this.o.dataRoot}/${connectionId}`, { recursive: true, force: true });
  }

  load() {
    return {
      liveTerminals: this.children.size,
      reservedMemoryMiB: this.children.size * this.o.memoryPerTerminalMiB,
    };
  }
}
