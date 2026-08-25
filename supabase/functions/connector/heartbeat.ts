/**
 * The `heartbeat` action: the connector says it is alive and what it can see.
 *
 * WHY THE RESPONSE IS `{ ok: true }` AND WILL STAY THAT WAY
 * A heartbeat is the natural place for a control channel to grow. It runs every
 * minute, it already has the connector's attention, and "while you're here, do X" is
 * one field away. That field is exactly what this design refuses to have: with no
 * instruction in the response, an attacker who owns this server completely still has
 * no sentence they can say to a connector that makes it place a trade. The moment
 * `heartbeat` returns something actionable, that guarantee is gone and no amount of
 * care elsewhere brings it back. So the response is a constant, and adding to it is a
 * change to the security model rather than a feature.
 *
 * Everything the connector reports is written onto its OWN device row and nowhere
 * else. `mt.login` and `mt.server` are recorded as observations of what the terminal
 * actually is; they are not trusted to identify the trader, because identity already
 * came from the token in `auth.ts`.
 */

import type { Db } from "./shared.ts";
import { asObject, asString, asText } from "./shared.ts";
import type { Device } from "./repo.ts";
import { updateDevice } from "./repo.ts";

/** The only shape this route ever returns. */
export interface HeartbeatResult {
  ok: true;
}

export async function heartbeatAction(
  db: Db,
  device: Device,
  body: Record<string, unknown>,
): Promise<HeartbeatResult> {
  const terminal = asObject(body["terminal"]) ?? {};
  const mt = asObject(body["mt"]) ?? {};

  // `terminalOnline` is only true for a literal `true`. A missing field, a string
  // "false" or a truthy number all mean "not confirmed online", because the UI uses
  // this to tell a trader whether their data is current, and coercing an unclear
  // value to online is the direction that lies to them.
  const terminalOnline = body["terminalOnline"] === true;

  await updateDevice(db, device, {
    last_seen_at: new Date().toISOString(),
    terminal_online: terminalOnline,
    terminal_build: asText(terminal["build"]),
    terminal_name: asString(terminal["name"]),
    terminal_company: asString(terminal["company"]),
    mt_login: asText(mt["login"]),
    mt_server: asString(mt["server"]),
    updated_at: new Date().toISOString(),
  });

  return { ok: true };
}
