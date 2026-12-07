/**
 * The gateway's only outbound path for account data: the EXISTING `connector` Edge Function
 * (`supabase/functions/connector/`), authenticated with a per-connection device token.
 *
 * Reusing it means the managed gateway gets, unchanged: tenancy stamped from the device row
 * (never from the request body), the existing MT5 mappers, idempotent upserts on
 * `(user_id, account_id, external_id)`, the guarded position prune, and the
 * `provider_sync_jobs` row the UI already renders.
 */
import { GatewayError } from "./model";

export interface HeartbeatBody {
  terminalOnline: boolean;
  terminal: { build: number | null; company: string | null; name: string };
  mt: { login: string | null; server: string | null };
}

export interface IngestBody {
  runId: string;
  window: { from: string; to: string };
  final: boolean;
  account?: Record<string, unknown>;
  positions?: Record<string, unknown>[];
  orders: Record<string, unknown>[];
  deals: Record<string, unknown>[];
}

export interface IngestReceipt {
  accepted: { account: number; positions: number; orders: number; deals: number };
}

export interface IngestPort {
  heartbeat(deviceToken: string, body: HeartbeatBody): Promise<void>;
  ingest(deviceToken: string, body: IngestBody): Promise<IngestReceipt>;
}

export type Fetch = (url: string, init: RequestInit) => Promise<Response>;

export class HttpIngestPort implements IngestPort {
  constructor(
    private readonly url: string,
    private readonly fetchFn: Fetch = (u, i) => fetch(u, i),
    private readonly timeoutMs = 30_000,
  ) {}

  private async post(token: string, action: string, body: object): Promise<unknown> {
    let res: Response;
    try {
      res = await this.fetchFn(this.url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json",
          authorization: `Bearer ${token}`,
          "user-agent": "FortaFlowManagedGateway/1",
        },
        body: JSON.stringify({ action, ...body }),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch {
      throw new GatewayError("ingest_unavailable", "FortaFlow ingest could not be reached.", true);
    }
    if (res.status === 401) {
      // The device was revoked (or the token rotated away): stop, do not retry.
      throw new GatewayError("revoked", "The ingest credential is no longer valid.", false);
    }
    if (res.status >= 500 || res.status === 429) {
      throw new GatewayError(
        "ingest_unavailable",
        `FortaFlow ingest returned ${res.status}.`,
        true,
      );
    }
    if (!res.ok) {
      throw new GatewayError(
        "ingest_rejected",
        `FortaFlow ingest refused the data (${res.status}).`,
        false,
      );
    }
    return res.json();
  }

  async heartbeat(token: string, body: HeartbeatBody): Promise<void> {
    await this.post(token, "heartbeat", body);
  }

  async ingest(token: string, body: IngestBody): Promise<IngestReceipt> {
    const out = (await this.post(token, "ingest", body)) as { accepted?: Record<string, unknown> };
    const a = out.accepted ?? {};
    const n = (v: unknown) => (typeof v === "number" ? v : v === true ? 1 : 0);
    return {
      accepted: {
        account: n(a["account"]),
        positions: n(a["positions"]),
        orders: n(a["orders"]),
        deals: n(a["deals"]),
      },
    };
  }
}
