/**
 * Where each capability has reached, and how the next window is derived from it.
 *
 * WHY A CURSOR RECORDS THE LAST DURABLE WRITE AND NEVER THE LAST READ
 * This is the single most consequential line in the sync engine, so it is worth being
 * blunt about the failure it avoids. A page is fetched, the cursor is advanced, the
 * rows are written. Between the second and third steps the Edge Function is killed by
 * its wall-clock limit. The next sync reads the cursor, starts *after* the page whose
 * rows were never written, and no later run will ever look there again — because every
 * subsequent window is measured from a cursor that has already moved past them. The
 * trader is missing a day of fills permanently and nothing in the system knows.
 *
 * Reversing the order costs one page re-read on a crash and nothing at all otherwise,
 * and the re-read is free because every write is an upsert on a conflict key. So the
 * rule is absolute and mechanical: `commitCursor` is called only after the rows it
 * describes have returned from the database. There is no fast path that skips it.
 *
 * WHY THE WHOLE ROW IS WRITTEN EVERY TIME
 * A cursor row holds more than a token: it holds whether the capability has been
 * backfilled to its horizon, and that fact is what distinguishes a backfill that
 * finished from one interrupted on page forty. Writing only the token would leave
 * `completed_at` describing a different run than `cursor` does, and the two disagreeing
 * is undetectable — a half-finished backfill would report itself complete and the
 * missing history would never be fetched. `ScopedRepo.setCursor` exists in the port as
 * a convenience for callers that genuinely only hold a token; the engine does not use
 * it, and everything written here goes through one upsert of one complete row.
 */

import type { Repo, Row, ScopedRepo } from "../repo/port.ts";
import { CONFLICT_KEYS, CURSOR_COLUMNS, TABLES } from "../repo/tables.ts";
import type { Capability } from "../core/capabilities.ts";
import type { ClockLike } from "./ports.ts";

/**
 * How far a first sync reaches, and how much of an already-synced period is re-read.
 *
 * The same two numbers as `syncWindow()` in `broker/shared.ts`, restated rather than
 * imported: that file reads the environment through `Deno.env`, so importing it would
 * make this module — and everything importing it — unloadable by `bun test`, which is
 * the exact rule `tests/architecture/testability.test.ts` enforces. Duplicating two
 * integers is the cheaper of the two costs.
 *
 * WHY THERE IS AN OVERLAP AT ALL
 * Brokers book swap and commission late. A fill that settled on Monday can have its
 * financing adjusted on Wednesday, and a window that started exactly where the last one
 * ended would never see the adjustment — the stored row would keep Monday's fee for the
 * life of the account. Three days of deliberate re-reading is what keeps the numbers
 * true, and it is only affordable because a re-read is an upsert rather than an insert.
 */
export const FIRST_SYNC_DAYS = 730;
export const RESYNC_OVERLAP_DAYS = 3;
export const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * What the trader asked for, which decides how the window is drawn.
 *
 * Declared here rather than in `engine.ts` because the mode is a statement about which
 * period to read, and window planning is this file's subject. `engine.ts` re-exports it
 * so callers have one obvious import.
 */
export type SyncMode = "initial" | "incremental" | "reconcile";

/**
 * One capability's stored position.
 *
 * `cursor` is opaque and belongs to the adapter that produced it. A Binance `fromId`, a
 * Bybit `nextPageCursor` and an ISO instant are all valid values and nothing outside
 * that adapter may parse one — which is precisely what lets a single paging loop in
 * `engine.ts` serve every provider without a line of provider branching.
 *
 * `completedAt` is the field that makes partial synchronisation detectable. It is set
 * only when a capability has been read back to its horizon; a backfill still walking
 * towards it leaves it null however many pages it has written. The reconciler reads it,
 * and a capability in scope with a null `completedAt` is one of the six things it is
 * required to find.
 */
export interface CursorState {
  cursor: string | null;
  /** The instant of the last durable write. What incremental windows measure back from. */
  reachedAt: string | null;
  /** Set once, when the horizon was reached. Null while a backfill is still walking. */
  completedAt: string | null;
  windowFrom: string | null;
  windowTo: string | null;
  rows: number;
}

/** The period a sync will read, in both representations the engine needs. */
export interface SyncWindow {
  from: string;
  to: string;
  fromMs: number;
  toMs: number;
  /** True when nothing has been synced before and this reaches back to the horizon. */
  initial: boolean;
  /** Why this window rather than another, for the log line and the job's phase. */
  rationale: string;
}

/**
 * A number out of a database column, or a fallback.
 *
 * Postgres returns `numeric` as a string through PostgREST, and `Number(null)` is zero.
 * Reading a missing row count as zero would be harmless here, but the same mistake made
 * on a balance turns an absent value into a real zero and manufactures a discrepancy, so
 * the habit is worth keeping even where the stakes are low.
 */
const toCount = (value: unknown): number => {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return 0;
};

const toText = (value: unknown): string | null =>
  typeof value === "string" && value !== "" ? value : null;

/** The row identity of one cursor, which is also its conflict key. */
const cursorKey = (owner: string, accountId: string, capability: Capability): Row => ({
  [CURSOR_COLUMNS.userId]: owner,
  [CURSOR_COLUMNS.accountId]: accountId,
  [CURSOR_COLUMNS.capability]: capability,
});

/**
 * The stored position for one capability, or undefined if it has never been synced.
 *
 * Undefined and "synced but empty" are deliberately different answers. An account with
 * no trades in two years has a cursor row with zero rows written and a `completedAt`;
 * an account that has never been synced has no row. Collapsing the two would make every
 * quiet account re-backfill two years of nothing on every tick.
 */
export async function readCursor(
  repo: ScopedRepo,
  accountId: string,
  capability: Capability,
): Promise<CursorState | undefined> {
  const row = await repo.selectOne(TABLES.cursors, cursorKey(repo.owner, accountId, capability));
  if (!row) return undefined;
  return {
    cursor: toText(row[CURSOR_COLUMNS.cursor]),
    reachedAt: toText(row[CURSOR_COLUMNS.reachedAt]),
    completedAt: toText(row[CURSOR_COLUMNS.completedAt]),
    windowFrom: toText(row[CURSOR_COLUMNS.windowFrom]),
    windowTo: toText(row[CURSOR_COLUMNS.windowTo]),
    rows: toCount(row[CURSOR_COLUMNS.rows]),
  };
}

/** Every stored cursor for one account, keyed by capability, in one round trip. */
export async function readCursors(
  repo: ScopedRepo,
  accountId: string,
): Promise<Map<Capability, CursorState>> {
  const rows = await repo.select(TABLES.cursors, {
    [CURSOR_COLUMNS.userId]: repo.owner,
    [CURSOR_COLUMNS.accountId]: accountId,
  });
  const found = new Map<Capability, CursorState>();
  for (const row of rows) {
    const capability = toText(row[CURSOR_COLUMNS.capability]);
    if (!capability) continue;
    found.set(capability as Capability, {
      cursor: toText(row[CURSOR_COLUMNS.cursor]),
      reachedAt: toText(row[CURSOR_COLUMNS.reachedAt]),
      completedAt: toText(row[CURSOR_COLUMNS.completedAt]),
      windowFrom: toText(row[CURSOR_COLUMNS.windowFrom]),
      windowTo: toText(row[CURSOR_COLUMNS.windowTo]),
      rows: toCount(row[CURSOR_COLUMNS.rows]),
    });
  }
  return found;
}

/* ------------------------------------------------------------------ */
/* Planning the next window                                            */
/* ------------------------------------------------------------------ */

/** What `planWindow` needs to know. Every time value arrives through the clock. */
export interface PlanInput {
  mode: SyncMode;
  /** The stored position, or undefined when this capability has never been synced. */
  state: CursorState | undefined;
  clock: ClockLike;
  /**
   * How far back this provider will actually serve, from its descriptor.
   *
   * Undefined or non-positive means "no declared limit", which is not the same as
   * "unlimited" — it means the descriptor does not know, so `FIRST_SYNC_DAYS` is the
   * only bound. A declared horizon shorter than that always wins, because asking a
   * provider for a period it does not serve returns either an error or, on several
   * venues, a silently empty page that would be recorded as "no trades".
   */
  horizonDays?: number | undefined;
  firstSyncDays?: number | undefined;
  overlapDays?: number | undefined;
}

/**
 * Decide which period the next run of one capability reads.
 *
 * WHY THIS IS A PURE FUNCTION AND NOT A METHOD ON THE ENGINE
 * Every interesting sync bug is a window bug: a backfill that reaches back two years
 * on a provider serving three months, an incremental run that starts exactly where
 * the last one ended and so never sees a late-booked commission, a resumed backfill
 * that reads forward instead of continuing backwards. None of those are visible in a
 * paging loop — they are visible in the two instants the loop is given. Making the
 * decision a function of its inputs is what lets a test state the situation and assert
 * the period, rather than running a fake provider and inferring the period from what
 * it was asked for.
 *
 * THE THREE CASES, AND WHY THE THIRD IS NOT THE SECOND
 * A capability with no stored state has never been read, so it reaches back to the
 * horizon. A capability whose backfill *finished* reads forward from its last durable
 * write, minus the overlap. A capability with state but no `completedAt` is the third
 * case and the one that is easy to get wrong: its backfill was interrupted, so it must
 * keep reaching back to the horizon rather than switch to a forward-looking window.
 * Treating it as incremental is what turns a backfill killed on page forty into an
 * account that is permanently missing everything before page forty, with a cursor row
 * that looks healthy.
 *
 * `reconcile` deliberately draws the same period as an incremental run. It is a
 * comparison rather than a fetch, and comparing the whole of a two-year history on
 * every tick would cost more than the sync it is checking; the recent window is where
 * a discrepancy is both most likely and still fixable.
 */
export function planWindow(input: PlanInput): SyncWindow {
  const firstSyncDays = input.firstSyncDays ?? FIRST_SYNC_DAYS;
  const overlapDays = input.overlapDays ?? RESYNC_OVERLAP_DAYS;
  const toMs = input.clock.now();

  // The earliest instant worth asking for: the shorter of our own reach and whatever
  // the provider admits it serves. `Math.min` on the *days* rather than on the
  // computed instants so a zero or negative horizon cannot produce a window ending
  // before it starts.
  const horizonDays =
    input.horizonDays !== undefined && input.horizonDays > 0
      ? Math.min(firstSyncDays, input.horizonDays)
      : firstSyncDays;
  const floorMs = toMs - horizonDays * DAY_MS;

  const state = input.state;
  const interrupted = state !== undefined && state.completedAt === null;
  const backfilling = input.mode === "initial" || state === undefined || interrupted;

  if (backfilling) {
    return {
      from: new Date(floorMs).toISOString(),
      to: new Date(toMs).toISOString(),
      fromMs: floorMs,
      toMs,
      initial: true,
      rationale:
        state === undefined
          ? `First sync: reading back ${horizonDays} days.`
          : interrupted
            ? `Resuming an unfinished backfill: still reading back ${horizonDays} days.`
            : `Re-reading the full ${horizonDays} days on request.`,
    };
  }

  // `reachedAt` is the instant of the last durable *write*, never of a read — see the
  // note at the top of this file. A row that somehow lacks one is treated as never
  // synced rather than as synced-up-to-now, because the pessimistic reading re-reads
  // data we already hold and the optimistic one skips data we do not.
  const reachedMs = state.reachedAt ? Date.parse(state.reachedAt) : Number.NaN;
  const anchorMs = Number.isFinite(reachedMs) ? reachedMs : floorMs;
  const overlapped = anchorMs - overlapDays * DAY_MS;

  // Never reach further back than the horizon, and never produce an inverted window:
  // a clock that moved backwards between runs, or a `reached_at` written by a future
  // deployment, would otherwise ask a provider for a period ending before it began.
  const fromMs = Math.min(Math.max(overlapped, floorMs), toMs);

  return {
    from: new Date(fromMs).toISOString(),
    to: new Date(toMs).toISOString(),
    fromMs,
    toMs,
    initial: false,
    rationale:
      input.mode === "reconcile"
        ? `Checking the last ${overlapDays} days against the provider.`
        : `Reading what is new, re-reading ${overlapDays} days for late adjustments.`,
  };
}

/* ------------------------------------------------------------------ */
/* Committing a position                                               */
/* ------------------------------------------------------------------ */

export interface CommitInput {
  repo: ScopedRepo;
  accountId: string;
  capability: Capability;
  window: SyncWindow;
  /** The adapter's opaque token for where to resume, or null when it gave none. */
  cursor: string | null;
  /** Rows durably written by the run being recorded. Added to the stored total. */
  rows: number;
  /** True only when this capability has now been read back to its horizon. */
  complete: boolean;
  clock: ClockLike;
  /** The state this run started from, so totals accumulate and completion sticks. */
  previous?: CursorState | undefined;
}

/**
 * Record where a capability has reached, and return the position now stored.
 *
 * CALLED ONLY AFTER THE ROWS IT DESCRIBES HAVE RETURNED FROM THE DATABASE. That is
 * the rule the top of this file argues for at length and it is the reason this
 * function takes a row count rather than a promise: by the time a caller can say how
 * many rows were written, the write has already happened. There is no ordering here
 * to get wrong, because the signature makes the wrong order unrepresentable.
 *
 * One upsert of one complete row, on the cursor table's conflict key. Writing the
 * whole row every time is deliberate — see the second note at the top of the file:
 * `cursor` and `completed_at` describing different runs is a half-finished backfill
 * that reports itself complete.
 *
 * WHY IT RETURNS THE NEW STATE INSTEAD OF LETTING THE CALLER DERIVE IT
 * The engine commits once per page and needs the resulting state as the `previous` of
 * the next commit, so that row totals accumulate and completion sticks. It could read
 * the row back, but that is a round trip to learn something already known, and it
 * could recompute the state itself, but then two places would own the
 * `completedAt`-preservation rule and a future edit would have to find both. Returning
 * it means one clock read, one implementation, and a caller that cannot drift from
 * what was persisted.
 *
 * WHY `completedAt` IS PRESERVED RATHER THAN RECOMPUTED
 * `complete` answers "did this run reach the horizon", and a routine incremental run
 * does not — it was never trying to. If that answer were written straight into the
 * column, the first incremental sync after a successful backfill would clear the
 * completion flag, `planWindow` would read the capability as interrupted, and the
 * account would backfill two years again on every tick. So a completion, once
 * recorded, keeps its original instant and is never cleared here.
 */
export async function commitCursor(input: CommitInput): Promise<CursorState> {
  const state = advanced(input, input.clock.iso());

  await input.repo.upsert(
    TABLES.cursors,
    [
      {
        ...cursorKey(input.repo.owner, input.accountId, input.capability),
        [CURSOR_COLUMNS.cursor]: state.cursor,
        [CURSOR_COLUMNS.reachedAt]: state.reachedAt,
        [CURSOR_COLUMNS.completedAt]: state.completedAt,
        [CURSOR_COLUMNS.windowFrom]: state.windowFrom,
        [CURSOR_COLUMNS.windowTo]: state.windowTo,
        [CURSOR_COLUMNS.rows]: state.rows,
      },
    ],
    CONFLICT_KEYS.cursors,
  );

  return state;
}

/**
 * The state a just-committed run leaves behind, as a pure function of the commit.
 *
 * Exported for the tests, which assert the accumulation and completion rules directly
 * rather than through a database double. `commitCursor` is its only production caller
 * and derives the row it writes from the result, so there is exactly one statement of
 * what a commit means.
 */
export function advanced(input: CommitInput, at: string): CursorState {
  const previous = input.previous;
  return {
    cursor: input.cursor,
    reachedAt: at,
    completedAt: previous?.completedAt ?? (input.complete ? at : null),
    windowFrom: input.window.from,
    windowTo: input.window.to,
    rows: (previous?.rows ?? 0) + Math.max(0, input.rows),
  };
}
