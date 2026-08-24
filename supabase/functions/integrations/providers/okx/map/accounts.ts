/**
 * `GET /api/v5/account/config` → the one account this key can see, and what it may do.
 *
 * ONE KEY SEES ONE ACCOUNT, WHICH IS THE THING TO GET RIGHT
 * OKX is not Binance and it is not Coinbase. There is no spot wallet and futures wallet
 * to enumerate, no portfolio list, no sub-account fan-out: an OKX API key belongs to
 * exactly one `uid` and reads exactly that account. The Unified Trading Account holds
 * spot, margin, swaps and futures together under that one uid, and `/account/balance`
 * returns one row for the whole thing. So `toProviderAccounts` returns a single-element
 * array, and it does so on purpose rather than as a stub.
 *
 * Modelling OKX's *funding* wallet as a second account was the alternative and it is
 * rejected: this adapter never reads `/asset/balances`, so a funding account would be an
 * account row that every capability returns nothing for — an empty card on the dashboard
 * with no explanation. Deposits and withdrawals, which are funding-account movements,
 * are reported against the trading account instead, because that is the account the
 * trader connected.
 *
 * `externalId` IS THE `uid` AND MUST STAY THAT WAY. It is half of the upsert key on
 * `provider_accounts`, so a different value for the same OKX account would create a
 * duplicate and split the trader's history in two. `uid` is the only field OKX returns
 * here that is documented as stable — the label is whatever the trader typed when
 * creating the key and can be edited at any time.
 */

import type { Capability } from "../../../core/capabilities.ts";
import type { Environment, KeyPermissions, ProviderAccount } from "../../../core/types.ts";
import type { OkxAccountConfig } from "../payloads.ts";
import { text } from "./scalars.ts";

/** OKX's `acctLv`, spelled out for the account label. */
const ACCOUNT_LEVELS: Record<string, string> = {
  "1": "Spot",
  "2": "Futures",
  "3": "Multi-currency margin",
  "4": "Portfolio margin",
};

/**
 * The permission strings OKX puts in `perm`, and the one this adapter wants.
 *
 * `read_only` is the only one FortaFlow needs. `trade` and `withdraw` are rights the
 * trader granted for no benefit here, and `verify()` says so — see `adapter.ts`.
 */
export const READ_PERMISSION = "read_only";
export const TRADE_PERMISSION = "trade";
export const WITHDRAW_PERMISSION = "withdraw";

/** `"read_only,trade"` → `["read_only", "trade"]`, lower-cased and blank-free. */
export function parsePermissions(perm: string | undefined): string[] {
  return text(perm)
    .split(",")
    .map((scope) => scope.trim().toLowerCase())
    .filter((scope) => scope.length > 0);
}

/**
 * `perm` as `KeyPermissions`.
 *
 * `transfer` is null and not false. OKX's permission model has three levels and no
 * separate transfer right — an internal transfer is authorised by `withdraw` — so
 * claiming the key cannot transfer would be asserting something OKX never said.
 * `core/types.ts` is explicit that null means "the provider does not expose the flag",
 * and the UI renders the two differently.
 *
 * `read` is true when `read_only` appears *or* when the list is empty but the call
 * succeeded: reaching `/account/config` at all required a working key, and OKX has
 * historically returned `perm` as `"read_only,trade"` for a trade-enabled key and
 * occasionally as an empty string on sub-account keys.
 */
export function toKeyPermissions(config: OkxAccountConfig): KeyPermissions {
  const scopes = parsePermissions(config.perm);
  return {
    read: scopes.length === 0 || scopes.includes(READ_PERMISSION),
    trade: scopes.length === 0 ? null : scopes.includes(TRADE_PERMISSION),
    withdraw: scopes.length === 0 ? null : scopes.includes(WITHDRAW_PERMISSION),
    transfer: null,
    scopes,
    introspected: scopes.length > 0,
  };
}

/** True when this key belongs to a sub-account rather than to the main account. */
export const isSubAccount = (config: OkxAccountConfig): boolean => {
  const uid = text(config.uid);
  const mainUid = text(config.mainUid);
  return uid !== "" && mainUid !== "" && uid !== mainUid;
};

/**
 * The trader-facing label.
 *
 * The account level is included because it changes what the account can even hold — a
 * level 1 account has no positions at all — and a trader looking at an empty positions
 * card deserves to see why on the account it belongs to. The key's own `label` is not
 * used: it is editable at OKX, and a label that changes under a stable id makes two
 * screens disagree about the same account.
 */
function labelFor(config: OkxAccountConfig): string {
  const level = ACCOUNT_LEVELS[text(config.acctLv)];
  const scope = isSubAccount(config) ? "sub-account" : "account";
  const uid = text(config.uid);
  return level ? `OKX ${level} ${scope} ${uid}`.trim() : `OKX ${scope} ${uid}`.trim();
}

/**
 * Which capabilities are meaningful for this account level.
 *
 * `acctLv: "1"` is Simple mode — spot and options buying only, with no positions and no
 * funding payments. Declaring the descriptor's full set for it would have the engine
 * schedule a positions sync that can only ever return nothing, and an empty result is
 * indistinguishable from a failed one on a dashboard. Absent for every other level,
 * which `core/types.ts` reads as "everything the descriptor declares".
 */
function capabilitiesFor(config: OkxAccountConfig): Capability[] | undefined {
  if (text(config.acctLv) !== "1") return undefined;
  return [
    "spot",
    "orders",
    "openOrders",
    "executions",
    "balances",
    "instruments",
    "transactions",
    "deposits",
    "withdrawals",
    "historicalBackfill",
    "incrementalSync",
    "serverTime",
    "permissionIntrospection",
  ];
}

/**
 * The single account behind this credential.
 *
 * Returns `[]` rather than a synthesised row when `uid` is missing, because an account
 * row keyed on a guessed id is a row that will duplicate the moment OKX starts sending
 * the field again. `verify()` turns the empty list into a sentence for the trader.
 */
export function toProviderAccounts(
  config: OkxAccountConfig | undefined,
  environment: Environment,
): ProviderAccount[] {
  if (!config) return [];
  const uid = text(config.uid);
  if (!uid) return [];

  const capabilities = capabilitiesFor(config);
  return [
    {
      externalId: uid,
      label: labelFor(config),
      // The Unified Trading Account is one account across spot and derivatives, which is
      // what `trading` means in `AccountSegment` — `spot` would be a lie about an
      // account that can hold perpetuals.
      segment: "trading",
      // OKX reports no single account currency: a unified account holds every asset it
      // has a balance in, and `totalEq` is valued in USD without the account being
      // denominated in it.
      currency: null,
      // Settlement is a property of the instrument on OKX, not of the account: the same
      // account holds USDT-settled and BTC-settled contracts side by side.
      settleAsset: null,
      environment,
      // `login` is a broker concept. The uid is already `externalId` and repeating it
      // here would put the same value in two columns that are allowed to differ.
      login: null,
      server: null,
      ...(capabilities ? { capabilities } : {}),
      raw: config,
    },
  ];
}
