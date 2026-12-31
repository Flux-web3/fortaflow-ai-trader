/**
 * The `ingest` action: one chunk of a connector run becomes rows and a job update.
 *
 * WHY IT WRITES A `provider_sync_jobs` ROW
 * `SyncJobList.tsx` already renders a sync in progress — status pill, phase sentence,
 * progress bar, retry wording. A connector run is a sync, so it writes that same row
 * and appears in that component with no change to it. The alternative, a second
 * progress mechanism for connector runs, would mean two places that can disagree about
 * whether a trader's data is current, and the trader believing whichever one they
 * happened to be shown.
 *
 * WHAT THE RESPONSE CONTAINS AND WHY IT IS ONLY COUNTS
 * `{ ok, runId, accepted }`. Counts are an ANSWER — how much of what you sent could be
 * stored — and never an instruction. There is nothing here for the connector to obey,
 * no next window to fetch, no symbol list to subscribe to, no "resend that". If a
 * count is lower than what was sent, the connector's own logic decides what to do
 * about it; this server does not tell it. That is the invariant in `index.ts` applied
 * to the one route where a control field would be most tempting.
 *
 * ORDER OF WRITES
 * Account first, because positions, orders and deals all carry `account_id` as a
 * foreign key and there is nothing to attach them to until it exists. Positions the
 * terminal no longer reports are pruned last, after the upsert has refreshed the rows
 * that survive — the block that does it argues both the ordering and the two conditions
 * that have to hold before anything is deleted.
 *
 * IT IS THE ONLY PLACE IN THIS FUNCTION THAT DELETES ANYTHING
 * Every other write in the tree is an upsert. A delete is here because MetaTrader
 * publishes no close event and absence from a complete push is the only signal a
 * position ended; the alternative is a table that only grows and a trader looking at
 * open positions they closed. Nothing about it is driven by a field the connector
 * chooses freely: `final` is a protocol flag, the set of tickets to keep comes from the
 * push itself, and the scope is the device's own `user_id` and this connection's
 * account. Adding a second delete to this function is a decision of the same weight as
 * this one was.
 */

import { IntegrationError } from "../integrations/core/errors.ts";

import type { Db } from "./shared.ts";
import { asObject, asRows, asString, asText } from "./shared.ts";
import type { Device, Row } from "./repo.ts";
import { assertStillPaired } from "./repo.ts";
import {
  deleteMissingPositions,
  insertJob,
  jobForRun,
  latestAccountId,
  updateJob,
  upsertAccount,
  upsertRows,
} from "./provider-repo.ts";
import { accountRow, dedupe } from "./ingest-map.ts";
import { dealRow, orderRow, positionRow } from "./ingest-rows.ts";

export interface IngestResult {
  ok: true;
  runId: string;
  accepted: {
    account: number;
    positions: number;
    orders: number;
    deals: number;
  };
}

/** The conflict targets, each read out of `0008_integrations.sql`. */
const POSITION_KEY = ["user_id", "account_id", "provider_symbol", "side"] as const;
const CHILD_KEY = ["user_id", "account_id", "external_id"] as const;

/**
 * Which phase word to show while a chunk is being stored.
 *
 * These are keys in `syncPhaseCopy` in `src/lib/services/integrationService.ts`, so the
 * trader reads "Reading your fills" rather than "deals". A word not in that map still
 * renders — it is title-cased as a fallback — but writing one there would put developer
 * vocabulary on a trader's screen.
 */
function phaseFor(counts: { positions: number; orders: number; deals: number }): string {
  if (counts.deals > 0) return "executions";
  if (counts.orders > 0) return "orders";
  if (counts.positions > 0) return "positions";
  return "balances";
}

export async function ingestAction(
  db: Db,
  device: Device,
  body: Record<string, unknown>,
): Promise<IngestResult> {
  const runId = asString(body["runId"]);
  if (runId === null) {
    throw new IntegrationError(
      "badRequest",
      "This ingest had no runId, so its progress cannot be reported. Send a runId with every chunk of a run.",
      { retryable: false },
    );
  }
  const nowIso = new Date().toISOString();
  const window = asObject(body["window"]) ?? {};
  const isFinal = body["final"] === true;

  /* ---------------- the account, and therefore account_id ---------------- */

  const account = accountRow(body["account"], nowIso);
  let accountId: string | null = null;
  let acceptedAccount = 0;
  if (account !== null) {
    accountId = await upsertAccount(db, device, account);
    acceptedAccount = 1;
  } else {
    // A mid-run chunk need not resend the whole snapshot, so fall back to the account
    // this connection already owns. Scoped to the device's own tenancy either way.
    accountId = await latestAccountId(db, device);
  }

  /* ---------------- the children ---------------- */

  // `user_id` is NOT set here. `upsertRows` stamps it from the device on every row it
  // writes, so the tenancy column is applied by the function that does the writing
  // rather than by each of the three callers below. What is left here is `account_id`,
  // which is not a property of the device: it is resolved above, per request, and the
  // guard beneath these three `dedupe` calls is what refuses a chunk that has children
  // but no account to hang them on.
  const withAccount = (rows: readonly Row[]): Row[] =>
    rows.map((row) => ({ ...row, account_id: accountId }));

  const positions = dedupe(
    asRows(body["positions"])
      .map((row) => positionRow(row, nowIso))
      .filter((row): row is Row => row !== null),
    ["provider_symbol", "side"],
  );
  const orders = dedupe(
    asRows(body["orders"])
      .map((row) => orderRow(row, nowIso))
      .filter((row): row is Row => row !== null),
    ["external_id"],
  );
  const deals = dedupe(
    asRows(body["deals"])
      .map((row) => dealRow(row, nowIso))
      .filter((row): row is Row => row !== null),
    ["external_id"],
  );

  const hasChildren = positions.length + orders.length + deals.length > 0;
  if (hasChildren && accountId === null) {
    throw new IntegrationError(
      "badRequest",
      "This connector sent trading data before its account details. Send the account block with the first chunk of a run.",
      { retryable: false },
    );
  }

  const store = async (table: string, rows: Row[], key: readonly string[]): Promise<number> => {
    if (rows.length === 0) return 0;
    await assertStillPaired(db, device);
    return await upsertRows(db, device, table, withAccount(rows), key.join(","));
  };
  const accepted = {
    account: acceptedAccount,
    positions: await store("provider_positions", positions, POSITION_KEY),
    orders: await store("provider_orders", orders, CHILD_KEY),
    deals: await store("provider_executions", deals, CHILD_KEY),
  };

  /* ---------------- positions the terminal no longer reports ---------------- */

  /**
   * A closed MetaTrader position is not reported as closed. It stops appearing in
   * `positions_get()`, and nothing else ever says so — so absence from a complete push
   * is the only close signal this protocol has. Without acting on it, `provider_positions`
   * only ever grows: a position closed months ago keeps the quantity and the unrealised
   * P&L it had at the last sync, shows on the accounts page as open, and is counted by
   * every exposure and P&L figure derived from that table.
   *
   * TWO CONDITIONS, AND THE SECOND IS THE ONE THAT MATTERS
   * `final` alone is not enough. A run's last chunk may carry only deals, and treating
   * that as "no positions are open" would delete every open position the trader has. So
   * the key must also be PRESENT, and `Array.isArray` is what distinguishes the two
   * cases that `positions.length === 0` cannot tell apart:
   *
   *  - key absent — this chunk is not making a claim about positions. Nothing is pruned.
   *  - key present and empty — the terminal reports nothing open, which is a real and
   *    ordinary state after a trader flattens. Everything is pruned, and it must be, or
   *    a flat account is the one case that can never be cleared.
   *
   * It reads `body["positions"]` rather than the mapped array on purpose: a position
   * that failed to map is a row this server could not store, not a position that closed,
   * and pruning on the mapped count would let a mapping bug delete live rows. It is
   * scoped to the tickets in the push for the same reason — see `deleteMissingPositions`
   * for the tenancy scoping and for why this has to run after the upsert above.
   */
  if (isFinal && Array.isArray(body["positions"]) && accountId !== null) {
    const open = asRows(body["positions"])
      .map((row) => asText(row["ticket"]) ?? asText(row["externalId"]))
      .filter((ticket): ticket is string => ticket !== null);
    await assertStillPaired(db, device);
    await deleteMissingPositions(db, device, accountId, open);
  }

  /* ---------------- the job row the existing UI reads ---------------- */

  const done = accepted.positions + accepted.orders + accepted.deals;
  await assertStillPaired(db, device);
  const existing = await jobForRun(db, device, runId);
  if (existing === null) {
    await insertJob(db, device, {
      account_id: accountId,
      // `incremental` because a connector pushes a window it chose, which is what this
      // mode means. A first-ever run is still incremental from this server's side: it
      // did not orchestrate the pass and cannot claim it was exhaustive.
      mode: "incremental",
      // Explicitly null, per the note at line 789: an unscoped job writes null and
      // `'{}'` would be a lie about having named its capabilities.
      scope: null,
      status: isFinal ? "succeeded" : "running",
      phase: isFinal ? "finalising" : phaseFor(accepted),
      progress_done: done,
      // Null on purpose: the connector does not say how much a run will total, and the
      // UI reads a null total as an indeterminate bar rather than as zero-of-zero.
      progress_total: null,
      started_at: nowIso,
      finished_at: isFinal ? nowIso : null,
      window_from: asString(window["from"]),
      window_to: asString(window["to"]),
      // `runId` lives here because `provider_sync_jobs` has no unique constraint to
      // upsert on — see `jobForRun`. No credential is ever put in this column.
      payload: { runId, source: "connector", platform: "mt5" },
      updated_at: nowIso,
    });
  } else {
    await updateJob(db, device, existing.id, {
      ...(accountId === null ? {} : { account_id: accountId }),
      status: isFinal ? "succeeded" : "running",
      phase: isFinal ? "finalising" : phaseFor(accepted),
      // Accumulated in application code because PostgREST cannot express
      // `progress_done = progress_done + n`, and the read above is what makes the sum
      // possible. Two chunks of one run arriving at once could lose an increment; the
      // consequence is a progress bar that undercounts, which is why this value is
      // never used to decide whether a run is complete — `final` does that.
      progress_done: existing.progressDone + done,
      finished_at: isFinal ? nowIso : null,
      window_to: asString(window["to"]),
      updated_at: nowIso,
    });
  }

  return { ok: true, runId, accepted };
}
