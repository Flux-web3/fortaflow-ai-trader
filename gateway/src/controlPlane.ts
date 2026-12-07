/**
 * The gateway's view of durable state. Two implementations:
 *  - `MemoryControlPlane` (here): tests and local simulation;
 *  - `PostgrestControlPlane` (postgrest.ts): the `mt_gateway_*` SQL functions of migration
 *    0025, called with the gateway's service identity.
 *
 * INVARIANTS both must hold (tested against both):
 *  1. A credential is released only for a job whose lease token matches, whose lease has not
 *     expired, and whose connection is not revoked.
 *  2. A stale worker (lost lease) can neither heartbeat, fetch, rotate, nor finish.
 *  3. Revoke deletes the credential, cancels jobs, revokes the device, and nothing can
 *     resurrect the connection: `enqueue` and `finish` never touch a revoked connection.
 */
import type {
  GatewayBinding,
  GatewaySealed,
} from "../../supabase/functions/integrations/core/gatewaySeal";
import type { ManagedConnection, SyncJob } from "./model";
import type { Transition } from "./transitions";

export interface CredentialRecord {
  sealed: GatewaySealed;
  binding: GatewayBinding;
}

export interface AuditEvent {
  at: number;
  connectionId: string;
  userId: string;
  event: string;
  actor: "user" | "gateway" | "system";
  detail: Record<string, unknown>;
}

export interface ControlPlane {
  connection(connectionId: string): Promise<ManagedConnection | null>;
  runnable(now: number, limit: number): Promise<SyncJob[]>;
  running(): Promise<SyncJob[]>;
  lease(jobId: string, workerId: string, now: number, leaseMs: number): Promise<string | null>;
  heartbeat(jobId: string, token: string, now: number, leaseMs: number): Promise<boolean>;
  credential(jobId: string, token: string, now: number): Promise<CredentialRecord | null>;
  rotateDeviceToken(jobId: string, token: string, tokenHash: string): Promise<boolean>;
  finish(jobId: string, token: string, now: number, t: Transition): Promise<boolean>;
  enqueueDue(now: number, cadenceMs: number, maxQueued: number): Promise<number>;
  expireLeases(now: number): Promise<number>;
  markDeferred(connectionId: string, reason: string): Promise<void>;
  /** Revoked connections whose terminal instance has not been purged yet. */
  unpurgedRevoked(): Promise<string[]>;
  markPurged(connectionId: string): Promise<void>;
}

let seq = 0;
const nextId = () => `00000000-0000-4000-8000-${String(++seq).padStart(12, "0")}`;

/** In-memory store with the same invariants as the SQL functions. */
export class MemoryControlPlane implements ControlPlane {
  readonly connections = new Map<string, ManagedConnection>();
  readonly credentials = new Map<string, CredentialRecord>();
  readonly jobs = new Map<string, SyncJob>();
  readonly devices = new Map<string, { tokenHash: string | null; revokedAt: number | null }>();
  readonly audit: AuditEvent[] = [];
  readonly purged = new Set<string>();
  newToken: () => string = () => crypto.randomUUID();

  /* ---- customer-side operations (what the Edge action + SQL functions do) ---- */

  createConnection(
    c: Omit<
      ManagedConnection,
      | "state"
      | "reason"
      | "lastSuccessAt"
      | "historyFrom"
      | "historyTo"
      | "historyPartial"
      | "cursor"
      | "revokedAt"
    >,
    now: number,
  ): void {
    this.connections.set(c.connectionId, {
      ...c,
      state: "pending",
      reason: "",
      lastSuccessAt: null,
      historyFrom: null,
      historyTo: null,
      historyPartial: false,
      cursor: null,
      revokedAt: null,
    });
    this.enqueue(c.connectionId, c.userId, "validate", now);
    this.audit.push({
      at: now,
      connectionId: c.connectionId,
      userId: c.userId,
      event: "created",
      actor: "user",
      detail: {},
    });
  }

  storeCredential(connectionId: string, record: CredentialRecord): void {
    const c = this.connections.get(connectionId);
    if (!c || c.state === "revoked" || this.credentials.has(connectionId)) {
      throw new Error("credential refused");
    }
    this.credentials.set(connectionId, record);
  }

  revoke(connectionId: string, userId: string, now: number): boolean {
    const c = this.connections.get(connectionId);
    if (!c || c.userId !== userId) return false; // indistinguishable from "does not exist"
    if (c.state === "revoked") return true; // idempotent
    c.state = "revoked";
    c.revokedAt = new Date(now).toISOString();
    c.reason = "";
    this.credentials.delete(connectionId);
    for (const j of this.jobs.values()) {
      if (j.connectionId === connectionId && (j.status === "queued" || j.status === "running")) {
        j.status = "cancelled";
        j.leaseToken = null;
        j.leaseUntil = null;
      }
    }
    const d = this.devices.get(connectionId);
    if (d) d.revokedAt = now;
    this.audit.push({ at: now, connectionId, userId, event: "revoked", actor: "user", detail: {} });
    return true;
  }

  /* ---- gateway operations ---- */

  enqueue(
    connectionId: string,
    userId: string,
    kind: SyncJob["kind"],
    now: number,
  ): SyncJob | null {
    const c = this.connections.get(connectionId);
    if (!c || c.state === "revoked") return null;
    const open = [...this.jobs.values()].some(
      (j) => j.connectionId === connectionId && (j.status === "queued" || j.status === "running"),
    );
    if (open) return null;
    const job: SyncJob = {
      id: nextId(),
      connectionId,
      userId,
      kind,
      status: "queued",
      attempts: 0,
      runAfter: now,
      leaseToken: null,
      leaseUntil: null,
      workerId: null,
      lastError: "",
      createdAt: now,
    };
    this.jobs.set(job.id, job);
    return job;
  }

  async connection(id: string) {
    return this.connections.get(id) ?? null;
  }

  async runnable(now: number, limit: number) {
    return [...this.jobs.values()]
      .filter(
        (j) =>
          j.status === "queued" &&
          j.runAfter <= now &&
          this.connections.get(j.connectionId)?.state !== "revoked",
      )
      .slice(0, limit);
  }

  async running() {
    return [...this.jobs.values()].filter((j) => j.status === "running");
  }

  async lease(jobId: string, workerId: string, now: number, leaseMs: number) {
    const j = this.jobs.get(jobId);
    const c = j && this.connections.get(j.connectionId);
    if (!j || !c || j.status !== "queued" || j.runAfter > now || c.state === "revoked") return null;
    j.status = "running";
    j.leaseToken = this.newToken();
    j.leaseUntil = now + leaseMs;
    j.workerId = workerId;
    if (j.kind === "validate") c.state = "validating";
    return j.leaseToken;
  }

  private valid(jobId: string, token: string, now: number): SyncJob | null {
    const j = this.jobs.get(jobId);
    if (!j || j.status !== "running" || j.leaseToken !== token || (j.leaseUntil ?? 0) < now)
      return null;
    if (this.connections.get(j.connectionId)?.state === "revoked") return null;
    return j;
  }

  async heartbeat(jobId: string, token: string, now: number, leaseMs: number) {
    const j = this.valid(jobId, token, now);
    if (!j) return false;
    j.leaseUntil = now + leaseMs;
    return true;
  }

  async credential(jobId: string, token: string, now: number) {
    const j = this.valid(jobId, token, now);
    return j ? (this.credentials.get(j.connectionId) ?? null) : null;
  }

  async rotateDeviceToken(jobId: string, token: string, tokenHash: string) {
    const j = this.valid(jobId, token, Number.NEGATIVE_INFINITY) ?? this.jobs.get(jobId);
    if (!j || j.status !== "running" || j.leaseToken !== token) return false;
    if (this.connections.get(j.connectionId)?.state === "revoked") return false;
    this.devices.set(j.connectionId, { tokenHash, revokedAt: null });
    return true;
  }

  async finish(jobId: string, token: string, now: number, t: Transition) {
    const j = this.valid(jobId, token, now);
    if (!j) return false;
    const c = this.connections.get(j.connectionId)!;
    j.status = t.job.status;
    j.attempts = t.job.attempts;
    j.runAfter = t.job.runAfter;
    j.lastError = t.job.lastError;
    j.leaseToken = null;
    j.leaseUntil = null;
    Object.assign(c, t.connection);
    if (t.discardCredential) this.credentials.delete(c.connectionId);
    this.audit.push({
      at: now,
      connectionId: c.connectionId,
      userId: c.userId,
      event: t.audit.event,
      actor: "gateway",
      detail: t.audit.detail,
    });
    if (t.followUp) this.enqueue(c.connectionId, c.userId, t.followUp, now);
    return true;
  }

  async enqueueDue(now: number, cadenceMs: number, maxQueued: number) {
    let queued = [...this.jobs.values()].filter((j) => j.status === "queued").length;
    let n = 0;
    for (const c of this.connections.values()) {
      if (queued >= maxQueued) break;
      if (c.state !== "active" && c.state !== "error") continue;
      if (!this.credentials.has(c.connectionId)) continue;
      const last = c.lastSuccessAt === null ? 0 : Date.parse(c.lastSuccessAt);
      if (c.lastSuccessAt !== null && now - last < cadenceMs) continue;
      const kind = c.cursor === null ? "backfill" : "incremental";
      if (this.enqueue(c.connectionId, c.userId, kind, now)) {
        queued += 1;
        n += 1;
      }
    }
    return n;
  }

  async expireLeases(now: number) {
    let n = 0;
    for (const j of this.jobs.values()) {
      if (j.status === "running" && (j.leaseUntil ?? 0) < now) {
        j.status = "queued";
        j.leaseToken = null;
        j.leaseUntil = null;
        j.attempts += 1;
        n += 1;
      }
    }
    return n;
  }

  async markDeferred(connectionId: string, reason: string) {
    const c = this.connections.get(connectionId);
    if (c && c.state !== "revoked") c.reason = reason;
  }

  async unpurgedRevoked() {
    return [...this.connections.values()]
      .filter((c) => c.state === "revoked" && !this.purged.has(c.connectionId))
      .map((c) => c.connectionId);
  }

  async markPurged(connectionId: string) {
    this.purged.add(connectionId);
  }
}
