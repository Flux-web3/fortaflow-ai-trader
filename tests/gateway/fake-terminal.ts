/**
 * A FAKE MetaTrader terminal for testing the Wine runtime's supervisor (process launch,
 * startup config, credential scrubbing, journal-based auth detection, bridge file IPC,
 * stop/kill). It is invoked exactly like `wine terminal64.exe /portable /config:Z:\...`.
 * It is not MetaTrader and proves nothing about MetaTrader.
 *
 * Behaviour, from `<instance>/fake-broker.json` ({ login, server, investorPassword }):
 *  - right password → writes MQL5/Files/FortaFlow/hello.json, then serves request.json;
 *  - wrong password → writes a UTF-16LE journal line "authorization on <server> failed".
 */
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

const args = process.argv.slice(2);
const exe = args[0]!;
const dir = dirname(exe);
const cfgArg = args.find((a) => a.startsWith("/config:"))!;
const cfgPath = cfgArg.slice("/config:".length).replace(/^Z:/, "").replace(/\\/g, "/");
const ini = readFileSync(cfgPath, "utf8");
const get = (k: string) => new RegExp(`^${k}=(.*)$`, "m").exec(ini)?.[1]?.replace(/\r$/, "") ?? "";
const broker = JSON.parse(readFileSync(join(dir, "fake-broker.json"), "utf8")) as {
  login: string;
  server: string;
  investorPassword: string;
};
// Record what the terminal was told (minus the password) so the test can check the config.
writeFileSync(
  join(dir, "fake-seen.json"),
  JSON.stringify({
    login: get("Login"),
    server: get("Server"),
    allowLiveTrading: get("AllowLiveTrading"),
    keepPrivate: get("KeepPrivate"),
    env: Object.keys(process.env).sort(),
  }),
);
const files = join(dir, "MQL5/Files/FortaFlow");
mkdirSync(files, { recursive: true });

if (get("Password") !== broker.investorPassword || get("Login") !== broker.login) {
  mkdirSync(join(dir, "logs"), { recursive: true });
  writeFileSync(
    join(dir, "logs", "20261130.log"),
    Buffer.from(
      `\ufeff0\t12:00:00.000\tNetwork\t'${get("Login")}': authorization on ${get("Server")} failed (Invalid account)\r\n`,
      "utf16le",
    ),
  );
} else {
  const now = Math.floor(Date.now() / 1000);
  writeFileSync(
    join(files, "hello.json"),
    JSON.stringify({
      login: Number(broker.login),
      server: broker.server,
      tradeAllowed: false,
      build: 5000,
      serverTime: now + 7200,
      gmtTime: now,
    }),
  );
}

setInterval(() => {
  const req = join(files, "request.json");
  if (!existsSync(req)) return;
  const r = JSON.parse(readFileSync(req, "utf8")) as {
    requestId: string;
    fromServer: number;
    toServer: number;
  };
  rmSync(req);
  const now = Math.floor(Date.now() / 1000);
  const body = {
    protocol: "fortaflow-mt5-bridge/1",
    requestId: r.requestId,
    serverTime: now + 7200,
    gmtTime: now,
    terminal: { connected: true, build: 5000, company: "Fake" },
    account: {
      login: Number(broker.login),
      server: broker.server,
      currency: "USD",
      tradeAllowed: false,
      balance: 500,
      equity: 500,
    },
    positions: { complete: true, rows: [] },
    orders: { complete: true, rows: [] },
    historyOrders: { complete: true, from: r.fromServer, to: r.toServer, rows: [] },
    deals: { complete: true, from: r.fromServer, to: r.toServer, rows: [] },
    errors: [],
  };
  const tmp = join(files, `response-${r.requestId}.json.tmp`);
  writeFileSync(tmp, JSON.stringify(body));
  renameSync(tmp, join(files, `response-${r.requestId}.json`));
}, 20);
