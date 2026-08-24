/**
 * Kraken `Ledgers` → `Transaction`.
 *
 * A ledger entry is the only record of money that moved without a fill, so this mapper is
 * what makes a Kraken balance reconcile. It is also the one place where a plausible
 * mistake double-counts a trader's money rather than losing it.
 *
 *     L4UESK-KG3EQ-UFO4T5:
 *       refid: TJKLXF-PGMUI-4NTLXU     time: 1688464484.1787
 *       type: trade                    subtype: ''
 *       aclass: currency               asset: ZGBP
 *       amount: '-24.5000'             fee: '0.0490'
 *       balance: '459567.9171'
 *
 * `type: "trade"` ENTRIES ARE DROPPED, DELIBERATELY. That row is the money side of a fill,
 * and `map/executions.ts` already records the fill from `TradesHistory` — where each trade
 * carries a `ledgers` array naming exactly these entries. Writing both would debit the
 * trader's GBP twice: once as an execution and once as a transaction. `Transaction` is
 * defined as "everything that moved money and was not a fill", and this is the line where
 * that definition is enforced.
 *
 * FEE IS CHARGED *ON TOP OF* AMOUNT, NOT INSIDE IT. Kraken's resulting `balance` is
 * `previous + amount - fee`: in the row above the account paid 24.5000 for the trade and
 * 0.0490 in commission, and its GBP fell by 24.5490. `TransactionBase.amount` is the field
 * "the balance reconciles against", so for every kind except `withdrawal` the fee is folded
 * in — `amount - fee` — and both original strings stay in `raw`. `withdrawal` is the
 * exception because that variant has its own `fee`/`feeCurrency` pair, and the domain says
 * withdrawal fees are "charged separately from the amount"; folding there would report the
 * fee twice to anything that read both fields.
 *
 * `refid` IS NOT A BLOCKCHAIN TRANSACTION HASH. It is Kraken's internal reference — the
 * trade txid on a trade entry, the funding reference on a deposit — and putting it in
 * `txId` would give a trader a string that looks like an on-chain id and resolves to
 * nothing on any explorer. The real hash lives on `DepositStatus`/`WithdrawStatus`, which
 * this adapter does not call, so `txId` and `network` are honestly null.
 *
 * NOTHING IS EVER DROPPED FOR BEING UNRECOGNISED. Kraken's type list grows — NFTs, Earn,
 * custody transfers — and an unmapped type becomes `adjustment` carrying Kraken's own
 * wording, exactly as `core/types.ts` instructs, because "a movement missing from the
 * ledger is a balance that will not reconcile and no way to find out why". The only
 * exclusion in this file is the fill-derived one above.
 */

import type { Transaction, TransactionKind } from "../../../core/types.ts";
import { dataIntegrityError } from "../../../core/errors.ts";
import { isoFromSeconds, num, numOr0, str } from "../scalars.ts";
import { normaliseAsset } from "../symbols.ts";

/** A `Ledgers` entry. `aclass` is `currency` on everything this adapter reads. */
export interface KrakenLedgerEntry {
  refid?: string;
  time?: number;
  type?: string;
  subtype?: string;
  aclass?: string;
  asset?: string;
  amount?: string;
  fee?: string;
  balance?: string;
  [key: string]: unknown;
}

/**
 * The one exclusion: ledger types that are the money side of something already recorded.
 *
 * Exported so a test can assert the set rather than infer it, and so the reasoning is
 * reviewable in one place. Only `trade` is here. `spend` and `receive` — the two legs of
 * Kraken Instant Buy and Convert — are deliberately *not*: those conversions do not appear
 * in `TradesHistory` at all, which is a long-standing complaint from anyone exporting
 * Kraken data for tax, so excluding them would lose the movement entirely rather than
 * deduplicate it.
 */
export const FILL_DERIVED_LEDGER_TYPES: ReadonlySet<string> = new Set(["trade"]);

/**
 * Kraken's ledger `type` → `TransactionKind`.
 *
 * `rollover` is margin *borrowing cost* and lands on `interest`, which is what the domain
 * type describes it as. `staking`, `reward`, `dividend` and `earn` are yield received and
 * land there too: the sign of `amount` separates cost from income, and a trader wants
 * yield in its own bucket rather than lumped with the unclassifiable.
 *
 * `margin` and `settled` are NOT `realisedPnl`, and that is the second double-count trap
 * in this file. Realised P&L on a Kraken margin position is reported on the closing fill
 * as `trade-2.net`, which `map/executions.ts` already stores; these entries are the
 * collateral movements around it. `realisedPnl` also demands a `providerSymbol`, and a
 * ledger entry has an asset rather than a pair, so filing one would mean inventing a
 * market. Both become `adjustment` with Kraken's wording.
 *
 * The NFT types appear twice because Kraken's request filter spells them with underscores
 * (`nft_creator_fee`) while ledger rows come back without (`nftcreatorfee`). Listing both
 * costs two lines and removes a guess about which document is current.
 */
const KINDS: Readonly<Record<string, TransactionKind>> = {
  deposit: "deposit",
  withdrawal: "withdrawal",
  transfer: "transfer",
  custodytransfer: "transfer",
  rollover: "interest",
  staking: "interest",
  reward: "interest",
  dividend: "interest",
  earn: "interest",
  nftrebate: "rebate",
  nft_rebate: "rebate",
  nftcreatorfee: "fee",
  nft_creator_fee: "fee",
};

/**
 * `subtype` → the two ends of an internal transfer.
 *
 * Kraken names transfer subtypes by direction and destination in one word:
 * `spotfromfutures`, `spottostaking`, `stakingfromspot`, `futuresfromspot`. The `from`
 * form reads "into the first, out of the second"; the `to` form reads the other way. So
 * the direction is genuinely present in the string and is worth extracting — it is what
 * tells a trader whether their USDT left spot or arrived there.
 *
 * Neither keyword occurs inside any of the wallet names Kraken uses ("staking" has no
 * `to` in it, "from" has no `to` in it), so a plain first-occurrence split is safe. A
 * subtype in some future shape returns nulls rather than halves of a guess, and the
 * domain type documents nulls as meaning "the provider only says a transfer happened".
 */
export function transferAccounts(subtype: string | null): {
  from: string | null;
  to: string | null;
} {
  if (subtype !== null) {
    const fromAt = subtype.indexOf("from");
    if (fromAt > 0) {
      const into = subtype.slice(0, fromAt);
      const out = subtype.slice(fromAt + 4);
      if (into !== "" && out !== "") return { from: out, to: into };
    }
    const toAt = subtype.indexOf("to");
    if (toAt > 0) {
      const out = subtype.slice(0, toAt);
      const into = subtype.slice(toAt + 2);
      if (out !== "" && into !== "") return { from: out, to: into };
    }
  }
  return { from: null, to: null };
}

/**
 * Kraken's own wording for the movement, since it offers no prose.
 *
 * `TransactionBase.description` asks for `""` where a provider offers no sentence, but the
 * union's own instruction for `adjustment` is to carry "the provider's own wording", and
 * `type` plus `subtype` *is* Kraken's wording — the only wording it has. Rendering it for
 * every kind rather than only for adjustments means a row a trader queries always says
 * what Kraken called it, which is the difference between "adjustment: -0.05 BTC" and
 * "adjustment: nftcreatorfee".
 */
const describe = (type: string, subtype: string | null): string =>
  subtype === null ? type : `${type} (${subtype})`;

/**
 * One ledger entry → one `Transaction`, or `null` when the entry is a fill's money side.
 *
 * `id` is the map key, which is Kraken's ledger id (`L4UESK-KG3EQ-UFO4T5`) and the third
 * component of `CONFLICT_KEYS.transactions` alongside the kind.
 *
 * `asset` is Kraken's verbatim spelling — `ZGBP`, not `GBP`, and `USDT.F`, not `USDT` —
 * for the same reason `map/balances.ts` keeps it verbatim: the balance row is keyed on that
 * exact string, and a transaction that spelled the asset differently would not join to the
 * balance it is supposed to reconcile against. The normalised name rides along in `raw`.
 *
 * `status` is always `completed`. Kraken's ledger has no status field, and it does not need
 * one: an entry exists only once the movement has settled and changed the balance. A
 * pending deposit lives on `DepositStatus`, an endpoint this adapter does not call, so
 * reporting `unknown` here would cast doubt on rows that are certain.
 *
 * A missing `amount` throws rather than defaulting to zero. Zero is a meaningful ledger
 * amount, so a coerced one is indistinguishable from a real no-op movement, and a
 * reconciliation that silently balances is worse than one that visibly fails.
 */
export function toTransaction(id: string, entry: KrakenLedgerEntry): Transaction | null {
  const type = str(entry.type) ?? "";
  if (FILL_DERIVED_LEDGER_TYPES.has(type)) return null;
  const occurredAt = isoFromSeconds(entry.time);
  if (occurredAt === null) {
    throw dataIntegrityError(
      `Kraken ledger entry ${id} has no usable time (${String(entry.time)}), so it was not ` +
        `saved rather than being dated to the epoch.`,
      { providerId: "kraken", capability: "transactions" },
    );
  }
  const gross = num(entry.amount);
  if (gross === null) {
    throw dataIntegrityError(
      `Kraken ledger entry ${id} has no usable amount (${String(entry.amount)}), so it was ` +
        `not saved rather than being reconciled as a zero movement.`,
      { providerId: "kraken", capability: "transactions" },
    );
  }
  const kind = KINDS[type] ?? "adjustment";
  const subtype = str(entry.subtype);
  const asset = str(entry.asset) ?? "";
  const fee = numOr0(entry.fee);
  const base = {
    externalId: id,
    amount: kind === "withdrawal" ? gross : gross - fee,
    asset,
    occurredAt,
    status: "completed" as const,
    description: describe(type === "" ? "unknown" : type, subtype),
    raw: { id, ...entry, normalised_asset: asset === "" ? "" : normaliseAsset(asset) },
  };
  switch (kind) {
    case "deposit":
      return { ...base, kind, network: null, txId: null };
    case "withdrawal":
      return {
        ...base,
        kind,
        network: null,
        txId: null,
        fee: fee === 0 ? null : fee,
        feeCurrency: fee === 0 ? null : asset,
      };
    case "transfer": {
      const accounts = transferAccounts(subtype);
      return { ...base, kind, fromAccount: accounts.from, toAccount: accounts.to };
    }
    case "interest":
      return { ...base, kind, providerSymbol: null, symbol: null };
    case "fee":
      return { ...base, kind, providerSymbol: null, symbol: null };
    case "rebate":
      return { ...base, kind };
    default:
      return { ...base, kind: "adjustment" };
  }
}

/**
 * The whole `ledger` map → `Transaction[]`, oldest first.
 *
 * `trade` entries vanish here rather than being counted, so a page of 50 ledger rows from
 * an active trader can legitimately yield very few transactions. That is why the sync
 * engine's cursor for this capability must advance on the *requested window*, and on
 * `count`, rather than on the number of rows written — an empty result is not the end of
 * the history, it is a stretch of it that was all fills.
 */
export function toTransactions(ledger: Record<string, KrakenLedgerEntry>): Transaction[] {
  const rows: Transaction[] = [];
  for (const [id, entry] of Object.entries(ledger)) {
    if (!entry || typeof entry !== "object") continue;
    const transaction = toTransaction(id, entry);
    if (transaction !== null) rows.push(transaction);
  }
  return rows.sort((left, right) => left.occurredAt.localeCompare(right.occurredAt));
}
