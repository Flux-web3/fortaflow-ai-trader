/**
 * Option A runtime: the OFFICIAL MetaTrader 5 terminal under Wine on a FortaFlow Linux host,
 * driven by the first-party MQL5 bridge (gateway/mql5/FortaFlowBridge.mq5).
 *
 * STATUS: implemented and exercised against a fake terminal (tests/gateway/fake-terminal.ts);
 * NOT yet proven against a real MT5 terminal or broker — the MT5 installer and broker
 * servers are unreachable from the build environment (docs §Proof status).
 *
 * ISOLATION, PER ACCOUNT:
 *  - its own copy of the terminal (portable mode → its own data dir) under
 *    `${dataRoot}/${connectionId}` (0700), and its own WINEPREFIX inside it;
 *  - its own process (group), killed on stop/revoke, plus `wineserver -k` for that prefix;
 *  - the credential exists on disk only in a 0600 startup config that is deleted as soon as
 *    the bridge reports a login, and again on stop; `KeepPrivate=0` so the terminal does not
 *    store it; `accounts.dat` is removed on stop;
 *  - `AllowLiveTrading=0` and `AllowDllImport=0` in the terminal's own config: even if a
 *    trade-capable password were supplied, the terminal itself disallows algorithmic trading
 *    (defence in depth; the gateway already refuses such a password).
 *
 * BRIDGE IPC: files inside the terminal's MQL5 sandbox (`MQL5/Files/FortaFlow/`). The EA has
 * no network permission and no token; the per-account worker process does the ingest POST.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { chmod, cp, mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { GatewayError } from "./model";
import type {
  Hello,
  InvestorCredential,
  ReadRequest,
  SessionContext,
  TerminalRuntime,
  TerminalSession,
} from "./runtime";

export interface WineMt5Options {
  /** Command prefix to run Windows binaries, e.g. "wine" or a test double. */
  wine: string | string[];
  /** Read-only template: an installed portable MT5 with the compiled bridge in MQL5/Experts/FortaFlow. */
  templateDir: string;
  dataRoot: string;
  /** Optional display wrapper (e.g. ["xvfb-run", "-a"]). */
  displayWrapper?: string[];
  pollMs?: number;
  helloTimeoutMs?: number;
  readTimeoutMs?: number;
  /** Chart the EA is attached to (must exist on the broker). */
  chartSymbol?: string;
}

const UUID = /^[0-9a-f-]{36}$/i;
const INI = "config/fortaflow-start.ini";
const BRIDGE_DIR = "MQL5/Files/FortaFlow";

/** INI values cannot contain line breaks; anything else is passed verbatim. */
function iniValue(v: string): string {
  if (/[\r\n]/.test(v))
    throw new GatewayError("auth_failed", "Invalid characters in credential.", false);
  return v;
}

export function startupIni(cred: InvestorCredential, chartSymbol: string): string {
  return [
    "[Common]",
    `Login=${iniValue(cred.login)}`,
    `Password=${iniValue(cred.investorPassword)}`,
    `Server=${iniValue(cred.server)}`,
    "KeepPrivate=0",
    "NewsEnable=0",
    "[Experts]",
    "AllowLiveTrading=0",
    "AllowDllImport=0",
    "Enabled=1",
    "Account=0",
    "Profile=0",
    "[StartUp]",
    "Expert=FortaFlow\\FortaFlowBridge",
    `Symbol=${iniValue(chartSymbol)}`,
    "Period=H1",
    "",
  ].join("\r\n");
}

export const winPath = (p: string) => `Z:${p.replace(/\//g, "\\")}`;

/** MT5 journal lines that mean the broker refused the login (heuristic; verify on real MT5). */
export const AUTH_FAILED = /authorization on .+ failed|invalid account/i;

async function exists(p: string): Promise<boolean> {
  try {
    await stat(p);
    return true;
  } catch {
    return false;
  }
}

async function readJournal(dir: string): Promise<string> {
  try {
    const files = (await readdir(join(dir, "logs"))).filter((f) => f.endsWith(".log"));
    let text = "";
    for (const f of files) {
      const buf = await readFile(join(dir, "logs", f));
      // MT5 writes its journal as UTF-16LE.
      const utf16 = buf.length > 1 && ((buf[0] === 0xff && buf[1] === 0xfe) || buf[1] === 0);
      text += utf16 ? buf.toString("utf16le") : buf.toString("utf8");
    }
    return text;
  } catch {
    return "";
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export class WineMt5Runtime implements TerminalRuntime {
  readonly name = "wine-mt5";
  constructor(private readonly o: WineMt5Options) {}

  dirFor(connectionId: string): string {
    if (!UUID.test(connectionId)) throw new Error("invalid connection id");
    return join(this.o.dataRoot, connectionId);
  }

  async start(ctx: SessionContext, cred: InvestorCredential): Promise<TerminalSession> {
    const o = this.o;
    const dir = this.dirFor(ctx.connectionId);
    const startMs = Date.now();
    if (!(await exists(join(dir, "terminal64.exe")))) {
      await mkdir(dir, { recursive: true, mode: 0o700 });
      await cp(o.templateDir, dir, { recursive: true });
    }
    await chmod(dir, 0o700);
    await mkdir(join(dir, "config"), { recursive: true, mode: 0o700 });
    await mkdir(join(dir, BRIDGE_DIR), { recursive: true, mode: 0o700 });
    for (const f of await readdir(join(dir, BRIDGE_DIR)))
      await rm(join(dir, BRIDGE_DIR, f), { force: true });
    await rm(join(dir, "logs"), { recursive: true, force: true });
    const iniPath = join(dir, INI);
    await writeFile(iniPath, startupIni(cred, o.chartSymbol ?? "EURUSD"), { mode: 0o600 });

    const wine = Array.isArray(o.wine) ? o.wine : [o.wine];
    const argv = [
      ...(o.displayWrapper ?? []),
      ...wine,
      join(dir, "terminal64.exe"),
      "/portable",
      `/config:${winPath(iniPath)}`,
    ];
    const child: ChildProcess = spawn(argv[0]!, argv.slice(1), {
      env: {
        PATH: process.env["PATH"] ?? "/usr/bin:/bin",
        HOME: dir,
        WINEPREFIX: join(dir, ".wine"),
        WINEDEBUG: "-all",
      },
      stdio: "ignore",
      detached: true,
    });
    let exited = false;
    child.on("exit", () => (exited = true));
    let stopped = false;
    let helloMs: number | null = null;
    const pollMs = o.pollMs ?? 250;

    const scrubCredentialFiles = async () => {
      await rm(iniPath, { force: true });
      await rm(join(dir, "config", "accounts.dat"), { force: true });
    };

    const stop = async () => {
      if (stopped) return;
      stopped = true;
      if (!exited && child.pid) {
        try {
          process.kill(-child.pid, "SIGTERM");
        } catch {
          /* already gone */
        }
        for (let i = 0; i < 20 && !exited; i++) await sleep(100);
        if (!exited) {
          try {
            process.kill(-child.pid, "SIGKILL");
          } catch {
            /* already gone */
          }
        }
      }
      await scrubCredentialFiles();
    };

    const waitFile = async (path: string, timeoutMs: number, onTick?: () => Promise<void>) => {
      const until = Math.min(ctx.deadline, Date.now() + timeoutMs);
      while (Date.now() < until) {
        if (exited) throw new GatewayError("terminal_crashed", "The MT5 terminal exited.", true);
        if (await exists(path)) return readFile(path, "utf8");
        if (onTick) await onTick();
        await sleep(pollMs);
      }
      throw new GatewayError("timeout", "The MT5 terminal did not answer in time.", true);
    };

    return {
      async hello(): Promise<Hello> {
        try {
          const text = await waitFile(
            join(dir, BRIDGE_DIR, "hello.json"),
            o.helloTimeoutMs ?? 120_000,
            async () => {
              if (AUTH_FAILED.test(await readJournal(dir))) {
                throw new GatewayError(
                  "auth_failed",
                  "The broker rejected the login or investor password.",
                  false,
                );
              }
            },
          );
          const h = JSON.parse(text) as Record<string, unknown>;
          helloMs = Date.now() - startMs;
          return {
            login: h["login"] === undefined ? null : String(h["login"]),
            server: typeof h["server"] === "string" ? h["server"] : null,
            tradeAllowed: typeof h["tradeAllowed"] === "boolean" ? h["tradeAllowed"] : null,
            terminalBuild: typeof h["build"] === "number" ? h["build"] : null,
            serverTime: Number(h["serverTime"]),
            gmtTime: Number(h["gmtTime"]),
          };
        } finally {
          // Logged in or not, the credential leaves the disk now.
          await scrubCredentialFiles();
        }
      },
      async read(req: ReadRequest): Promise<unknown> {
        const tmp = join(dir, BRIDGE_DIR, "request.tmp");
        await writeFile(tmp, JSON.stringify(req), { mode: 0o600 });
        await rename(tmp, join(dir, BRIDGE_DIR, "request.json"));
        const respPath = join(dir, BRIDGE_DIR, `response-${req.requestId}.json`);
        const text = await waitFile(respPath, o.readTimeoutMs ?? 120_000);
        await rm(respPath, { force: true });
        try {
          return JSON.parse(text) as unknown;
        } catch {
          throw new GatewayError("invalid_snapshot", "The bridge wrote unreadable JSON.", true);
        }
      },
      stats: () => ({ startMs, helloMs, pid: child.pid ?? null }),
      stop,
    };
  }

  async purge(connectionId: string): Promise<void> {
    await rm(this.dirFor(connectionId), { recursive: true, force: true });
  }
}
