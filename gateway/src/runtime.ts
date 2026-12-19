/**
 * The terminal-runtime boundary. A runtime starts ONE isolated MetaTrader session for ONE
 * account, logs it in with the investor password, and answers read requests with raw bridge
 * snapshots (`bridge.ts`). It exposes no write operation of any kind — there is nothing on
 * this interface through which an order could be expressed.
 *
 * Implementations:
 *  - `SimulatedBrokerRuntime` (simulated.ts) — deterministic, for tests. NOT a broker.
 *  - `WineMt5Runtime` (wine.ts) — the official MT5 terminal under Wine on a FortaFlow
 *    Linux host, with the first-party MQL5 bridge. Unproven against a real broker from this
 *    build (see docs/integrations/mt-managed-gateway.md §Proof status).
 */
import type { Logger, Redactor } from "./redact";

/** The read-only credential. There is deliberately no field for a master password. */
export interface InvestorCredential {
  server: string;
  login: string;
  investorPassword: string;
}

export interface SessionContext {
  connectionId: string;
  /** This account's private working directory (0700). Nothing else is written elsewhere. */
  workDir: string;
  log: Logger;
  redactor: Redactor;
  /** Hard deadline (ms epoch) for the whole session. */
  deadline: number;
}

export interface Hello {
  login: string | null;
  server: string | null;
  /**
   * ACCOUNT_TRADE_ALLOWED as reported by the terminal. With an investor password MT5 reports
   * trading as not allowed; `true` means a trade-capable (master) password was supplied and
   * the gateway must refuse and discard it. (To be confirmed on a real broker — see doc.)
   */
  tradeAllowed: boolean | null;
  terminalBuild: number | null;
  /** Epoch seconds at hello, server clock and GMT (for window conversion). */
  serverTime: number;
  gmtTime: number;
}

export interface ReadRequest {
  requestId: string;
  /** Window in BROKER SERVER time, epoch seconds (the bridge's HistorySelect domain). */
  fromServer: number;
  toServer: number;
}

export interface SessionStats {
  startMs: number;
  helloMs: number | null;
  pid: number | null;
}

export interface TerminalSession {
  hello(): Promise<Hello>;
  read(req: ReadRequest): Promise<unknown>;
  stats(): SessionStats;
  /** Stop the terminal and remove credential-bearing files. Idempotent. */
  stop(): Promise<void>;
}

export interface TerminalRuntime {
  readonly name: string;
  start(ctx: SessionContext, credential: InvestorCredential): Promise<TerminalSession>;
  /** Remove every trace of a connection's terminal instance (revoke/delete). Idempotent. */
  purge(connectionId: string): Promise<void>;
}
