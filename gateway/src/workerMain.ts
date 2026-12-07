/**
 * Entry point of ONE per-account worker process (spawned by `ChildProcessRunner`).
 *
 * Reads exactly one JSON document from stdin: the job, the investor credential, the device
 * token and non-secret runtime config. Writes exactly one JSON line to stdout: the outcome.
 * Logs (redacted) go to stderr. It has no database access and no key material.
 */
import { HttpIngestPort } from "./ingest";
import type { RunnerInput } from "./manager";
import { logger, Redactor } from "./redact";
import type { TerminalRuntime } from "./runtime";
import { SimulatedBroker, SimulatedBrokerRuntime } from "./simulated";
import { WineMt5Runtime } from "./wine";
import { runAccountJob } from "./worker";

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const c of process.stdin) chunks.push(c as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

function runtimeFrom(config: Record<string, string>): TerminalRuntime {
  if (config["runtime"] === "wine-mt5") {
    return new WineMt5Runtime({
      wine: config["wine"] ?? "wine",
      templateDir: config["templateDir"] ?? "",
      dataRoot: config["dataRoot"] ?? "",
    });
  }
  if (config["runtime"] === "simulated" && config["simFixture"]) {
    const broker = new SimulatedBroker();
    const fx = JSON.parse(config["simFixture"]) as {
      servers: Array<[string, number]>;
      accounts: ConstructorParameters<typeof Object>[0][];
    };
    for (const [s, o] of fx.servers) broker.addServer(s, o);
    for (const a of fx.accounts) broker.addAccount(a as never);
    return new SimulatedBrokerRuntime(broker);
  }
  throw new Error("unknown runtime");
}

async function main() {
  const input = JSON.parse(await readStdin()) as RunnerInput & { config: Record<string, string> };
  const redactor = new Redactor();
  redactor.add(input.credential.investorPassword);
  redactor.add(input.deviceToken);
  const log = logger(redactor, (l) => process.stderr.write(`${l}\n`), {
    connectionId: input.job.connectionId,
    pid: process.pid,
  });
  const outcome = await runAccountJob({
    job: input.job,
    credential: input.credential,
    deviceToken: input.deviceToken,
    runtime: runtimeFrom(input.config),
    ingest: new HttpIngestPort(input.config["ingestUrl"] ?? ""),
    log,
    redactor,
    newId: () => crypto.randomUUID(),
  });
  const usage = process.resourceUsage();
  process.stdout.write(
    `${JSON.stringify({
      outcome,
      resources: {
        maxRssKiB: usage.maxRSS,
        userCpuUs: usage.userCPUTime,
        systemCpuUs: usage.systemCPUTime,
      },
    })}\n`,
  );
}

main().catch(() => {
  // Never print the error: it could carry input. The parent maps a missing outcome to a
  // retryable `terminal_crashed`.
  process.exit(3);
});
