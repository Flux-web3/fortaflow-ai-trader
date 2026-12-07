/**
 * Production control plane: migration 0025's tables and `mt_gateway_g_*` functions over
 * PostgREST, authenticated as the gateway's service identity. The lease-token invariants are
 * enforced by the SQL functions themselves (tests/sql/mt_gateway.sql); this class adds none
 * of its own trust. Clock: the database's `now()` is authoritative for leases; the `now`
 * arguments of the port are used only for the in-memory implementation.
 */
import type { ControlPlane, CredentialRecord } from "./controlPlane";
import { managedConnectionFromRow as toConnection } from "../../src/lib/integrations/managedMt";
import type { SyncJob } from "./model";
import type { Transition } from "./transitions";

type Fetch = (url: string, init: RequestInit) => Promise<Response>;
type Row = Record<string, unknown>;

const ms = (v: unknown) => (typeof v === "string" ? Date.parse(v) : 0);
function toJob(r: Row): SyncJob {
  return {
    id: String(r["id"]),
    connectionId: String(r["connection_id"]),
    userId: String(r["user_id"]),
    kind: r["kind"] as SyncJob["kind"],
    status: r["status"] as SyncJob["status"],
    attempts: Number(r["attempts"] ?? 0),
    runAfter: ms(r["run_after"]),
    leaseToken: (r["lease_token"] as string | null) ?? null,
    leaseUntil: r["lease_until"] ? ms(r["lease_until"]) : null,
    workerId: (r["worker_id"] as string | null) ?? null,
    lastError: String(r["last_error"] ?? ""),
    createdAt: ms(r["created_at"]),
  };
}

export class PostgrestControlPlane implements ControlPlane {
  constructor(
    private readonly baseUrl: string,
    private readonly serviceKey: string,
    private readonly fetchFn: Fetch = (u, i) => fetch(u, i),
  ) {}

  private headers(extra: Record<string, string> = {}): Record<string, string> {
    return {
      apikey: this.serviceKey,
      authorization: `Bearer ${this.serviceKey}`,
      "content-type": "application/json",
      ...extra,
    };
  }

  private async get(path: string): Promise<Row[]> {
    const r = await this.fetchFn(`${this.baseUrl}/rest/v1/${path}`, { headers: this.headers() });
    if (!r.ok) throw new Error(`control plane GET failed (${r.status})`);
    return (await r.json()) as Row[];
  }

  private async rpc<T>(fn: string, args: Row): Promise<T> {
    const r = await this.fetchFn(`${this.baseUrl}/rest/v1/rpc/${fn}`, {
      method: "POST",
      headers: this.headers(),
      body: JSON.stringify(args),
    });
    if (!r.ok) throw new Error(`control plane RPC ${fn} failed (${r.status})`);
    return (await r.json()) as T;
  }

  private async patch(path: string, body: Row): Promise<void> {
    const r = await this.fetchFn(`${this.baseUrl}/rest/v1/${path}`, {
      method: "PATCH",
      headers: this.headers({ prefer: "return=minimal" }),
      body: JSON.stringify(body),
    });
    if (!r.ok) throw new Error(`control plane PATCH failed (${r.status})`);
  }

  async connection(id: string) {
    const rows = await this.get(
      `mt_gateway_connections?connection_id=eq.${encodeURIComponent(id)}`,
    );
    return rows[0] ? toConnection(rows[0]) : null;
  }

  async runnable(now: number, limit: number) {
    const rows = await this.get(
      `mt_gateway_jobs?select=*,mt_gateway_connections(state)&status=eq.queued&run_after=lte.${encodeURIComponent(
        new Date(now).toISOString(),
      )}&order=run_after.asc&limit=${limit}`,
    );
    return rows
      .filter((r) => (r["mt_gateway_connections"] as Row | null)?.["state"] !== "revoked")
      .map(toJob);
  }

  async running() {
    return (await this.get("mt_gateway_jobs?status=eq.running")).map(toJob);
  }

  async lease(jobId: string, workerId: string, _now: number, leaseMs: number) {
    return this.rpc<string | null>("mt_gateway_g_lease", {
      p_job_id: jobId,
      p_worker: workerId,
      p_lease_ms: leaseMs,
    });
  }

  async heartbeat(jobId: string, token: string, _now: number, leaseMs: number) {
    return this.rpc<boolean>("mt_gateway_g_heartbeat", {
      p_job_id: jobId,
      p_token: token,
      p_lease_ms: leaseMs,
    });
  }

  async credential(jobId: string, token: string): Promise<CredentialRecord | null> {
    const rows = await this.rpc<Row[]>("mt_gateway_g_credential", {
      p_job_id: jobId,
      p_token: token,
    });
    const r = rows[0];
    if (!r) return null;
    return {
      sealed: {
        ciphertext: String(r["ciphertext"]),
        iv: String(r["iv"]),
        keyVersion: String(r["key_version"]),
      },
      binding: {
        connectionId: String(r["connection_id"]),
        userId: String(r["user_id"]),
        server: String(r["server"]),
        login: String(r["login"]),
        purpose: "mt5-investor-readonly",
      },
    };
  }

  async rotateDeviceToken(jobId: string, token: string, tokenHash: string) {
    return this.rpc<boolean>("mt_gateway_g_rotate_device", {
      p_job_id: jobId,
      p_token: token,
      p_token_hash: tokenHash,
    });
  }

  async finish(jobId: string, token: string, _now: number, t: Transition) {
    return this.rpc<boolean>("mt_gateway_g_finish", { p_job_id: jobId, p_token: token, p_t: t });
  }

  async enqueueDue(_now: number, cadenceMs: number, maxQueued: number) {
    return this.rpc<number>("mt_gateway_g_enqueue_due", {
      p_cadence_ms: cadenceMs,
      p_max_queued: maxQueued,
    });
  }

  async expireLeases() {
    return this.rpc<number>("mt_gateway_g_expire_leases", {});
  }

  async markDeferred(connectionId: string, reason: string) {
    await this.patch(
      `mt_gateway_connections?connection_id=eq.${encodeURIComponent(connectionId)}&state=neq.revoked`,
      { reason },
    );
  }

  async unpurgedRevoked() {
    return (
      await this.get(
        "mt_gateway_connections?select=connection_id&state=eq.revoked&purged_at=is.null",
      )
    ).map((r) => String(r["connection_id"]));
  }

  async markPurged(connectionId: string) {
    await this.patch(
      `mt_gateway_connections?connection_id=eq.${encodeURIComponent(connectionId)}`,
      {
        purged_at: new Date().toISOString(),
      },
    );
  }
}
