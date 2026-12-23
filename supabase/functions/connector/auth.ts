/**
 * Who is calling, and the one rule that makes the answer trustworthy.
 *
 * THE TENANCY RULE
 * A connector authenticates with a device token, not a user JWT, so there is no
 * `auth.getUser()` to ask. The device row IS the identity: it carries `user_id` and
 * `connection_id`, and those two values are the only ones any write in this function
 * is allowed to use.
 *
 * A `user_id` in a request body is IGNORED. Not validated against the device row and
 * not compared to it — ignored, never read at all. The difference matters: a
 * comparison is a branch, a branch has a wrong side, and the wrong side of that
 * branch is one trader's positions written under another trader's id. There is no
 * code path in this function that reads tenancy from anywhere except the row returned
 * below, which is why a hostile body cannot aim a write.
 *
 * WHY EVERY FAILURE HERE IS 401 AND NOTHING TRANSIENT IS
 * The connector is specified to stop permanently on a 401 and to keep retrying
 * everything else. That makes 401 the right answer to a token that is wrong or a
 * device that was removed — both permanent, both fixed by pairing again — and the
 * wrong answer to anything a retry could clear. So a database outage on the lookup
 * below propagates as a 500 rather than being flattened into "unauthorised", which
 * would quietly and permanently disconnect every connector for the duration.
 */

import { IntegrationError } from "../integrations/core/errors.ts";

import type { Db } from "./shared.ts";
import { readBearer, sha256Hex } from "./shared.ts";
import type { Device } from "./repo.ts";
import { deviceByTokenHash, noteRefused, revokedError } from "./repo.ts";

/** A 401 whose message never contains the credential that produced it. */
function unauthorised(message: string): IntegrationError {
  return new IntegrationError("auth", message, { retryable: false });
}

/**
 * The device behind this request, or a 401.
 *
 * The plaintext token exists in one local const, is hashed once, and falls out of
 * scope. It is never logged, never put in an error message, and never returned. The
 * lookup is by hash equality against a unique indexed column, so the stored form is
 * useless to anyone who reads the table.
 *
 * `allowRevoked` is for `unpair` alone: a computer reporting that it deleted its pairing has
 * usually been revoked already, and that report can only ever reduce access.
 */
export async function authenticateDevice(
  db: Db,
  request: Request,
  options: { allowRevoked: boolean } = { allowRevoked: false },
): Promise<Device> {
  const token = readBearer(request);
  if (token === "") {
    throw unauthorised(
      "This request had no device token. Pair this connector with your FortaFlow account, then start it again.",
    );
  }

  const device = await deviceByTokenHash(db, await sha256Hex(token));
  if (device === null) {
    throw unauthorised(
      "This device token is not recognised. Pair this connector again from the Integrations page.",
    );
  }
  if (device.revokedAt !== null && !options.allowRevoked) {
    await noteRefused(db, device);
    throw revokedError();
  }
  return device;
}
