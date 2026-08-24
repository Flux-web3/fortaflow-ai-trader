/**
 * Accounts — the header, the balance, and the one honest answer about permissions.
 *
 * Three MetaApi payloads feed this file and they disagree with each other in small
 * ways that matter. The provisioning API's account row says `version: 4`, has `login`
 * as a string and knows the region and deployment state. The client API's
 * `account-information` says `platform: "mt4"`, has `login` as a number and knows the
 * balance. `normalisePlatform()` and the stringified login exist because those
 * disagreements are MetaApi's, not ours, and every consumer downstream needs one shape.
 */

import type {
  AccountSnapshot,
  Balance,
  Environment,
  IsoInstant,
  KeyPermissions,
  ProviderAccount,
} from "../../../core/types.ts";
import type {
  MetaApiAccountInformation,
  MetaApiProvisionedAccount,
  MetaTraderPlatform,
} from "../payloads.ts";
import { num, numOr, text } from "../scalars.ts";

/**
 * One platform value out of MetaApi's two spellings of it.
 *
 * The provisioning API says `version: 4 | 5` and the client API says
 * `platform: "mt4" | "mt5"`. Both are accepted and MT5 is the default, because a
 * missing platform on a modern retail account is far more likely to be MT5 and because
 * the MT4-specific behaviour in this adapter is all *fallback* behaviour — guessing MT5
 * and being wrong costs a fallback that would have helped, while guessing MT4 and being
 * wrong applies compatibility shims to a platform that does not need them.
 */
export function normalisePlatform(input: {
  platform?: string;
  version?: number | string;
}): MetaTraderPlatform {
  if (input.platform === "mt4") return "mt4";
  if (input.platform === "mt5") return "mt5";
  const version = num(input.version);
  if (version === 4) return "mt4";
  return "mt5";
}

/**
 * Demo, contest and real, as FortaFlow's three environments.
 *
 * A contest account is a demo account with a leaderboard — no real money is at risk —
 * so it maps to `demo` rather than to `sandbox`. `sandbox` in this codebase means an
 * exchange's separate testnet host, which MetaTrader has no equivalent of.
 */
export function environmentOf(tradeMode: string | undefined, server?: string): Environment {
  if (tradeMode === "ACCOUNT_TRADE_MODE_REAL") return "live";
  if (tradeMode === "ACCOUNT_TRADE_MODE_DEMO") return "demo";
  if (tradeMode === "ACCOUNT_TRADE_MODE_CONTEST") return "demo";
  // No trade mode reported — the provisioning API does not serve one. The server name
  // is the only other signal and brokers do follow the convention ("ICMarketsSC-Demo",
  // "Pepperstone-Demo"), but it is a convention and not a guarantee, so this is a
  // heuristic that `account-information` overrides the moment the account is readable.
  if (server && /demo|practice|trial/i.test(server)) return "demo";
  return "live";
}

/**
 * A provisioning-API account row as a FortaFlow account.
 *
 * `externalId` is MetaApi's `_id` and not the MT login, because `_id` is what every
 * client-API path is addressed to. Using the login would mean holding a lookup table
 * from login to id and re-resolving it on every sync — and two brokers can issue the
 * same login number, so it is not even unique.
 */
export function mapProvisionedAccount(account: MetaApiProvisionedAccount): ProviderAccount {
  const platform = normalisePlatform(account);
  const login = text(account.login) || (num(account.login) !== null ? String(account.login) : "");
  const server = text(account.server);
  const currency = text(account.baseCurrency).toUpperCase() || null;

  return {
    externalId: account._id ?? "",
    label: accountLabel(platform, login, server, text(account.name)),
    // A MetaTrader account is one undivided trading account: no wallets, no
    // sub-accounts, no spot-versus-futures split. `trading` is the segment for exactly
    // that shape.
    segment: "trading",
    currency,
    // Everything on a MetaTrader account settles in the deposit currency — that is
    // what makes it a single-currency account — so `settleAsset` genuinely is a
    // property of the account here rather than of the instrument.
    settleAsset: currency,
    environment: environmentOf(undefined, server),
    login: login || null,
    server: server || null,
    raw: account,
  };
}

/** The same shape derived from `account-information`, for the reconnect path. */
export function accountFromInformation(
  accountId: string,
  info: MetaApiAccountInformation,
): ProviderAccount {
  const platform = normalisePlatform(info);
  const login = info.login === undefined ? "" : String(info.login);
  const server = text(info.server);
  const currency = text(info.currency).toUpperCase() || null;

  return {
    externalId: accountId,
    label: accountLabel(platform, login, server, text(info.name)),
    segment: "trading",
    currency,
    settleAsset: currency,
    environment: environmentOf(info.type, server),
    login: login || null,
    server: server || null,
    raw: info,
  };
}

/** "MT5 5128834 (ICMarketsSC-Live)", falling back through what is actually known. */
function accountLabel(
  platform: MetaTraderPlatform,
  login: string,
  server: string,
  name: string,
): string {
  const prefix = platform.toUpperCase();
  if (login && server) return `${prefix} ${login} (${server})`;
  if (login) return `${prefix} ${login}`;
  if (name) return `${prefix} ${name}`;
  return prefix;
}

/* ------------------------------------------------------------------ */
/* The snapshot and the balance                                        */
/* ------------------------------------------------------------------ */

/**
 * The account header, for the card that shows it.
 *
 * `unrealisedPnl` is computed as `equity - balance` rather than read, because MetaApi
 * publishes no floating-P&L field on the account and that subtraction is the definition
 * of the two fields it does publish: balance is the closed ledger, equity is the
 * liquidation value. It is computed only when both are present — an account MetaApi has
 * connected but not yet synchronised reports neither, and `0` there would say "flat"
 * about an account nobody has read.
 */
export function mapAccountSnapshot(
  info: MetaApiAccountInformation,
  observedAt: IsoInstant,
): AccountSnapshot {
  const balance = num(info.balance);
  const equity = num(info.equity);

  return {
    providerName: text(info.broker),
    currency: text(info.currency).toUpperCase(),
    balance,
    equity,
    leverage: num(info.leverage),
    marginUsed: num(info.margin),
    marginFree: num(info.freeMargin),
    unrealisedPnl: balance !== null && equity !== null ? equity - balance : null,
    observedAt,
    raw: info,
  };
}

/**
 * The single balance row a MetaTrader account has.
 *
 * MetaTrader is single-currency: there is one deposit currency and every figure on the
 * account is denominated in it. So this returns one row, or none when MetaApi did not
 * name the currency — a `Balance` with `asset: ""` would be a row that can never be
 * matched to anything.
 *
 * `total` is `balance` and `free + locked` is `equity`, so the two deliberately do not
 * add up. That is exactly the case `core/types.ts` warns about when it says `total` is
 * read and not computed: `freeMargin` is derived from equity, so a "total" computed as
 * `free + locked` would include floating profit and disagree with the balance the
 * trader sees on their own terminal.
 */
export function mapBalances(info: MetaApiAccountInformation): Balance[] {
  const asset = text(info.currency).toUpperCase();
  if (!asset) return [];

  return [
    {
      asset,
      free: numOr(info.freeMargin, 0),
      locked: numOr(info.margin, 0),
      total: numOr(info.balance, 0),
      raw: info,
    },
  ];
}

/* ------------------------------------------------------------------ */
/* Permissions — the part that must not be dressed up                  */
/* ------------------------------------------------------------------ */

/**
 * What the credential is actually allowed to do, stated without flattery.
 *
 * There are two credentials in play and conflating them is the mistake this function
 * exists to prevent.
 *
 * THE METAAPI TOKEN is one account-wide bearer token for the whole FortaFlow
 * subscription. MetaApi publishes no scopes, no roles, no per-account tokens and no
 * read-only variant — checked against docs/client/restApi/auth and
 * docs/provisioning/auth, both of which describe a single `auth-token` header and
 * nothing else. That token can call `POST .../trade` on every MetaTrader account under
 * the subscription. FortaFlow never does, and `tests/architecture/testability.test.ts`
 * greps this tree to prove no mutating call exists — but the *capability* is real and
 * cannot be narrowed, which is the entire reason the token lives on the Edge Function
 * as `METAAPI_TOKEN`, is never returned to a browser, and is never logged.
 *
 * THE TRADER'S MT PASSWORD is the one credential that *can* be narrowed. MetaTrader
 * issues two passwords per account: a master password, and an investor password that
 * grants read-only terminal access. MetaApi accepts either when an account is
 * provisioned — "the password can be either investor password for read-only access or
 * master password to enable trading features" — and reports which was used through
 * `investorMode` on account information. So the correct advice to a FortaFlow user is
 * to hand over the investor password, and that advice belongs in the connect form's
 * help text, which is where the descriptor puts it.
 *
 * `investorMode` is documented as supported on MetaApi's g2 infrastructure only, so
 * `undefined` is a third state and not a synonym for false. Reporting `trade: false`
 * from an unread field would tell a trader their master password was safely read-only.
 */
export function mapPermissions(info: MetaApiAccountInformation | null): KeyPermissions {
  const investor = info?.investorMode;

  return {
    // Proven by the call that produced `info` having succeeded at all.
    read: info !== null,
    /**
     * The investor password is the only thing that makes this answerable. True when a
     * master password was used, false when an investor password was, null when MetaApi
     * did not report — which is the g1 case and the not-yet-deployed case.
     */
    trade: investor === undefined ? null : !investor,
    /**
     * False, and this one is a fact rather than a hope: MetaApi's API has no endpoint
     * that moves money off a broker account, and a MetaTrader terminal cannot initiate
     * a withdrawal at all — that is done on the broker's own portal. There is no
     * capability here to be granted or refused.
     */
    withdraw: false,
    /** Same reasoning: MetaTrader has no internal transfer between accounts. */
    transfer: false,
    /**
     * Empty because MetaApi has no scope strings to record. An audit trail with an
     * invented scope name in it is worse than an empty one.
     */
    scopes: [],
    /**
     * True only when `investorMode` was actually reported. This flag is what stops the
     * UI rendering "no trading permission" over an account where nobody could check.
     */
    introspected: investor !== undefined,
  };
}

/**
 * The sentences a trader should read before trusting this connection.
 *
 * Separate from `mapPermissions` because they are prose for a human and it is data for
 * a machine, and because a warning is not a failure: none of these blocks a connection.
 * The one that would block it — a credential that can withdraw — cannot arise here.
 */
export function permissionWarnings(info: MetaApiAccountInformation | null): string[] {
  const warnings: string[] = [];

  if (info?.investorMode === false) {
    warnings.push(
      "This account was connected with its master password, which can place trades. " +
        "FortaFlow only ever reads. If your broker offers an investor (read-only) " +
        "password, reconnect with that instead.",
    );
  }

  if (info !== null && info.investorMode === undefined) {
    warnings.push(
      "MetaApi did not report whether a read-only investor password was used for this " +
        "account, so FortaFlow cannot confirm it. The connection is read-only either way.",
    );
  }

  if (info?.tradeAllowed === false) {
    warnings.push(
      "The broker currently reports trading as disabled on this account. History and " +
        "balances still sync; this is the broker's setting, not FortaFlow's.",
    );
  }

  return warnings;
}
