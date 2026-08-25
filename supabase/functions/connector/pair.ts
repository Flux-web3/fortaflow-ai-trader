/**
 * The `pair` action: a one-time pairing code becomes a long-lived device token.
 *
 * This is the only route with no Authorization header, because the pairing code IS
 * the credential — the trader reads it off their own Integrations page and types it
 * into the connector on their PC. Everything that makes that safe is below.
 *
 * FOUR CHECKS, AND WHY EACH ONE IS LOAD-BEARING
 *  1. The hash matches a row. The code itself is never stored, so a database dump
 *     yields no usable code.
 *  2. Not expired. A code left in a screenshot or a support thread stops working.
 *  3. Not already claimed. One code pairs one device, ever.
 *  4. The claim is ATOMIC — and so is the device row that goes with it. Two
 *     connectors racing on one code would both pass a read-then-write check and both
 *     walk away with a working token, which is a second device on a trader's account
 *     that they never approved. All four checks now live in the `where` clause of one
 *     statement inside `claim_connector_pairing`; Postgres serialises the two updates
 *     and the loser matches zero rows.
 *
 * Checks 2 and 3 are deliberately NOT pre-checked here any more. Doing so would be a
 * second, earlier verdict on the same question, and the only thing it could add is a
 * different error for a code that expired between the pre-check and the claim.
 *
 * WHAT THIS ROUTE RETURNS, AND WHAT IT CANNOT
 * A token, the connection it belongs to, and the account identity the trader already
 * told us to expect. `expectedLogin` and `expectedServer` are FACTS the connector
 * compares against the terminal it found — "this is the account you said you'd be
 * reading" — and not instructions to go and change anything. There is no field here
 * a connector could act on. See the invariant in `index.ts`.
 */

import { IntegrationError } from "../integrations/core/errors.ts";

import type { Db } from "./shared.ts";
import { asObject, asString, generateDeviceToken, sha256Hex } from "./shared.ts";
import { claimPairing } from "./repo.ts";
import { expectedIdentity } from "./provider-repo.ts";

export interface PairResult {
  deviceToken: string;
  connectionId: string;
  expectedLogin: string | null;
  expectedServer: string | null;
}

/**
 * One message for every way a code can fail.
 *
 * Wrong, expired and already-used are deliberately indistinguishable from outside.
 * Telling them apart would let someone guessing codes learn that a guess was a real
 * code that had merely been used, which turns a search of the whole keyspace into a
 * search for a live one. The trader's fix is identical in all three cases, so the
 * sentence they read loses nothing by covering them together.
 */
function badCode(): IntegrationError {
  return new IntegrationError(
    "auth",
    "That pairing code is not valid. Codes can only be used once and expire shortly after they are shown, so generate a new one on the Integrations page.",
    { retryable: false },
  );
}

export async function pairAction(db: Db, body: Record<string, unknown>): Promise<PairResult> {
  const code = asString(body["code"]);
  if (code === null) throw badCode();

  const device = asObject(body["device"]) ?? {};
  const label = asString(device["label"]) ?? "Windows connector";
  const platform = asString(device["platform"]) ?? "mt5";
  // "mt4" is rejected rather than accepted-and-stored. The connector's own
  // `SUPPORTED_PLATFORMS` is `("mt5",)` so nothing we ship can send it, `mt4Module` is
  // unregistered in `providers/index.ts`, and there is no MT4 adapter behind it — so a
  // device row saying "mt4" would be a paired device that authenticates, heartbeats,
  // and can never sync, with nothing in the product able to tell the trader why. That
  // is the invocable dead path this build is specifically meant not to have. MT4
  // returns as a read-only MQL4 expert advisor, and this list grows again then.
  if (platform !== "mt5") {
    throw new IntegrationError(
      "badRequest",
      "This version of FortaFlow pairs MetaTrader 5 connectors only. MetaTrader 4 is not supported yet — export your history and use CSV import in the meantime.",
      { retryable: false },
    );
  }
  const connectorVersion = asString(device["connectorVersion"]);

  // The device id and the token are minted before the claim so that both can be
  // written by the same statement: the winner of the race is recorded as part of
  // winning, rather than in a second write that could fail on its own and leave the
  // trader's code spent with nothing to show for it.
  const deviceId = crypto.randomUUID();
  const token = generateDeviceToken();

  // All four checks, one statement, one transaction. Null covers a wrong hash, an
  // expired code, an already-claimed code and a lost race — indistinguishably, which
  // is what stops a guesser learning that a code was real but used.
  const claimed = await claimPairing(db, {
    codeHash: await sha256Hex(code),
    nowIso: new Date().toISOString(),
    deviceId,
    // Only the hash is stored. `token` itself is returned once, below, and never
    // written anywhere.
    tokenHash: await sha256Hex(token),
    label,
    platform,
    connectorVersion,
  });
  if (claimed === null) throw badCode();

  // Tenancy comes off the pairing row, which the trader created while signed in.
  // Nothing from `body` reached it.
  const expected = await expectedIdentity(db, {
    userId: claimed.userId,
    connectionId: claimed.connectionId,
  });

  return {
    // The one and only time this value leaves the server. It is not logged here or
    // anywhere upstream, and the row written above holds only its SHA-256.
    deviceToken: token,
    connectionId: claimed.connectionId,
    expectedLogin: expected.login,
    expectedServer: expected.server,
  };
}
