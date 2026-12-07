/**
 * A deterministic, in-memory stand-in for a broker + MT5 terminal + bridge, used ONLY by
 * tests and local demonstrations. It produces snapshots in the exact bridge protocol
 * (raw MQL5 values, server-time epochs, tickets as strings) so the real parser and mapper
 * run against it. It is not a broker and nothing it does proves broker compatibility.
 */
import { BRIDGE_PROTOCOL } from "./bridge";
import { GatewayError } from "./model";
import type {
  Hello,
  InvestorCredential,
  ReadRequest,
  SessionContext,
  TerminalRuntime,
  TerminalSession,
} from "./runtime";

type Raw = Record<string, unknown>;

export interface SimAccount {
  server: string;
  login: string;
  investorPassword: string;
  masterPassword: string;
  currency: string;
  balance: number;
  equity: number;
  positions: Raw[];
  openOrders: Raw[];
  /** History rows carry `time` (server-time epoch seconds) for window selection. */
  historyOrders: Raw[];
  deals: Raw[];
}

export interface SimFaults {
  /** Fail this many reads with a broker outage, then recover. */
  outageReads?: number;
  /** Crash the terminal on this many reads, then recover. */
  crashReads?: number;
  /** Report deals/history as incomplete. */
  partialHistory?: boolean;
  /** Report open positions as incomplete. */
  partialPositions?: boolean;
  /** Simulated terminal start-up time. */
  startDelayMs?: number;
  /** Make hello report a different login (identity mismatch). */
  impersonateLogin?: string;
}

export class SimulatedBroker {
  readonly accounts = new Map<string, SimAccount>();
  /** Servers this "broker" accepts; anything else is unsupported. */
  readonly servers = new Map<string, { offsetSec: number }>();
  faults: SimFaults = {};
  /** Every session ever started, for isolation assertions. */
  readonly sessions: Array<{ connectionId: string; workDir: string; login: string }> = [];
  now: () => number = () => Date.now();

  addServer(server: string, offsetSec: number): void {
    this.servers.set(server, { offsetSec });
  }
  addAccount(a: SimAccount): void {
    this.accounts.set(`${a.server}#${a.login}`, a);
  }
}

export class SimulatedBrokerRuntime implements TerminalRuntime {
  readonly name = "simulated";
  readonly purged: string[] = [];
  live = 0;
  peakLive = 0;
  constructor(readonly broker: SimulatedBroker) {}

  async start(ctx: SessionContext, cred: InvestorCredential): Promise<TerminalSession> {
    const b = this.broker;
    const startMs = Date.now();
    if (b.faults.startDelayMs) await new Promise((r) => setTimeout(r, b.faults.startDelayMs));
    const server = b.servers.get(cred.server);
    if (!server) {
      throw new GatewayError(
        "unsupported_server",
        "This broker server is not supported by FortaFlow's managed gateway.",
        false,
      );
    }
    const found = b.accounts.get(`${cred.server}#${cred.login}`);
    const authFailed = () =>
      new GatewayError("auth_failed", "The broker rejected the login or password.", false);
    if (!found) throw authFailed();
    const acct: SimAccount = found;
    let tradeAllowed: boolean;
    if (cred.investorPassword === acct.investorPassword) tradeAllowed = false;
    else if (cred.investorPassword === acct.masterPassword) tradeAllowed = true;
    else throw authFailed();
    b.sessions.push({ connectionId: ctx.connectionId, workDir: ctx.workDir, login: cred.login });
    this.live += 1;
    this.peakLive = Math.max(this.peakLive, this.live);
    let stopped = false;
    let helloMs: number | null = null;
    const nowSec = () => Math.floor(b.now() / 1000);
    // Arrow function: captures this runtime lexically for the session methods below.
    const release = () => {
      this.live -= 1;
    };

    return {
      async hello(): Promise<Hello> {
        helloMs = Date.now() - startMs;
        const gmt = nowSec();
        return {
          login: b.faults.impersonateLogin ?? acct.login,
          server: acct.server,
          tradeAllowed,
          terminalBuild: 9999,
          serverTime: gmt + server.offsetSec,
          gmtTime: gmt,
        };
      },
      async read(req: ReadRequest): Promise<unknown> {
        if (stopped)
          throw new GatewayError("terminal_crashed", "The terminal is not running.", true);
        if ((b.faults.crashReads ?? 0) > 0) {
          b.faults.crashReads! -= 1;
          stopped = true;
          release();
          throw new GatewayError("terminal_crashed", "The terminal exited unexpectedly.", true);
        }
        if ((b.faults.outageReads ?? 0) > 0) {
          b.faults.outageReads! -= 1;
          throw new GatewayError("broker_outage", "The broker server did not respond.", true);
        }
        const gmt = nowSec();
        const inWindow = (r: Raw) => {
          const t = Number(r["time"] ?? r["timeSetup"] ?? 0);
          return t >= req.fromServer && t <= req.toServer;
        };
        return {
          protocol: BRIDGE_PROTOCOL,
          requestId: req.requestId,
          serverTime: gmt + server.offsetSec,
          gmtTime: gmt,
          terminal: { connected: true, build: 9999, company: "Simulated Broker Ltd" },
          account: {
            login: Number(acct.login),
            server: acct.server,
            currency: acct.currency,
            company: "Simulated Broker Ltd",
            name: "Should Never Be Stored",
            tradeAllowed,
            tradeMode: 0,
            leverage: 100,
            balance: acct.balance,
            equity: acct.equity,
            margin: 0,
            marginFree: acct.equity,
            profit: acct.equity - acct.balance,
          },
          positions: { complete: !b.faults.partialPositions, rows: acct.positions },
          orders: { complete: true, rows: acct.openOrders },
          historyOrders: {
            complete: !b.faults.partialHistory,
            from: req.fromServer,
            to: req.toServer,
            rows: acct.historyOrders.filter(inWindow),
          },
          deals: {
            complete: !b.faults.partialHistory,
            from: req.fromServer,
            to: req.toServer,
            rows: acct.deals.filter(inWindow),
          },
          errors: b.faults.partialHistory
            ? [{ section: "deals", code: 4401, message: "history not fully loaded" }]
            : [],
        };
      },
      stats: () => ({ startMs, helloMs, pid: null }),
      async stop(): Promise<void> {
        if (!stopped) {
          stopped = true;
          release();
        }
      },
    };
  }

  async purge(connectionId: string): Promise<void> {
    this.purged.push(connectionId);
  }
}
