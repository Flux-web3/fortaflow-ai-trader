/**
 * FFB-134 — `managed-connect` and `managed-revoke`: the customer's only two touch points with
 * the FortaFlow-managed MetaTrader gateway. The customer types server, login and INVESTOR
 * password into FortaFlow; everything after that runs on FortaFlow infrastructure. There is
 * nothing to install, pair, run or keep switched on.
 *
 * WHAT THIS FUNCTION DOES WITH THE PASSWORD
 * Seals it to the gateway's PUBLIC key (`core/gatewaySeal.ts`) bound to this connection, user,
 * server and login, and stores the ciphertext through `mt_gateway_store_credential`. This
 * Edge Function cannot decrypt it afterwards: it never holds the private key. The password is
 * never logged, never echoed, never returned, and the local copy is dropped after sealing.
 *
 * READ-ONLY BY CREDENTIAL TYPE: a field named like a master/trading password is refused
 * outright, and a password that turns out to allow trading is refused and destroyed by the
 * gateway at validation (`trade_credential_refused`).
 *
 * Tenancy: every write is a `security definer` SQL function that takes the user from
 * `auth.uid()` of the caller's JWT (migration 0025). No user id is read from the body.
 */
import { badRequest, IntegrationError } from "../core/errors.ts";
import { importGatewayPublicKey, sealForGateway, type GatewaySealed } from "../core/gatewaySeal.ts";

export const MANAGED_CONSENT_VERSION = "mt-managed-readonly-v1";

/** User-scoped database operations (each runs with the caller's JWT). */
export interface ManagedGatewayPort {
  create(input: {
    server: string;
    login: string;
    consentVersion: string;
    label: string;
  }): Promise<string>;
  storeCredential(connectionId: string, sealed: GatewaySealed): Promise<void>;
  revoke(connectionId: string): Promise<boolean>;
  remove(connectionId: string): Promise<boolean>;
}

export interface ManagedContext {
  caller: { userId: string };
  body: Record<string, unknown>;
  config: { mtGatewaySealPublicJwk?: string };
  log: { info(message: string, fields?: Record<string, unknown>): void };
  port: ManagedGatewayPort;
}

export interface ManagedConnectResult {
  connectionId: string;
  state: "pending";
}

const FORBIDDEN_FIELDS = ["password", "masterPassword", "tradingPassword", "mainPassword"];

/** C0 control characters (U+0000–U+001F): never valid in a trade-server name. */
const hasControlChar = (v: string) => [...v].some((ch) => ch.charCodeAt(0) < 0x20);

function text(body: Record<string, unknown>, key: string): string {
  const v = body[key];
  return typeof v === "string" ? v.trim() : "";
}

export async function managedConnectAction(ctx: ManagedContext): Promise<ManagedConnectResult> {
  const jwk = ctx.config.mtGatewaySealPublicJwk;
  if (!jwk) {
    throw new IntegrationError(
      "notSupported",
      "FortaFlow-managed MetaTrader connections are not available on this deployment yet. Use CSV import.",
      { retryable: false },
    );
  }
  for (const f of FORBIDDEN_FIELDS) {
    if (f in ctx.body) {
      throw badRequest(
        "FortaFlow only accepts your INVESTOR (read-only) password. Never send the master/trading password.",
      );
    }
  }
  if (text(ctx.body, "platform") !== "mt5") throw badRequest("Only MetaTrader 5 is supported.");
  const server = text(ctx.body, "server");
  const login = text(ctx.body, "login");
  const label = text(ctx.body, "label").slice(0, 80);
  const raw = ctx.body["investorPassword"];
  let investorPassword = typeof raw === "string" ? raw : "";
  if (server.length < 1 || server.length > 128 || hasControlChar(server)) {
    throw badRequest("Enter the exact broker trade-server name, as MetaTrader shows it.");
  }
  if (!/^\d{1,20}$/.test(login)) throw badRequest("The account number must be digits only.");
  if (
    investorPassword.length < 4 ||
    investorPassword.length > 128 ||
    /[\r\n]/.test(investorPassword)
  ) {
    throw badRequest("Enter the account's investor (read-only) password.");
  }
  if (ctx.body["consent"] !== true) {
    throw badRequest("Consent to server-side, read-only account-data collection is required.");
  }

  const recipient = await importGatewayPublicKey(JSON.parse(jwk) as JsonWebKey);
  const connectionId = await ctx.port.create({
    server,
    login,
    consentVersion: MANAGED_CONSENT_VERSION,
    label,
  });
  try {
    const sealed = await sealForGateway(
      recipient,
      { investorPassword },
      {
        connectionId,
        userId: ctx.caller.userId,
        server,
        login,
        purpose: "mt5-investor-readonly",
      },
    );
    investorPassword = "";
    await ctx.port.storeCredential(connectionId, sealed);
  } catch (error) {
    investorPassword = "";
    // No connection may exist without its credential: compensate, then report the cause.
    await ctx.port.remove(connectionId).catch(() => undefined);
    throw error instanceof IntegrationError
      ? error
      : new IntegrationError("unknown", "The connection could not be saved. Nothing was stored.", {
          retryable: true,
        });
  }
  ctx.log.info("A managed MetaTrader connection was created.", { connectionId });
  return { connectionId, state: "pending" };
}

export async function managedRevokeAction(
  ctx: ManagedContext,
): Promise<{ revoked: true; purged: boolean }> {
  const connectionId = text(ctx.body, "connectionId");
  if (!/^[0-9a-f-]{36}$/i.test(connectionId)) throw badRequest("That connection does not exist.");
  const purge = ctx.body["purge"] === true;
  try {
    if (purge) await ctx.port.remove(connectionId);
    else await ctx.port.revoke(connectionId);
  } catch {
    // Not found and not yours are indistinguishable on purpose.
    throw badRequest("That connection does not exist.");
  }
  ctx.log.info("A managed MetaTrader connection was revoked.", { connectionId, purge });
  return { revoked: true, purged: purge };
}
