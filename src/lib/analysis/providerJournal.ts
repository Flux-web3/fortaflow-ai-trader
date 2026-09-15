/*
 * Turning a broker's deal history into journal entries the trader can keep.
 *
 * THE DIVISION OF LABOUR, WHICH IS THE WHOLE DESIGN
 * `buildProviderRoundTrips` in `./providerStats.ts` is the single authority on
 * *what counts as a completed trade* — it groups fills by MT5's
 * `DEAL_POSITION_ID`, proves the position went flat, and refuses to reconstruct
 * a P&L it cannot stand behind. This module never second-guesses that. It calls
 * it, takes the round turns it certified, and decides only *how a certified
 * trade becomes a journal row*: which way it went, at what prices, in what size.
 * Keeping the two apart means the "is this a trade" question has exactly one
 * answer in the codebase, and the tests for that question do not have to be
 * repeated here.
 *
 * WHY THE FILLS ARE RE-GROUPED HERE
 * `buildProviderRoundTrips` returns the aggregates — pnl, symbol, timestamps —
 * but not the fills that produced them, because none of its own metrics need
 * them. Direction and the two prices do need them, so this module re-groups the
 * executions by the same key. It is a second pass over the same array rather
 * than a widening of that function's return type, so nothing that only wants the
 * stats pays for fills it will not read.
 *
 * PURE, AND DELIBERATELY IMPORT-LIGHT
 * No database, no clock, no network — the same executions always map to the same
 * candidates, which is what lets `tests/journal/providerJournal.test.ts` check it
 * with hand-written fills. It imports only domain types and `providerStats`
 * (itself pure and dependency-free). It does NOT import `./index.ts` for
 * `sessionForHour`, because that module has a runtime `@/lib/format` import that
 * the test runner cannot resolve; the four-band function is tiny and is inlined
 * below against the canonical definition instead.
 */

import type { Direction, JournalEntryDraft, Session, TradeOutcome } from "../types";
import type { ProviderExecution } from "../types/providers";
import { buildProviderRoundTrips, type ProviderRoundTrip } from "./providerStats";

/** Local, explicit-precision. `providerStats.ts:175` keeps its own for the same reason. */
const round = (value: number, digits: number): number => Number(value.toFixed(digits));

/**
 * Session bands in UTC, upper bound exclusive — a verbatim copy of `sessionBands`
 * and `sessionForHour` at `src/lib/analysis/index.ts:959-968`. Copied rather than
 * imported because that module cannot be loaded by the pure test runner (see the
 * file header). If the canonical bands ever change, change them there and here
 * together; they are the same four numbers by intent.
 */
const SESSION_BANDS: { session: Session; until: number }[] = [
  { session: "Asia", until: 7 },
  { session: "London", until: 12 },
  { session: "New York", until: 21 },
  { session: "Sydney", until: 24 },
];

function sessionForHour(utcHour: number): Session {
  return SESSION_BANDS.find((band) => utcHour < band.until)?.session ?? "Sydney";
}

/**
 * A journal draft built from one broker round turn, carrying the two provider
 * ids the journal write needs. It is a {@link JournalEntryDraft} — everything a
 * caller would type into the log form — plus the account and position ids, which
 * `journalService.createFromProvider` stamps onto the row and the partial unique
 * index in migration 0015 §3 dedupes on. `source` and `images` are not here:
 * the service sets `source: 'provider'` and starts the entry with no pictures.
 */
export type ProviderJournalCandidate = JournalEntryDraft & {
  providerAccountId: string;
  providerPositionExternalId: string;
};

/** What {@link mapProviderTradesToJournal} produced, and what it declined and why. */
export interface ProviderJournalMapping {
  candidates: ProviderJournalCandidate[];
  /**
   * Round turns that `buildProviderRoundTrips` certified but this module could not
   * turn into an honest journal row — a missing P&L, or fills that did not
   * reconstruct into an open-and-close. Kept with a reason so a caller can show
   * the coverage rather than implying every trade mapped. Trades already
   * journalled are NOT in here: skipping them is the idempotent path working, not
   * a failure.
   */
  rejected: Array<{ positionExternalId: string; reason: string }>;
}

/** Volume-weighted average price over a set of fills, or null when they carry no volume. */
function vwap(fills: ProviderExecution[]): number | null {
  let volume = 0;
  let notional = 0;
  for (const fill of fills) {
    const magnitude = Math.abs(fill.quantity);
    volume += magnitude;
    notional += magnitude * fill.price;
  }
  return volume > 0 ? notional / volume : null;
}

type MapResult = { ok: true; candidate: ProviderJournalCandidate } | { ok: false; reason: string };

function mapOne(
  rt: ProviderRoundTrip,
  fills: ProviderExecution[],
  accountId: string,
  accountLabel: string,
): MapResult {
  // A round turn whose P&L `providerStats` could not measure is not filed as a
  // zero — that would book an unmeasured trade as a break-even and drag the win
  // rate down for a data-availability reason. It is declined, with its reason.
  if (rt.pnl === null) {
    return { ok: false, reason: "the broker reported no profit figure for this position" };
  }
  if (rt.closedAt === "") {
    return { ok: false, reason: "no usable close timestamp on any fill" };
  }
  if (fills.length === 0) {
    return { ok: false, reason: "no fills were found for this position" };
  }

  // Earliest fill first, ties broken by the deal ticket so the ordering is total
  // and stable. An unparseable timestamp sorts last rather than becoming a NaN
  // that would make the comparison non-deterministic.
  const sorted = [...fills].sort((a, b) => {
    const at = Date.parse(a.executedAt);
    const bt = Date.parse(b.executedAt);
    const av = Number.isFinite(at) ? at : Number.POSITIVE_INFINITY;
    const bv = Number.isFinite(bt) ? bt : Number.POSITIVE_INFINITY;
    if (av !== bv) return av - bv;
    return a.externalId.localeCompare(b.externalId);
  });

  // Direction is the SIDE of the opening fill, never the sign of P&L — a losing
  // long and a winning short are indistinguishable by profit, and inferring
  // direction from money would mislabel exactly the trades a review most needs
  // read correctly. The opening side opens; the opposite side closes.
  const openingSide = sorted[0]!.side;
  const direction: Direction = openingSide === "buy" ? "long" : "short";
  const opening = sorted.filter((fill) => fill.side === openingSide);
  const closing = sorted.filter((fill) => fill.side !== openingSide);

  if (opening.length === 0 || closing.length === 0) {
    return { ok: false, reason: "could not separate opening fills from closing fills" };
  }

  const entryPrice = vwap(opening);
  const exitPrice = vwap(closing);
  const openVolume = opening.reduce((sum, fill) => sum + Math.abs(fill.quantity), 0);
  if (entryPrice === null || exitPrice === null || openVolume <= 0) {
    return { ok: false, reason: "the fills carried no usable volume or price" };
  }

  const pnl = round(rt.pnl, 2);
  const outcome: TradeOutcome = pnl > 0 ? "win" : pnl < 0 ? "loss" : "breakeven";

  // openedAt is guaranteed parseable when closedAt is non-empty (both come from
  // fills whose timestamp parsed), so this hour is real; sessionForHour maps even
  // a NaN safely to "Sydney" as a last resort.
  const session = sessionForHour(new Date(rt.openedAt || rt.closedAt).getUTCHours());

  // Prose only, and deliberately free of the word "ticket": `tradeImport.ts`
  // dedupes CSV rows by scanning notes for `Ticket <n>`, and a provider note that
  // tripped that regex could collide with a hand-imported row. It also states
  // what the numbers are and what could not be recovered, so a reader is never
  // left to assume the R-multiple of 0 was a real measurement.
  const fillWord = fills.length === 1 ? "fill" : "fills";
  const notes =
    `Reconstructed from ${fills.length} broker ${fillWord} on ${accountLabel}. ` +
    `Entry and exit are volume-weighted fill prices; R-multiple and risk % are not ` +
    `derivable from deal history.`;

  const candidate: ProviderJournalCandidate = {
    date: rt.closedAt,
    instrument: rt.symbol,
    direction,
    // Literal "Discretionary", matching `DISCRETIONARY` in `src/lib/supabase/rows.ts`.
    // Not imported from there: rows.ts pulls in runtime service code the pure test
    // runner cannot load, and this one string is not worth that dependency.
    strategyName: "Discretionary",
    entry: round(entryPrice, 5),
    exit: round(exitPrice, 5),
    positionSize: round(openVolume, 3),
    // Not derivable from a deal history, and left at 0 rather than guessed. The
    // notes say so, and the entry stays editable for a trader who knows the real
    // figures.
    riskPct: 0,
    rMultiple: 0,
    pnl,
    outcome,
    session,
    adherenceScore: 0,
    rulesFollowed: [],
    notes,
    marketConditions: "",
    providerAccountId: accountId,
    providerPositionExternalId: rt.positionExternalId,
  };
  return { ok: true, candidate };
}

/**
 * Map a broker's fills into journal candidates, one per certified round turn.
 *
 * @param executions the account's deal history, as ingested.
 * @param options.accountId       the `provider_accounts` id, stamped on each candidate.
 * @param options.accountLabel    a human name for the account, used only in the notes.
 * @param options.alreadyFiled    position ids already journalled for this account; these
 *                                are skipped silently, which is the read-side half of the
 *                                importer's idempotency.
 */
export function mapProviderTradesToJournal(
  executions: readonly ProviderExecution[],
  options: { accountId: string; accountLabel: string; alreadyFiled: ReadonlySet<string> },
): ProviderJournalMapping {
  const { accountId, accountLabel, alreadyFiled } = options;
  const { trades } = buildProviderRoundTrips(executions);

  // Re-group the fills by the same key buildProviderRoundTrips groups on. Empty
  // and null position ids are skipped identically to that function, so the two
  // passes agree on which deals belong to a position.
  const fillsByPosition = new Map<string, ProviderExecution[]>();
  for (const execution of executions) {
    const key = execution.positionExternalId;
    if (key === null || key === "") continue;
    const bucket = fillsByPosition.get(key);
    if (bucket === undefined) fillsByPosition.set(key, [execution]);
    else bucket.push(execution);
  }

  const candidates: ProviderJournalCandidate[] = [];
  const rejected: Array<{ positionExternalId: string; reason: string }> = [];

  for (const rt of trades) {
    if (alreadyFiled.has(rt.positionExternalId)) continue;

    const fills = fillsByPosition.get(rt.positionExternalId) ?? [];
    const result = mapOne(rt, fills, accountId, accountLabel);
    if (result.ok) candidates.push(result.candidate);
    else rejected.push({ positionExternalId: rt.positionExternalId, reason: result.reason });
  }

  return { candidates, rejected };
}
