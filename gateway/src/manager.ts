/**
 * The gateway manager: the long-running supervisor on a FortaFlow-controlled host.
 *
 * It is the ONLY component that holds the gateway's private key and the control-plane
 * service identity. It never runs a terminal itself: each admitted job is handed to a
 * `JobRunner`, which (in production) is a separate OS process per account that receives
 * exactly one decrypted credential and one device token over stdin and nothing else.
 */
import {
  openInGateway,
  type GatewayPrivateKey,
} from "../../supabase/functions/integrations/core/gatewaySeal";
import type { ControlPlane } from "./controlPlane";
import { admit, fairOrder, planWindows } from "./governor";
import type { GatewayLimits, SyncJob } from "./model";
import type { Logger } from "./redact";
import type { InvestorCredential } from "./runtime";
import { applyOutcome } from "./transitions";
import type { AccountJob, JobOutcome } from "./worker";

export interface RunnerInput {
  job: AccountJob;
  credential: InvestorCredential;
  deviceToken: string;
}

export interface JobRunner {
  run(input: RunnerInput): Promise<JobOutcome>;
  /** Stop a connection's running job now (revoke, lease loss). Idempotent. */
  kill(connectionId: string): Promise<void>;
  /** Remove a connection's terminal instance and files. Idempotent. */
  purge(connectionId: string): Promise<void>;
  /** Live terminals and the memory reserved for them (MiB). */
  load(): { liveTerminals: number; reservedMemoryMiB: number };
}

export interface ManagerOptions {
  store: ControlPlane;
  key: GatewayPrivateKey;
  runner: JobRunner;
  limits: GatewayLimits;
  log: Logger;
  workerId: string;
  dataRoot: string;
  requestedHistoryDays: number;
  now?: () => number;
  random?: () => number;
}

export interface TickReport {
  expired: number;
  purged: number;
  enqueued: number;
  started: number;
  deferred: Array<{ connectionId: string; reason: string }>;
  outcomes: Array<{ jobId: string; ok: boolean; code?: string }>;
}

const DEFER_TEXT: Record<string, string> = {
  global_concurrency:
    "FortaFlow's sync capacity is full; this sync is queued. Last synced data is kept.",
  user_concurrency: "Another of your accounts is syncing; this one is queued.",
  terminal_cap:
    "All FortaFlow terminal slots are busy; this sync is queued. Last synced data is kept.",
  memory_budget:
    "FortaFlow's worker memory budget is full; this sync is queued. Last synced data is kept.",
};

async function sha256Hex(text: string): Promise<string> {
  const d = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
  return Array.from(d, (b) => b.toString(16).padStart(2, "0")).join("");
}

function newDeviceToken(): string {
  const b = crypto.getRandomValues(new Uint8Array(32));
  return Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
}

export class GatewayManager {
  private readonly now: () => number;
  private readonly random: () => number;
  constructor(private readonly o: ManagerOptions) {
    this.now = o.now ?? Date.now;
    this.random = o.random ?? Math.random;
  }

  /** Per-account working directory: derived from the connection id only, never shared. */
  workDirFor(connectionId: string): string {
    if (!/^[0-9a-f-]{36}$/i.test(connectionId)) throw new Error("invalid connection id");
    return `${this.o.dataRoot}/${connectionId}`;
  }

  async tick(): Promise<TickReport> {
    const { store, limits, runner, log } = this.o;
    const now = this.now();
    const report: TickReport = {
      expired: await store.expireLeases(now),
      purged: 0,
      enqueued: 0,
      started: 0,
      deferred: [],
      outcomes: [],
    };

    for (const id of await store.unpurgedRevoked()) {
      await runner.kill(id);
      await runner.purge(id);
      await store.markPurged(id);
      report.purged += 1;
    }

    report.enqueued = await store.enqueueDue(now, limits.syncCadenceMs, limits.maxQueuedJobs);

    const running = await store.running();
    const runningByUser = new Map<string, number>();
    for (const j of running) runningByUser.set(j.userId, (runningByUser.get(j.userId) ?? 0) + 1);
    let runningJobs = running.length;
    const launched: Promise<void>[] = [];

    for (const job of fairOrder(
      await store.runnable(now, limits.maxQueuedJobs),
      runningByUser,
      now,
    )) {
      const load = runner.load();
      const decision = admit(
        job,
        {
          runningJobs,
          runningByUser,
          liveTerminals: load.liveTerminals,
          reservedMemoryMiB: load.reservedMemoryMiB,
        },
        limits,
      );
      if (!decision.admit) {
        const reason = DEFER_TEXT[decision.reason] ?? "Sync queued.";
        await store.markDeferred(job.connectionId, reason);
        report.deferred.push({ connectionId: job.connectionId, reason: decision.reason });
        continue;
      }
      const token = await store.lease(job.id, this.o.workerId, now, limits.leaseMs);
      if (token === null) continue; // someone else got it, or it was revoked meanwhile
      runningJobs += 1;
      runningByUser.set(job.userId, (runningByUser.get(job.userId) ?? 0) + 1);
      report.started += 1;
      launched.push(
        this.execute(job, token, report).catch((e) => {
          log.error("job execution failed outside the worker", { jobId: job.id, error: String(e) });
        }),
      );
    }
    await Promise.all(launched);
    return report;
  }

  private async execute(job: SyncJob, token: string, report: TickReport): Promise<void> {
    const { store, limits, runner } = this.o;
    const conn = await store.connection(job.connectionId);
    const record = await store.credential(job.id, token, this.now());
    if (conn === null || record === null) {
      // Revoked (or vanished) between lease and fetch: nothing to run, nothing to write.
      await runner.kill(job.connectionId);
      report.outcomes.push({ jobId: job.id, ok: false, code: "revoked" });
      return;
    }

    let credential: InvestorCredential;
    try {
      const fields = await openInGateway(this.o.key, record.sealed, {
        ...record.binding,
        // The binding is re-derived from the registry, not trusted from the credential row.
        connectionId: conn.connectionId,
        userId: conn.userId,
        server: conn.server,
        login: conn.login,
        purpose: "mt5-investor-readonly",
      });
      const pw = fields["investorPassword"];
      if (typeof pw !== "string" || pw === "") throw new Error("no investor password");
      credential = { server: conn.server, login: conn.login, investorPassword: pw };
    } catch {
      const outcome: JobOutcome = {
        ok: false,
        code: "auth_failed",
        retryable: false,
        message: "The stored credential could not be opened. Reconnect the account.",
        discardCredential: true,
        metrics: {
          startupMs: null,
          totalMs: 0,
          reads: 0,
          rows: { positions: 0, orders: 0, deals: 0 },
        },
      };
      await store.finish(
        job.id,
        token,
        this.now(),
        applyOutcome(conn, job, outcome, this.now(), limits, this.random),
      );
      report.outcomes.push({ jobId: job.id, ok: false, code: outcome.code });
      return;
    }

    const deviceToken = newDeviceToken();
    if (!(await store.rotateDeviceToken(job.id, token, await sha256Hex(deviceToken)))) {
      await runner.kill(job.connectionId);
      report.outcomes.push({ jobId: job.id, ok: false, code: "lease_lost" });
      return;
    }

    const now = this.now();
    const accountJob: AccountJob = {
      jobId: job.id,
      kind: job.kind,
      connectionId: conn.connectionId,
      expected: { server: conn.server, login: conn.login },
      windows: planWindows(job.kind, now, conn.cursor, this.o.requestedHistoryDays, limits),
      workDir: this.workDirFor(conn.connectionId),
      timeoutMs: limits.jobTimeoutMs,
    };

    // Keep the lease alive while the job runs; losing it (revoke, expiry) kills the job.
    let leaseLost = false;
    const beat = setInterval(
      () => {
        void store.heartbeat(job.id, token, this.now(), limits.leaseMs).then(async (ok) => {
          if (!ok && !leaseLost) {
            leaseLost = true;
            await runner.kill(job.connectionId);
          }
        });
      },
      Math.max(1000, Math.floor(limits.leaseMs / 3)),
    );

    let outcome: JobOutcome;
    try {
      outcome = await runner.run({ job: accountJob, credential, deviceToken });
    } finally {
      clearInterval(beat);
      credential.investorPassword = "";
    }
    const latest = (await store.connection(job.connectionId)) ?? conn;
    const finished = await store.finish(
      job.id,
      token,
      this.now(),
      applyOutcome(latest, job, outcome, this.now(), limits, this.random),
    );
    report.outcomes.push(
      finished
        ? { jobId: job.id, ok: outcome.ok, ...(outcome.ok ? {} : { code: outcome.code }) }
        : { jobId: job.id, ok: false, code: "lease_lost" },
    );
  }
}
