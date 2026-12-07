/**
 * One sync job for ONE account, start to finish. Runs inside the per-account worker process
 * (`workerMain.ts`), which holds exactly one credential and one device token — never the
 * service key, never the gateway's private key, never another account's anything.
 *
 * Steps: start an isolated terminal → investor login → verify identity (fail closed) →
 * refuse trade-capable credentials → heartbeat → read bounded windows → map → ingest →
 * report an outcome. The terminal is always stopped, whatever happens.
 */
import { mapSnapshot, parseSnapshot, SnapshotError } from "./bridge";
import type { HistoryWindow } from "./governor";
import type { IngestPort } from "./ingest";
import { GatewayError, type JobKind } from "./model";
import type { Logger, Redactor } from "./redact";
import type { InvestorCredential, TerminalRuntime } from "./runtime";

export interface AccountJob {
  jobId: string;
  kind: JobKind;
  connectionId: string;
  /** The identity the customer registered: the terminal must match it exactly. */
  expected: { server: string; login: string };
  windows: HistoryWindow[];
  workDir: string;
  /** Wall-clock budget for the whole job; the worker turns it into a deadline on ITS clock. */
  timeoutMs: number;
}

export interface JobMetrics {
  startupMs: number | null;
  totalMs: number;
  reads: number;
  rows: { positions: number; orders: number; deals: number };
}

export type JobOutcome =
  | {
      ok: true;
      /** New cursor (ISO): end of the leading run of completely-read windows; null = unchanged. */
      cursor: string | null;
      historyFrom: string | null;
      historyTo: string | null;
      historyPartial: boolean;
      positionsComplete: boolean;
      accepted: { positions: number; orders: number; deals: number };
      refused: { positions: number; orders: number; deals: number };
      notes: string[];
      metrics: JobMetrics;
    }
  | {
      ok: false;
      code: GatewayError["code"];
      retryable: boolean;
      /** Secret-free, customer-readable. */
      message: string;
      /** The credential must be destroyed (e.g. a trade-capable password was supplied). */
      discardCredential: boolean;
      metrics: JobMetrics;
    };

const iso = (ms: number) => new Date(ms).toISOString();

export async function runAccountJob(input: {
  job: AccountJob;
  credential: InvestorCredential;
  deviceToken: string;
  runtime: TerminalRuntime;
  ingest: IngestPort;
  log: Logger;
  redactor: Redactor;
  newId: () => string;
}): Promise<JobOutcome> {
  const { job, credential, deviceToken, runtime, ingest, log, redactor } = input;
  redactor.add(credential.investorPassword);
  redactor.add(deviceToken);
  const t0 = Date.now();
  const deadline = t0 + job.timeoutMs;
  const metrics: JobMetrics = {
    startupMs: null,
    totalMs: 0,
    reads: 0,
    rows: { positions: 0, orders: 0, deals: 0 },
  };
  const fail = (e: unknown): JobOutcome => {
    const g =
      e instanceof GatewayError
        ? e
        : e instanceof SnapshotError
          ? new GatewayError(
              "invalid_snapshot",
              "The bridge returned an unreadable snapshot.",
              true,
            )
          : new GatewayError("terminal_crashed", "The terminal worker failed unexpectedly.", true);
    metrics.totalMs = Date.now() - t0;
    log.warn("account job failed", { jobId: job.jobId, code: g.code, retryable: g.retryable });
    return {
      ok: false,
      code: g.code,
      retryable: g.retryable,
      message: redactor.text(g.message),
      discardCredential: g.code === "trade_credential_refused",
      metrics,
    };
  };

  if (credential.server !== job.expected.server || credential.login !== job.expected.login) {
    return fail(
      new GatewayError(
        "account_mismatch",
        "The credential does not belong to this connection.",
        false,
      ),
    );
  }

  let session: Awaited<ReturnType<TerminalRuntime["start"]>> | null = null;
  try {
    session = await runtime.start(
      { connectionId: job.connectionId, workDir: job.workDir, log, redactor, deadline },
      credential,
    );
    const hello = await session.hello();
    metrics.startupMs = Date.now() - t0;

    // Identity: fail closed on anything but an exact match. Matching loosely is how one
    // customer's data ends up under another customer's connection.
    if (hello.login !== job.expected.login || hello.server !== job.expected.server) {
      throw new GatewayError(
        "account_mismatch",
        "The terminal signed in to a different account than the one registered.",
        false,
      );
    }
    // Read-only enforcement at the credential level: a password that can trade is refused
    // and discarded, never used. Unknown is also refused — we cannot prove read-only.
    if (hello.tradeAllowed !== false) {
      throw new GatewayError(
        "trade_credential_refused",
        "That password allows trading. Only the read-only investor password is accepted.",
        false,
      );
    }

    await ingest.heartbeat(deviceToken, {
      terminalOnline: true,
      terminal: { build: hello.terminalBuild, company: null, name: "FortaFlow managed MT5" },
      mt: { login: hello.login, server: hello.server },
    });

    const offset = Math.round((hello.serverTime - hello.gmtTime) / 900) * 900;
    const runId = input.newId();
    const accepted = { positions: 0, orders: 0, deals: 0 };
    const refused = { positions: 0, orders: 0, deals: 0 };
    const notes = new Set<string>();
    let leadingComplete = true;
    let cursor: string | null = null;
    let historyFrom: string | null = null;
    let positionsComplete = false;

    for (let i = 0; i < job.windows.length; i++) {
      if (Date.now() > deadline)
        throw new GatewayError("timeout", "The sync ran out of time.", true);
      const w = job.windows[i]!;
      const requestId = input.newId();
      const raw = await session.read({
        requestId,
        fromServer: Math.floor(w.from / 1000) + offset,
        toServer: Math.floor(w.to / 1000) + offset,
      });
      metrics.reads += 1;
      const mapped = mapSnapshot(parseSnapshot(raw, requestId));
      if (
        mapped.identity.login !== job.expected.login ||
        mapped.identity.server !== job.expected.server
      ) {
        throw new GatewayError(
          "account_mismatch",
          "A snapshot reported a different account.",
          false,
        );
      }
      const last = i === job.windows.length - 1;
      const historyComplete = mapped.complete.deals && mapped.complete.historyOrders;
      // Open positions are current state: only the final chunk speaks for them, and only if
      // the read was complete (ingest prunes against a present `positions` array).
      const body = {
        runId,
        window: { from: iso(w.from), to: iso(w.to) },
        final: last,
        ...(i === 0 || last ? { account: mapped.payload.account } : {}),
        ...(last && mapped.payload.positions !== undefined
          ? { positions: mapped.payload.positions }
          : {}),
        orders: mapped.payload.orders,
        deals: mapped.payload.deals,
      };
      const receipt = await ingest.ingest(deviceToken, body);
      accepted.positions += receipt.accepted.positions;
      accepted.orders += receipt.accepted.orders;
      accepted.deals += receipt.accepted.deals;
      refused.positions += mapped.refused.positions;
      refused.orders += mapped.refused.orders;
      refused.deals += mapped.refused.deals;
      metrics.rows.positions += last ? (mapped.payload.positions?.length ?? 0) : 0;
      metrics.rows.orders += mapped.payload.orders.length;
      metrics.rows.deals += mapped.payload.deals.length;
      for (const n of mapped.notes) notes.add(n);
      if (last) positionsComplete = mapped.complete.positions;
      if (historyComplete && leadingComplete) {
        cursor = iso(w.to);
        historyFrom ??= iso(w.from);
      } else {
        leadingComplete = false;
      }
    }
    metrics.totalMs = Date.now() - t0;
    const historyPartial = !leadingComplete;
    log.info("account job succeeded", {
      jobId: job.jobId,
      reads: metrics.reads,
      historyPartial,
      positionsComplete,
    });
    return {
      ok: true,
      cursor,
      historyFrom,
      historyTo: cursor,
      historyPartial,
      positionsComplete,
      accepted,
      refused,
      notes: [...notes],
      metrics,
    };
  } catch (e) {
    return fail(e);
  } finally {
    if (session !== null) await session.stop().catch(() => undefined);
  }
}
