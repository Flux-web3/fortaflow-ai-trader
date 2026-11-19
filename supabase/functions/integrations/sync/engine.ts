/**
 * The paging loop. One implementation that syncs any capability of any provider.
 *
 * WHY THERE IS EXACTLY ONE OF THESE AND NOT ONE PER PROVIDER
 * Every provider in scope paginates differently — Binance walks an ascending `fromId`,
 * Bybit returns an opaque `nextPageCursor`, OKX pages backwards from a `before`, MetaApi
 * has no pagination at all and answers a window in one response. The temptation is a
 * loop per provider, and it is the single decision that would make this feature
 * unmaintainable: the interesting logic is not the paging dialect but everything wrapped
 * around it — window planning, ordered writes, cursor-after-write, deadline handling,
 * per-capability error isolation, staleness pruning — and six copies of that means six
 * places for the cursor-before-write bug to be reintroduced.
 *
 * So the dialect is the adapter's problem and ends at `Page<T>`: items, an opaque
 * cursor, and `done`. This file never learns which of the five styles it is looking at.
 * NO PROVIDER NAME APPEARS HERE, and none may.
 *
 * WHAT "ORDERED WRITES" MEANS AND WHY THE ORDER IS THE ONE BELOW
 * Instruments first, because a fill is uninterpretable without the contract size and
 * precision of the symbol it names. Then the cheap current-state reads, because they
 * are one request each and they are what the trader sees on the dashboard within
 * seconds of connecting. Then history, executions before orders before ledger, because
 * executions are what every analytic is computed from and a run cut short by the
 * platform's wall clock should have spent its budget on those rather than on order
 * metadata. A backfill that dies halfway through leaves the most valuable half done.
 *
 * WHY A RUN CAN FINISH INCOMPLETE AND THAT IS NOT A FAILURE
 * A two-year backfill does not fit in one Edge Function invocation and no arrangement
 * of this code will make it. `SyncReport.complete === false` means the budget ran out
 * with every page read so far durably written and every cursor sitting exactly where it
 * stopped; `sync/jobs.ts` requeues it and the next tick continues. The failure mode
 * this avoids is the one where "did not finish" and "broke" are the same state, because
 * then either a timeout dead-letters a healthy connection or a real error is retried
 * forever as if it were a timeout.
 *
 * IT IS READ-ONLY. Nothing here places, amends or cancels an order, and nothing moves
 * funds. The only methods reached are the `fetch*` family, and `tests/architecture`
 * enforces that rather than this paragraph.
 */

import type { Capability } from "../core/capabilities.ts";
import type { AccountRef, ProviderAdapter } from "../core/adapter.ts";
import { canServe } from "../core/adapter.ts";
import { isIntegrationError, redact } from "../core/errors.ts";
import type {
  Balance,
  Execution,
  Instrument,
  Order,
  Page,
  Position,
  SyncWindow as WireWindow,
  Transaction,
} from "../core/types.ts";
import type { Repo, Row, ScopedRepo, Where } from "../repo/port.ts";
import { CONFLICT_KEYS, TABLES, WRITE_CHUNK } from "../repo/tables.ts";
import {
  accountSnapshotPatch,
  balanceRow,
  executionRow,
  instrumentRow,
  orderRow,
  positionRow,
  transactionRow,
  type RowOwner,
} from "../repo/rows.ts";
import {
  commitCursor,
  planWindow,
  readCursors,
  type CursorState,
  type SyncWindow,
} from "./cursor.ts";
import type { ClockLike, LoggerLike } from "./ports.ts";
import { silentLogger } from "./ports.ts";
import type { RunSync, SyncReport, SyncRequest } from "./jobs.ts";

export type { SyncRequest, SyncReport, RunSync } from "./jobs.ts";
export type { SyncMode } from "./cursor.ts";

/**
 * Hard ceiling on pages per capability per run.
 *
 * Not a performance tuning knob — a liveness guarantee. A provider that returns a
 * cursor on its final page, or the same cursor twice, would otherwise spin until the
 * platform kills the invocation, and the symptom is a connection that never finishes
 * with no error anywhere. Both of those are also caught explicitly below; this is the
 * backstop for the third variant nobody predicted. Two hundred pages is more history
 * than any provider in scope serves in one window at any of their page sizes, so a run
 * that hits it has found a bug rather than a large account.
 */
export const MAX_PAGES = 200;

/**
 * How much of the deadline is left unspent.
 *
 * The deadline exists so the run stops *before* the platform kills it, and stopping
 * with zero margin means the last page's write is the thing that gets killed. That is
 * survivable — the cursor is written after the rows, so the page is simply re-read —
 * but it wastes the whole page and it happens on every single tick of a long backfill.
 * Five seconds is comfortably more than one chunked upsert and one cursor commit.
 */
export const DEADLINE_HEADROOM_MS = 5_000;

/**
 * The four capabilities served by one `fetchTransactions`.
 *
 * They are kinds within the `Transaction` union rather than separate endpoints, per
 * `CAPABILITY_METHOD` in `core/adapter.ts`. If each ran as its own unit, a provider
 * declaring three of them would fetch the same ledger three times, write the same rows
 * three times, and keep three cursors that drift apart. One unit, one cursor.
 */
const TRANSACTION_CAPABILITIES: readonly Capability[] = [
  "transactions",
  "deposits",
  "withdrawals",
  "fundingPayments",
];

/**
 * What the composition root hands the engine for one account.
 *
 * The engine cannot build this itself and must not be able to: doing so would mean
 * naming the registry, the credential store and the decryption key in a directory that
 * is forbidden from importing any of them — the rule that keeps this file loadable by
 * `bun test`. The root already loads the connection and the account row to decrypt the
 * credential, so it also supplies the `AccountRef`, rather than the engine reading a
 * row it would then have to know the column names of.
 */
export interface AccountLease {
  adapter: ProviderAdapter;
  account: AccountRef;
}

/** How the engine obtains an adapter and an account reference for a request. */
export type OpenAccount = (request: SyncRequest) => Promise<AccountLease>;

export interface EngineDeps {
  repo: Repo;
  open: OpenAccount;
  clock: ClockLike;
  log?: LoggerLike | undefined;
  /** Overrides `MAX_PAGES`. Tests set it to 2 to assert the cap without 200 pages. */
  maxPages?: number | undefined;
  headroomMs?: number | undefined;
  /** Passed to the adapter as `window.pageLimit`. Undefined lets each pick its own. */
  pageLimit?: number | undefined;
}

/** One current-state capability: one request, upsert the answer, optionally prune. */
interface SnapshotUnit<T> {
  capability: Capability;
  phase: string;
  table: string;
  conflict: readonly string[];
  fetch: () => Promise<T[]>;
  build: (owner: RowOwner, item: T) => Row;
  /**
   * Identity columns within the account, when a row that stops being returned must be
   * removed. Absent means the table accumulates and nothing is ever deleted.
   */
  prune?: readonly string[] | undefined;
}

/** One windowed capability: plan a window, walk it, commit after every page. */
interface PagedUnit<T> {
  capability: Capability;
  phase: string;
  table: string;
  conflict: readonly string[];
  fetch: (window: WireWindow) => Promise<Page<T>>;
  build: (owner: RowOwner, item: T) => Row;
}

/** Why a unit stopped early, or null when it ran to the end of its data. */
type Halt = "deadline" | "aborted" | "page cap" | null;

/* ------------------------------------------------------------------ */
/* Writing                                                             */
/* ------------------------------------------------------------------ */

/**
 * Upsert rows in chunks, and report how many the database acknowledged.
 *
 * `WRITE_CHUNK` exists because a single statement carrying an unbounded number of rows
 * is the one shape that fails only in production: a first sync on a two-year-old account
 * can produce tens of thousands of fills in one page-walk, and PostgREST will refuse or
 * time out on a payload that size while every test — with its dozen rows — passes.
 * Chunking also bounds how much work a killed invocation loses.
 *
 * The count is `inserted + updated` from the database rather than `rows.length`, so a
 * caller cannot report progress the database did not confirm. That distinction is what
 * makes the cursor-after-write rule mean anything: "written" has to mean acknowledged.
 */
async function writeRows(
  repo: ScopedRepo,
  table: string,
  conflict: readonly string[],
  rows: Row[],
): Promise<number> {
  let written = 0;
  for (let index = 0; index < rows.length; index += WRITE_CHUNK) {
    const chunk = rows.slice(index, index + WRITE_CHUNK);
    const result = await repo.upsert(table, chunk, conflict);
    written += result.inserted + result.updated;
  }
  return written;
}

/**
 * What joins a composite key into one string, written as an escape on purpose.
 *
 * A NUL, because it is the one byte that cannot occur inside a Postgres `text` value,
 * so no symbol or asset can contain it and produce a collision — `("BTC", "USD")` and
 * `("BTCUS", "D")` must not compare equal when the comparison is what decides whether a
 * position gets deleted. Written as `\u0000` rather than as the literal character: an
 * actual NUL in the source is invisible in every editor, makes git treat this file as
 * binary, and makes `grep` refuse to search it.
 */
const SEPARATOR = "\u0000";

/** A row's identity within an account, as one comparable string. */
const identity = (row: Row, keys: readonly string[]): string =>
  keys.map((key) => String(row[key] ?? "")).join(SEPARATOR);

/**
 * Remove stored rows the provider has stopped reporting.
 *
 * WHY THIS IS NECESSARY FOR SOME TABLES AND WRONG FOR OTHERS
 * `provider_positions` and `provider_balances` hold *current state*, and providers
 * express "this position closed" or "this asset is now zero" by omitting it from the
 * response rather than by returning it with a zero. Upsert alone therefore leaves a
 * closed position on the dashboard forever, which a trader reads as an open trade they
 * do not have — the worst class of bug this feature can produce, because it is not an
 * empty card, it is a confident wrong number.
 *
 * `provider_orders` is the opposite case and must never be pruned: it holds history and
 * the working set in one table, so deleting what `fetchOpenOrders` did not return would
 * delete every order the trader has ever placed. `provider_instruments` is not pruned
 * either, because a fill on a delisted symbol still needs its contract size to be
 * interpretable; a delisted instrument keeps its last known row and whatever `active`
 * the provider last reported. Both of those are decisions, not omissions, and they are
 * expressed by those units declaring no `prune` keys.
 *
 * WHY UPSERT FIRST AND DELETE SECOND
 * The reverse order — clear the table, then write the new set — leaves a window where
 * the trader has no positions at all, and turns a failure between the two steps into
 * data loss rather than staleness. Equality-only deletes, one per stale row, because
 * the port deliberately offers no `not in (...)`: the stale set is a position closing or
 * an asset spent, so it is nearly always empty and occasionally one row.
 */
async function pruneStale(
  repo: ScopedRepo,
  table: string,
  keys: readonly string[],
  accountId: string,
  fresh: Row[],
): Promise<number> {
  const scope: Where = { user_id: repo.owner, account_id: accountId };
  const stored = await repo.select(table, scope);
  const live = new Set(fresh.map((row) => identity(row, keys)));

  let removed = 0;
  for (const row of stored) {
    if (live.has(identity(row, keys))) continue;
    const where: Where = { ...scope };
    for (const key of keys) where[key] = row[key];
    removed += await repo.delete(table, where);
  }
  return removed;
}

/* ------------------------------------------------------------------ */
/* Classifying a failure                                               */
/* ------------------------------------------------------------------ */

/**
 * A credential the provider has rejected. Abandon the whole run immediately.
 *
 * Every remaining unit would send the same dead key to the same provider and receive
 * the same rejection, so continuing means six more pointless requests, six more log
 * lines and a rate-limit budget spent on a connection that cannot work until the trader
 * makes a new key. Failing on the first one is both faster and clearer.
 */
const isDeadCredential = (error: unknown): boolean =>
  isIntegrationError(error) && error.kind === "auth";

/**
 * A capability this credential will never be allowed to read.
 *
 * The common shape is a spot-only key on an exchange whose futures endpoints answer
 * 403, or a provider that documents an endpoint it does not actually serve for this
 * account type. Neither improves on retry, and neither is a reason to abandon the fills
 * this key *can* read — so the unit is skipped with a warning and the run still reports
 * success. Treating it as a failure instead would retry the same 403 until the job
 * dead-lettered, and the trader would see a permanently broken connection that is in
 * fact working for everything they asked for.
 */
const isBlocked = (error: unknown): boolean =>
  isIntegrationError(error) && (error.kind === "permission" || error.kind === "notSupported");

/* ------------------------------------------------------------------ */
/* The engine                                                          */
/* ------------------------------------------------------------------ */

/**
 * Build the `RunSync` the queue calls.
 *
 * A factory returning a closure rather than a class, because everything provider-shaped
 * — the registry lookup, the decrypted credential, the transport, the rate limiter — has
 * to be supplied by a composition root that this directory may not import, and a closure
 * is the smallest thing that can hold it. `sync/jobs.ts` accepts a `RunSync` and knows
 * nothing else about what is inside.
 */
export function createEngine(deps: EngineDeps): RunSync {
  const log = deps.log ?? silentLogger;
  const maxPages = deps.maxPages ?? MAX_PAGES;
  const headroomMs = deps.headroomMs ?? DEADLINE_HEADROOM_MS;

  return async function runSync(request: SyncRequest): Promise<SyncReport> {
    const startedAt = deps.clock.iso();
    const { adapter, account } = await deps.open(request);
    const repo = deps.repo.scoped(request.userId);
    const owner: RowOwner = { userId: request.userId, accountId: request.accountId };
    const horizonDays = adapter.descriptor.historyHorizonDays;

    /** Every capability's stored position, read once and advanced in memory after. */
    const cursors = await readCursors(repo, request.accountId);

    let rows = 0;
    let pages = 0;
    let complete = true;
    let phase = "Preparing";
    let firstError: unknown;

    /** Stop before the platform does. Null means there is budget for another page. */
    const budget = (): Halt => {
      if (request.signal?.aborted === true) return "aborted";
      if (request.deadlineAt !== undefined && deps.clock.now() >= request.deadlineAt - headroomMs) {
        return "deadline";
      }
      return null;
    };

    /** The trivial window a current-state read occupies: this instant, both ends. */
    const instant = (): SyncWindow => {
      const at = deps.clock.iso();
      const atMs = deps.clock.now();
      return {
        from: at,
        to: at,
        fromMs: atMs,
        toMs: atMs,
        initial: false,
        rationale: "Current state, as the provider reports it now.",
      };
    };

    async function record(
      capability: Capability,
      window: SyncWindow,
      cursor: string | null,
      written: number,
      finished: boolean,
    ): Promise<CursorState> {
      const state = await commitCursor({
        repo,
        accountId: request.accountId,
        capability,
        window,
        cursor,
        rows: written,
        complete: finished,
        clock: deps.clock,
        previous: cursors.get(capability),
      });
      cursors.set(capability, state);
      return state;
    }

    /**
     * One current-state capability.
     *
     * A cursor is committed even though there is nothing to resume from, because
     * `sync-status` and the reconciler both ask "when was this last read, and has it
     * ever been read at all" — and a capability with no row is how "never" is
     * expressed. Without this, a positions read that has worked every hour for a month
     * would be indistinguishable from one that has never run.
     */
    async function runSnapshot<T>(unit: SnapshotUnit<T>): Promise<void> {
      const items = await unit.fetch();
      const built = items.map((item) => unit.build(owner, item));
      const written = await writeRows(repo, unit.table, unit.conflict, built);
      const stale = unit.prune
        ? await pruneStale(repo, unit.table, unit.prune, request.accountId, built)
        : 0;

      await record(unit.capability, instant(), null, written, true);
      rows += written;
      pages += 1;
      log.debug("Read current state.", {
        capability: unit.capability,
        fetched: items.length,
        written,
        pruned: stale,
      });
    }

    /**
     * One windowed capability, page by page, cursor after every write.
     *
     * WHY THE STORED CURSOR IS ONLY REPLAYED ON A BACKFILL
     * `state.cursor` is the adapter's token for "the next page after the one I last
     * wrote", and it is meaningful only against the window it was produced for. On a
     * resumed backfill that is exactly right and is how a two-year history survives
     * being cut into invocation-sized pieces. On an incremental run the window is a new
     * one — the last few days — and handing the adapter a token from a walk through 2024
     * would resume in the middle of 2024 and never read this week at all. So the token
     * travels with `window.initial`, and an incremental run starts the window clean.
     */
    async function runPaged<T>(unit: PagedUnit<T>): Promise<void> {
      let state = cursors.get(unit.capability);
      const window = planWindow({
        mode: request.mode,
        state,
        clock: deps.clock,
        horizonDays,
      });
      log.debug("Planned a window.", {
        capability: unit.capability,
        from: window.from,
        to: window.to,
        why: window.rationale,
      });

      let token = window.initial ? (state?.cursor ?? undefined) : undefined;
      let walked = 0;
      let finished = false;

      for (;;) {
        const halt = budget();
        if (halt !== null) {
          log.info("Stopping this capability early; the rest is already durable.", {
            capability: unit.capability,
            why: halt,
            pages: walked,
          });
          break;
        }
        if (walked >= maxPages) {
          log.warn("Hit the page ceiling for one capability in one run.", {
            capability: unit.capability,
            maxPages,
          });
          break;
        }

        const page = await unit.fetch({
          from: window.from,
          to: window.to,
          mode: request.mode,
          ...(token !== undefined ? { cursor: token } : {}),
          ...(deps.pageLimit !== undefined ? { pageLimit: deps.pageLimit } : {}),
        });

        const built = page.items.map((item) => unit.build(owner, item));
        const written = await writeRows(repo, unit.table, unit.conflict, built);

        // Cursor strictly after the rows. The whole argument is at the top of
        // `cursor.ts`; the short version is that the other order loses data silently.
        state = await record(unit.capability, window, page.cursor ?? null, written, page.done);
        rows += written;
        pages += 1;
        walked += 1;

        if (page.done) {
          finished = true;
          break;
        }

        const next = page.cursor;
        if (next === undefined || next === "") {
          // Not an assertion about the provider — an assertion about the adapter. The
          // contract on `Page` is that `done` is false only when there is a cursor to
          // continue from, so this is a bug in a mapper, and the safe response is to
          // stop and leave the cursor uncompleted so the next run re-reads rather than
          // to loop asking for the same page until the invocation is killed.
          log.warn("An adapter reported more pages but supplied no cursor.", {
            capability: unit.capability,
            pages: walked,
          });
          break;
        }
        if (next === token) {
          log.warn("An adapter returned the same cursor twice; stopping to avoid a loop.", {
            capability: unit.capability,
            pages: walked,
          });
          break;
        }
        token = next;
      }

      // Anything other than a clean `done` leaves the run incomplete, so the queue
      // requeues and the next tick continues from the committed cursor. This covers the
      // deadline, the abort, the page ceiling and both adapter-contract breaches above:
      // every one of them is "there is more to read", and none of them is a failure.
      if (!finished) complete = false;
    }

    /**
     * Run one unit with its failures contained.
     *
     * A key that cannot read futures must not cost the trader their spot fills, and a
     * transient 503 on the ledger endpoint must not discard the executions already
     * written. So a unit's failure is caught here, classified, and only then allowed to
     * decide the fate of the run — with the rows and cursors from every unit that did
     * succeed already durable either way.
     */
    async function attempt(label: string, work: () => Promise<void>): Promise<void> {
      phase = label;
      try {
        await work();
      } catch (error) {
        if (isDeadCredential(error)) throw error;
        if (isBlocked(error)) {
          log.warn("This credential is not allowed to read one capability; skipping it.", {
            phase: label,
            kind: isIntegrationError(error) ? error.kind : "unknown",
          });
          return;
        }
        firstError ??= error;
        log.error("A capability failed; continuing with the rest.", {
          phase: label,
          kind: isIntegrationError(error) ? error.kind : "unknown",
        });
      }
    }

    /**
     * Put the reason on the account, without ever replacing the real error with its own.
     *
     * `last_error` is what /accounts shows the trader, so it is worth writing even
     * though the job row also records the failure. It is redacted and truncated because
     * a provider's error body occasionally echoes the request that caused it, and an
     * echoed request contains a signature and sometimes a key — the one path by which a
     * secret could reach a column a client is allowed to read.
     */
    async function noteFailure(error: unknown): Promise<void> {
      try {
        const message = error instanceof Error ? error.message : String(error);
        await repo.update(
          TABLES.accounts,
          { id: request.accountId },
          { last_error: redact(message).slice(0, 500) },
        );
      } catch (nested) {
        log.warn("Could not record the failure on the account row.", {
          nested: redact(String(nested)),
        });
      }
    }

    /** Release whatever the adapter holds. A cleanup that throws hides the real error. */
    async function closeQuietly(): Promise<void> {
      try {
        await adapter.close?.();
      } catch (error) {
        log.warn("An adapter failed to close.", { error: redact(String(error)) });
      }
    }

    const asked = new Set<Capability>(request.scope);
    /** In scope, declared by the descriptor, and actually implemented. */
    const wanted = (capability: Capability): boolean =>
      asked.has(capability) && canServe(adapter, capability);

    try {
      // 1. Instruments, before anything that references a symbol.
      const fetchInstruments = adapter.fetchInstruments?.bind(adapter);
      if (fetchInstruments !== undefined && wanted("instruments")) {
        await attempt("the instrument list", () =>
          runSnapshot<Instrument>({
            capability: "instruments",
            phase: "the instrument list",
            table: TABLES.instruments,
            conflict: CONFLICT_KEYS.instruments,
            fetch: () => fetchInstruments(account),
            build: instrumentRow,
          }),
        );
      }

      // 2. The account's own figures. Not capability-gated: it is meaningful for a
      //    margin broker and absent from a spot exchange, and no capability draws that
      //    line usefully, so the adapter implementing the method *is* the declaration.
      const fetchSnapshot = adapter.fetchAccountSnapshot?.bind(adapter);
      if (fetchSnapshot !== undefined) {
        await attempt("the account balance", async () => {
          const observed = await fetchSnapshot(account);
          await repo.update(
            TABLES.accounts,
            { id: request.accountId },
            accountSnapshotPatch(observed),
          );
        });
      }

      // 3. Current state. Cheap, and what the trader sees first.
      const fetchBalances = adapter.fetchBalances?.bind(adapter);
      if (fetchBalances !== undefined && wanted("balances")) {
        await attempt("balances", () =>
          runSnapshot<Balance>({
            capability: "balances",
            phase: "balances",
            table: TABLES.balances,
            conflict: CONFLICT_KEYS.balances,
            fetch: () => fetchBalances(account),
            build: balanceRow,
            prune: ["asset"],
          }),
        );
      }

      const fetchPositions = adapter.fetchPositions?.bind(adapter);
      if (fetchPositions !== undefined && wanted("positions")) {
        await attempt("open positions", () =>
          runSnapshot<Position>({
            capability: "positions",
            phase: "open positions",
            table: TABLES.positions,
            conflict: CONFLICT_KEYS.positions,
            fetch: () => fetchPositions(account),
            build: positionRow,
            // Keyed on what the conflict key is keyed on, so "the same position" means
            // the same thing to the write and to the prune.
            prune: ["provider_symbol", "side"],
          }),
        );
      }

      const fetchOpenOrders = adapter.fetchOpenOrders?.bind(adapter);
      if (fetchOpenOrders !== undefined && wanted("openOrders")) {
        await attempt("working orders", () =>
          runSnapshot<Order>({
            capability: "openOrders",
            phase: "working orders",
            table: TABLES.orders,
            conflict: CONFLICT_KEYS.orders,
            fetch: () => fetchOpenOrders(account),
            build: orderRow,
            // Deliberately no prune: this table holds history too. See `pruneStale`.
          }),
        );
      }

      // 4. History. Fills first — they are what every analytic is computed from, so a
      //    run cut short by the wall clock should have spent its budget here.
      const fetchExecutions = adapter.fetchExecutions?.bind(adapter);
      if (fetchExecutions !== undefined && wanted("executions")) {
        await attempt("fills", () =>
          runPaged<Execution>({
            capability: "executions",
            phase: "fills",
            table: TABLES.executions,
            conflict: CONFLICT_KEYS.executions,
            fetch: (window) => fetchExecutions(account, window),
            build: executionRow,
          }),
        );
      }

      const fetchOrders = adapter.fetchOrders?.bind(adapter);
      if (fetchOrders !== undefined && wanted("orders")) {
        await attempt("order history", () =>
          runPaged<Order>({
            capability: "orders",
            phase: "order history",
            table: TABLES.orders,
            conflict: CONFLICT_KEYS.orders,
            fetch: (window) => fetchOrders(account, window),
            build: orderRow,
          }),
        );
      }

      // 5. The ledger. One unit for all four capabilities that map to this method, with
      //    the cursor always under `transactions` — see TRANSACTION_CAPABILITIES. The
      //    fixed cursor capability matters: keying it on whichever alias happened to be
      //    in scope would restart the backfill whenever the trader changed their scope.
      const fetchTransactions = adapter.fetchTransactions?.bind(adapter);
      if (fetchTransactions !== undefined && TRANSACTION_CAPABILITIES.some(wanted)) {
        await attempt("transfers and funding", () =>
          runPaged<Transaction>({
            capability: "transactions",
            phase: "transfers and funding",
            table: TABLES.transactions,
            conflict: CONFLICT_KEYS.transactions,
            fetch: (window) => fetchTransactions(account, window),
            build: transactionRow,
          }),
        );
      }

      if (firstError !== undefined) throw firstError;

      const finishedAt = deps.clock.iso();

      // `last_synced_at` records the last successful read, not the last *completed*
      // backfill — a tick that wrote four pages of 2023 and ran out of clock did read
      // successfully, and the trader watching a first sync needs to see it moving.
      // Whether the history is finished is `completed_at` on the cursor, and the
      // reconciler is what reports the difference.
      await repo.update(
        TABLES.accounts,
        { id: request.accountId },
        { last_synced_at: finishedAt, last_error: null },
      );

      const report: SyncReport = {
        accountId: request.accountId,
        mode: request.mode,
        startedAt,
        finishedAt,
        complete,
        rows,
        pages,
        phase: complete ? "Up to date" : `Still reading ${phase}`,
        // No provider in scope reports how much history remains, and a guess here would
        // drive a progress bar that moves backwards. Null is the honest answer.
        total: null,
      };

      log.info("Sync finished.", {
        accountId: request.accountId,
        mode: request.mode,
        rows,
        pages,
        complete,
      });
      return report;
    } catch (error) {
      await noteFailure(error);
      throw error;
    } finally {
      await closeQuietly();
    }
  };
}
