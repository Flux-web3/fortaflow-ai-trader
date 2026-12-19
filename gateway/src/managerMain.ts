/**
 * FFB-134 — the long-running gateway manager process: the one thing an operator starts on a
 * FortaFlow-controlled Linux host. It loops `GatewayManager.tick()`; every broker session runs
 * in its own child process (`workerMain.ts`) with a minimal environment.
 *
 * Secrets arrive ONLY as environment variables injected by the host's secret store, and are
 * deleted from `process.env` as soon as they are read, so nothing spawned later can inherit
 * them (the child runner also passes an allowlisted environment only).
 *
 * NOT DEPLOYED ANYWHERE. Running this needs an always-on Linux host with Wine and a MetaTrader
 * 5 terminal template, which FortaFlow does not have on its current free infrastructure.
 */
import { existsSync } from "node:fs";

import { importGatewayPrivateKey } from "../../supabase/functions/integrations/core/gatewaySeal";
import { GatewayManager } from "./manager";
import { DEFAULT_LIMITS, type GatewayLimits } from "./model";
import { PostgrestControlPlane } from "./postgrest";
import { logger, Redactor } from "./redact";
import { ChildProcessRunner } from "./runners";

export interface ManagerConfig {
  supabaseUrl: string;
  serviceRoleKey: string;
  openJwk: JsonWebKey;
  ingestUrl: string;
  runtime: "wine-mt5" | "simulated";
  wine: string;
  templateDir: string;
  dataRoot: string;
  workerId: string;
  tickMs: number;
  requestedHistoryDays: number;
  limits: GatewayLimits;
}

const SECRET_VARS = ["MT_GATEWAY_SERVICE_ROLE_KEY", "MT_GATEWAY_OPEN_JWK"] as const;

/** Pure: validates configuration and fails closed. Never echoes a secret in an error. */
export function configFromEnv(env: Record<string, string | undefined>): ManagerConfig {
  const need = (k: string) => {
    const v = env[k];
    if (!v) throw new Error(`missing required setting ${k}`);
    return v;
  };
  const https = (k: string) => {
    const v = need(k);
    const u = new URL(v);
    const loopback = ["127.0.0.1", "localhost"].includes(u.hostname);
    if (u.protocol !== "https:" && !loopback) throw new Error(`${k} must be https`);
    return v.replace(/\/$/, "");
  };
  let openJwk: JsonWebKey;
  try {
    openJwk = JSON.parse(need("MT_GATEWAY_OPEN_JWK")) as JsonWebKey;
  } catch (e) {
    if (e instanceof Error && e.message.startsWith("missing")) throw e;
    throw new Error("MT_GATEWAY_OPEN_JWK is not valid JSON");
  }
  const runtime = env["MT_GATEWAY_RUNTIME"] ?? "wine-mt5";
  if (runtime !== "wine-mt5" && runtime !== "simulated") {
    throw new Error("MT_GATEWAY_RUNTIME must be wine-mt5 or simulated");
  }
  if (runtime === "simulated" && env["MT_GATEWAY_ALLOW_SIMULATED"] !== "1") {
    // A simulated broker writing into a real database would be fabricated account data.
    throw new Error("the simulated runtime requires MT_GATEWAY_ALLOW_SIMULATED=1 (tests only)");
  }
  const int = (k: string, dflt: number, min: number, max: number) => {
    const raw = env[k];
    const n = raw === undefined ? dflt : Number(raw);
    if (!Number.isInteger(n) || n < min || n > max) throw new Error(`${k} must be ${min}..${max}`);
    return n;
  };
  const dataRoot = need("MT_GATEWAY_DATA_ROOT");
  if (!dataRoot.startsWith("/")) throw new Error("MT_GATEWAY_DATA_ROOT must be absolute");
  return {
    supabaseUrl: https("MT_GATEWAY_SUPABASE_URL"),
    serviceRoleKey: need("MT_GATEWAY_SERVICE_ROLE_KEY"),
    openJwk,
    ingestUrl: https("MT_GATEWAY_INGEST_URL"),
    runtime,
    wine: env["MT_GATEWAY_WINE"] ?? "wine",
    templateDir: runtime === "wine-mt5" ? need("MT_GATEWAY_TEMPLATE_DIR") : "",
    dataRoot,
    workerId: env["MT_GATEWAY_WORKER_ID"] ?? `gw-${process.pid}`,
    tickMs: int("MT_GATEWAY_TICK_MS", 30_000, 5_000, 3_600_000),
    requestedHistoryDays: int(
      "MT_GATEWAY_HISTORY_DAYS",
      DEFAULT_LIMITS.maxInitialHistoryDays,
      1,
      DEFAULT_LIMITS.maxInitialHistoryDays,
    ),
    limits: {
      ...DEFAULT_LIMITS,
      maxTerminals: int("MT_GATEWAY_MAX_TERMINALS", DEFAULT_LIMITS.maxTerminals, 1, 64),
      maxConcurrentJobs: int("MT_GATEWAY_MAX_JOBS", DEFAULT_LIMITS.maxConcurrentJobs, 1, 64),
      hostMemoryBudgetMiB: int(
        "MT_GATEWAY_HOST_MEMORY_MIB",
        DEFAULT_LIMITS.hostMemoryBudgetMiB,
        256,
        1_048_576,
      ),
    },
  };
}

async function main() {
  const cfg = configFromEnv(process.env);
  for (const k of SECRET_VARS) delete process.env[k];
  if (cfg.runtime === "wine-mt5" && !existsSync(cfg.templateDir)) {
    throw new Error("MT_GATEWAY_TEMPLATE_DIR does not exist");
  }

  const redactor = new Redactor();
  redactor.add(cfg.serviceRoleKey);
  const sink = (l: string) => process.stdout.write(`${l}\n`);
  const log = logger(redactor, sink, { workerId: cfg.workerId });
  const key = await importGatewayPrivateKey(cfg.openJwk);
  cfg.openJwk = {};

  const manager = new GatewayManager({
    store: new PostgrestControlPlane(cfg.supabaseUrl, cfg.serviceRoleKey),
    key,
    runner: new ChildProcessRunner({
      command: [process.execPath, new URL("./workerMain.ts", import.meta.url).pathname],
      config: {
        runtime: cfg.runtime,
        wine: cfg.wine,
        templateDir: cfg.templateDir,
        dataRoot: cfg.dataRoot,
        ingestUrl: cfg.ingestUrl,
      },
      dataRoot: cfg.dataRoot,
      memoryPerTerminalMiB: cfg.limits.terminalMemoryBudgetMiB,
      sink,
    }),
    limits: cfg.limits,
    log,
    workerId: cfg.workerId,
    dataRoot: cfg.dataRoot,
    requestedHistoryDays: cfg.requestedHistoryDays,
  });

  let stopping = false;
  for (const sig of ["SIGTERM", "SIGINT"] as const) {
    process.on(sig, () => {
      stopping = true;
      log.info("stopping after the current tick");
    });
  }
  log.info("gateway manager started", { runtime: cfg.runtime, tickMs: cfg.tickMs });
  while (!stopping) {
    try {
      const r = await manager.tick();
      log.info("tick", {
        expired: r.expired,
        purged: r.purged,
        enqueued: r.enqueued,
        started: r.started,
        deferred: r.deferred.length,
        failed: r.outcomes.filter((o) => !o.ok).length,
      });
    } catch {
      // Never print the error: it may carry a URL with a key or a response body.
      log.error("tick failed; retrying next interval");
    }
    await new Promise((resolve) => setTimeout(resolve, cfg.tickMs));
  }
}

if (import.meta.main) {
  main().catch((e: unknown) => {
    // Configuration errors are written by us and secret-free; anything else is not printed.
    const msg =
      e instanceof Error && /^(missing|MT_GATEWAY_|the simulated)/.test(e.message)
        ? e.message
        : "gateway manager failed to start";
    process.stderr.write(`${msg}\n`);
    process.exit(1);
  });
}
