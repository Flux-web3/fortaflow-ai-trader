/**
 * `GET /api/v5/asset/deposit-history` and `withdrawal-history` → `Transaction` rows.
 *
 * WHY A WITHDRAWAL *HISTORY* ENDPOINT IS NOT A WITHDRAWAL.
 * `/asset/withdrawal-history` reads the record of withdrawals already made. It is a GET, it
 * moves nothing, and a ledger that omitted it would be a ledger whose balance cannot
 * reconcile — money left the account and nothing explains it. The endpoint that actually
 * moves funds is a POST on a different path and appears nowhere in this adapter. See the
 * note in `endpoints.ts`, which makes the same distinction.
 *
 * THE SIGN. `core/types.ts` requires `amount` signed negative when value left the trader.
 * OKX reports `amt` as an unsigned magnitude on both endpoints, so a deposit keeps it and a
 * withdrawal is negated. This is the opposite of the `fee` field on a fill, which OKX
 * already signs — the two conventions live side by side in the same API and each mapper
 * states which one it is dealing with.
 *
 * THE WITHDRAWAL FEE IS CHARGED SEPARATELY. `fee` on a withdrawal row is not included in
 * `amt`, which is why the `withdrawal` kind carries its own `fee` and `feeCurrency` fields.
 * Folding it into the amount would make the ledger disagree with OKX's own statement of
 * what left the account.
 *
 * THESE ARE FUNDING-ACCOUNT MOVEMENTS. Deposits and withdrawals happen on OKX's funding
 * wallet, not on the trading account, so they do not appear in `bills-archive` at all —
 * that is the trading account's ledger. They are reported against the connected account
 * anyway, because the trader connected one account and expects one history. The internal
 * move between the two wallets appears separately as a `transfer` bill.
 */

import type { Transaction, TransactionStatus } from "../../../core/types.ts";
import { dataIntegrityError } from "../../../core/errors.ts";
import { isoFromMsOr, magnitude, num, text } from "./scalars.ts";

/** One deposit row. */
export interface OkxDepositRow {
  ccy?: string;
  /** The chain, as `"BTC-Bitcoin"` or `"USDT-TRC20"`. */
  chain?: string;
  /** Magnitude, unsigned. */
  amt?: string;
  /** The sending address or account. */
  from?: string;
  to?: string;
  txId?: string;
  /** Unix ms as a string. */
  ts?: string;
  /** See `DEPOSIT_STATUS`. `"2"` is credited and final. */
  state?: string;
  /** OKX's deposit id, and the row's key. */
  depId?: string;
  actualDepBlkConfirm?: string;
  [key: string]: unknown;
}

/** One withdrawal row. */
export interface OkxWithdrawalRow {
  ccy?: string;
  chain?: string;
  /** Magnitude, unsigned, and *excluding* the fee below. */
  amt?: string;
  ts?: string;
  from?: string;
  to?: string;
  tag?: string;
  memo?: string;
  txId?: string;
  /** Charged on top of `amt`, as a magnitude. */
  fee?: string;
  feeCcy?: string;
  /** See `WITHDRAWAL_STATUS`. `"2"` is sent and final. */
  state?: string;
  /** OKX's withdrawal id, and the row's key. */
  wdId?: string;
  clientId?: string;
  [key: string]: unknown;
}

/**
 * OKX's deposit states.
 *
 * `"1"` is "deposit credited" — the balance has moved even though the funds are not yet
 * withdrawable — so it is `completed` for ledger purposes, because the balance it has to
 * reconcile against already includes it. The blocked states (`8` and up) are `pending`
 * rather than `failed`: OKX holds those deposits under review and releases most of them,
 * and recording a hold as a failure would tell the trader money they still have is gone.
 * Anything unlisted is `unknown` rather than assumed final.
 */
const DEPOSIT_STATUS: Record<string, TransactionStatus> = {
  "0": "pending",
  "1": "completed",
  "2": "completed",
  "8": "pending",
  "11": "pending",
  "12": "pending",
  "13": "pending",
  "14": "pending",
};

/**
 * OKX's withdrawal states.
 *
 * Only `"2"` is a completed withdrawal. `"-1"` is a genuine failure and `"-2"` a
 * cancellation, both of which mean the money never left — the row is still recorded so the
 * ledger can show the attempt, and the status is what keeps it out of the balance.
 */
const WITHDRAWAL_STATUS: Record<string, TransactionStatus> = {
  "-3": "pending",
  "-2": "cancelled",
  "-1": "failed",
  "0": "pending",
  "1": "pending",
  "2": "completed",
  "7": "pending",
  "10": "pending",
};

const statusFrom = (
  table: Record<string, TransactionStatus>,
  state: string | undefined,
): TransactionStatus => table[text(state)] ?? "unknown";

/** `"USDT-TRC20"` → `"USDT-TRC20"`, or null when OKX names no chain (fiat, internal). */
const networkOf = (chain: string | undefined): string | null => text(chain) || null;

/**
 * One deposit as a `Transaction`.
 *
 * Throws on a missing `depId` rather than skipping: `(kind, externalId)` is the upsert key,
 * so an unkeyed row cannot be written idempotently, and dropping a deposit silently leaves
 * a balance that will not reconcile with nothing in the logs to explain it.
 */
export function toDeposit(row: OkxDepositRow, fallbackTime: string): Transaction {
  const externalId = text(row.depId);
  if (!externalId) {
    throw dataIntegrityError(
      "An OKX deposit arrived with no depId, so it could not be stored without risking a " +
        "duplicate on the next sync.",
      { providerId: "okx", capability: "deposits" },
    );
  }

  return {
    kind: "deposit",
    externalId,
    // Positive: value arrived.
    amount: magnitude(row.amt),
    asset: text(row.ccy).toUpperCase(),
    occurredAt: isoFromMsOr(row.ts, fallbackTime),
    status: statusFrom(DEPOSIT_STATUS, row.state),
    // OKX supplies no prose for a deposit. Left empty rather than invented — the kind, the
    // asset and the network already say everything the row knows.
    description: "",
    network: networkOf(row.chain),
    txId: text(row.txId) || null,
    raw: row,
  };
}

/** One withdrawal as a `Transaction`, with the amount negated and the fee kept separate. */
export function toWithdrawal(row: OkxWithdrawalRow, fallbackTime: string): Transaction {
  const externalId = text(row.wdId);
  if (!externalId) {
    throw dataIntegrityError(
      "An OKX withdrawal arrived with no wdId, so it could not be stored without risking a " +
        "duplicate on the next sync.",
      { providerId: "okx", capability: "withdrawals" },
    );
  }

  const fee = num(row.fee);
  return {
    kind: "withdrawal",
    externalId,
    // Negative: value left the trader. OKX reports the magnitude.
    amount: -magnitude(row.amt),
    asset: text(row.ccy).toUpperCase(),
    occurredAt: isoFromMsOr(row.ts, fallbackTime),
    status: statusFrom(WITHDRAWAL_STATUS, row.state),
    description: "",
    network: networkOf(row.chain),
    txId: text(row.txId) || null,
    // Signed negative to match `amount`: the fee was a cost, and a positive figure in a
    // column beside a negative amount reads as a partial refund.
    fee: fee === null ? null : -Math.abs(fee),
    feeCurrency: text(row.feeCcy).toUpperCase() || null,
    raw: row,
  };
}

/** Every deposit row that can be keyed. */
export const toDeposits = (
  rows: OkxDepositRow[] | undefined,
  fallbackTime: string,
): Transaction[] => (rows ?? []).map((row) => toDeposit(row, fallbackTime));

/** Every withdrawal row that can be keyed. */
export const toWithdrawals = (
  rows: OkxWithdrawalRow[] | undefined,
  fallbackTime: string,
): Transaction[] => (rows ?? []).map((row) => toWithdrawal(row, fallbackTime));
