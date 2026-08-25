/**
 * Accounts — the header, the balance, and the one honest answer about permissions.
 *
 * One payload feeds this file now, and that is the largest simplification in the whole
 * migration. MetaApi had two account shapes that disagreed with each other — a
 * provisioning row with a string login, a region and a deployment state, and a client-API
 * `account-information` with a numeric login and the balance — and this file existed partly
 * to reconcile them. `MT_ACCOUNT_INFO` has no such split: `account_info()` returns one
 * structure, the connector transcribes it once, and `ConnectorAccount` is that transcription.
 * So `normalisePlatform` and `mapProvisionedAccount` are gone rather than ported. There is
 * no second spelling of the platform to normalise and no provisioning row to map, and a
 * function that reconciles a disagreement that no longer exists is a function that will be
 * read as evidence the disagreement still does.
 *
 * WHAT `externalId` IS, AND WHY IT MATTERS MORE THAN IT LOOKS
 * The MT login, as a decimal string. Not a choice this file is free to make: the connector's
 * ingest path already wrote these rows, and `connector/ingest-map.ts:132-137` keys
 * `provider_accounts.external_id` on the login for the reason it gives there — the login is
 * the only identifier a terminal offers that survives a restart, a reinstall and a
 * broker-side password change. The adapter reads back what that path wrote, so the two must
 * agree on the key or every sync creates a second account row beside the connector's.
 *
 * This is also the field MetaApi forced the opposite decision on. There, `externalId` was
 * MetaApi's own `_id`, because `_id` addressed every client-API path and because two brokers
 * can issue the same login number. That second objection has not gone away — it is now
 * contained by `provider_accounts`' conflict key including `connection_id`, so two brokers'
 * identical logins are two rows under two connections rather than one collision.
 */

import type {
  AccountSnapshot,
  Balance,
  Environment,
  IsoInstant,
  KeyPermissions,
  ProviderAccount,
} from "../../../core/types.ts";
import type { ConnectorAccount } from "../payloads.ts";
import { num, numOr, text } from "../scalars.ts";

/* ------------------------------------------------------------------ */
/* ENUM_ACCOUNT_TRADE_MODE, widened here rather than at the source      */
/* ------------------------------------------------------------------ */

/**
 * `ACCOUNT_TRADE_MODE` as MQL5 numbers it.
 *
 * `tradeMode` is one of the six enum fields the connector forwards as a raw integer,
 * because it is outside the five enum tables the connector carries — it says so on every
 * batch containing one, in `RAW_ENUM_NOTE`. Widening it is therefore this side's job, and
 * doing it here rather than in the connector is the deliberate direction: the trade mode
 * decides which `Environment` a row lands in, that decision is a FortaFlow schema
 * commitment, and schema commitments stay on FortaFlow's servers where changing one is a
 * deploy rather than a request that every trader update software on their own machine.
 *
 * The numbering is `ENUM_ACCOUNT_TRADE_MODE` from the MQL5 reference and it has been stable
 * since MT5 shipped. It is not in the same category of risk as `ENUM_ORDER_TYPE_FILLING`,
 * where a later build inserted a value in the middle and displaced the ones after it — see
 * the note in `map/orders.ts`. The cross-check is below: a broker whose server name says
 * "Demo" while this table says live is a visible contradiction, and the table loses.
 */
const TRADE_MODE_DEMO = 0;
const TRADE_MODE_CONTEST = 1;
const TRADE_MODE_REAL = 2;

/**
 * Demo, contest and real, as FortaFlow's three environments.
 *
 * A contest account is a demo account with a leaderboard — no real money is at risk — so it
 * maps to `demo` rather than to `sandbox`. `sandbox` in this codebase means an exchange's
 * separate testnet host, which MetaTrader has no equivalent of.
 *
 * The server-name heuristic below is a fallback and not a preference. It survives from the
 * MetaApi version of this function, where the provisioning API served no trade mode at all
 * and the name was the only signal. It now runs only when the integer was absent or
 * unrecognised, which on a working connector is never — kept because the alternative for
 * that case is to label an account `live` on no evidence, and brokers do follow the
 * convention ("ICMarketsSC-Demo", "Pepperstone-Demo") even though it is a convention and
 * not a guarantee.
 *
 * `live` is the final fallback because `Environment` has no fourth "unknown" member and one
 * of the three wrong answers has to be chosen. It is the least bad: a demo account is far
 * more likely to be *named* demo than a live account is, so the heuristic above catches most
 * of the mislabels this default would otherwise cause, and a live account hidden in the demo
 * bucket is a trader who cannot find their own trading record.
 */
export function environmentOf(tradeMode: number | null, server?: string | null): Environment {
  if (tradeMode === TRADE_MODE_REAL) return "live";
  if (tradeMode === TRADE_MODE_DEMO || tradeMode === TRADE_MODE_CONTEST) return "demo";
  if (server && /demo|practice|trial/i.test(server)) return "demo";
  return "live";
}

/* ------------------------------------------------------------------ */
/* The account row                                                     */
/* ------------------------------------------------------------------ */

/**
 * A connector account snapshot as a FortaFlow account.
 *
 * The only account mapper there is now. It replaces both `mapProvisionedAccount` and
 * `accountFromInformation`, which existed as a pair because MetaApi's two payloads carried
 * different subsets of the same facts and the reconnect path had to work from whichever one
 * it could get. There is one payload now and one path.
 */
export function accountFromSnapshot(account: ConnectorAccount): ProviderAccount {
  const login = account.login === null ? "" : String(account.login);
  const server = text(account.server);
  const currency = text(account.currency).toUpperCase() || null;

  return {
    externalId: login,
    label: accountLabel(account.platform, login, server, text(account.name)),
    // A MetaTrader account is one undivided trading account: no wallets, no sub-accounts,
    // no spot-versus-futures split. `trading` is the segment for exactly that shape.
    segment: "trading",
    currency,
    // Everything on a MetaTrader account settles in the deposit currency — that is what
    // makes it a single-currency account — so `settleAsset` genuinely is a property of the
    // account here rather than of the instrument.
    settleAsset: currency,
    environment: environmentOf(account.tradeMode, server),
    login: login || null,
    server: server || null,
    raw: account,
  };
}

/** "MT5 5128834 (ICMarketsSC-Live)", falling back through what is actually known. */
function accountLabel(
  platform: string | null,
  login: string,
  server: string,
  name: string,
): string {
  // The connector stamps `platform` itself and only ever says `mt5`, so this is a label
  // detail rather than a branch on behaviour — nothing below reads it, and no code path in
  // this directory is selected by it.
  const prefix = (platform ?? "mt5").toUpperCase();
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
 * `unrealisedPnl` IS NOW READ RATHER THAN COMPUTED, AND THE OLD COMPUTATION WAS WRONG.
 * MetaApi published no floating-P&L field on the account, so this used to return
 * `equity - balance` and justified it as the definition of the two fields it did publish.
 * `account_info()` publishes `ACCOUNT_PROFIT`, which is the floating result across every
 * open position — the figure the subtraction was approximating — so it is read directly.
 *
 * That is not merely tidier. MT5's own identity is `equity = balance + credit + profit`, so
 * `equity - balance` is `credit + profit`, and on any account carrying a broker credit — a
 * deposit bonus, a promotional balance, an IB rebate held as credit — the old subtraction
 * reported the bonus as floating profit and kept reporting it while the account sat flat.
 * Reading `profit` removes a class of wrong answer rather than saving a subtraction.
 *
 * Null when the terminal did not publish it, and no fallback to the subtraction. Falling
 * back would reintroduce the credit error in exactly the case where there is least
 * information to notice it in, and `0` there would say "flat" about an account nobody read.
 */
export function mapAccountSnapshot(
  account: ConnectorAccount,
  observedAt: IsoInstant,
): AccountSnapshot {
  return {
    providerName: text(account.company),
    currency: text(account.currency).toUpperCase(),
    balance: num(account.balance),
    equity: num(account.equity),
    leverage: num(account.leverage),
    marginUsed: num(account.margin),
    marginFree: num(account.marginFree),
    unrealisedPnl: num(account.profit),
    observedAt,
    raw: account,
  };
}

/**
 * The single balance row a MetaTrader account has.
 *
 * MetaTrader is single-currency: there is one deposit currency and every figure on the
 * account is denominated in it. So this returns one row, or none when the terminal did not
 * name the currency — a `Balance` with `asset: ""` would be a row that can never be matched
 * to anything.
 *
 * `total` is `balance` and `free + locked` is `equity`, so the two deliberately do not add
 * up. That is exactly the case `core/types.ts` warns about when it says `total` is read and
 * not computed: `marginFree` is derived from equity, so a "total" computed as `free + locked`
 * would include floating profit and disagree with the balance the trader sees on their own
 * terminal.
 */
export function mapBalances(account: ConnectorAccount): Balance[] {
  const asset = text(account.currency).toUpperCase();
  if (!asset) return [];

  return [
    {
      asset,
      free: numOr(account.marginFree, 0),
      locked: numOr(account.margin, 0),
      total: numOr(account.balance, 0),
      raw: account,
    },
  ];
}

/* ------------------------------------------------------------------ */
/* Permissions — the part that must not be dressed up                  */
/* ------------------------------------------------------------------ */

/**
 * What can actually be done, stated without flattery.
 *
 * THE QUESTION THIS FUNCTION USED TO ANSWER NO LONGER EXISTS.
 * It used to reconcile two credentials. A single account-wide `METAAPI_TOKEN` authorised
 * every call FortaFlow made and had no scopes of any kind, so it could `POST .../trade` on
 * every account under the subscription whether we wanted that or not; and the trader's own
 * MT password was the one narrowable thing, because MetaTrader issues a master password and
 * a read-only investor password and MetaApi reported which had been used through
 * `investorMode`. Both are gone. There is no vendor token, because there is no vendor. There
 * is no forwarded password, because the trader logs into their own terminal themselves and
 * the connector reads the session that login already opened.
 *
 * WHAT IS OBSERVABLE INSTEAD, AND WHAT IT IS NOT
 * Two flags on `account_info()`: `ACCOUNT_TRADE_ALLOWED` and `ACCOUNT_TRADE_EXPERT`. They
 * are facts about the terminal session the connector attached to, on the trader's machine.
 * They are emphatically not facts about FortaFlow's own reach, and the difference is the
 * whole subtlety here — FortaFlow does not hold that session and has no channel to it. The
 * connector talks to FortaFlow; FortaFlow never talks back. `descriptor.ts` keeps
 * `permissionIntrospection` off for exactly this reason and lets `introspected` carry the
 * runtime truth, and the session can change its answer the next time the trader logs in.
 *
 * `trade` therefore reports what the broker permits on that session, three-stated. It is
 * NOT reported as `false` on the grounds that FortaFlow cannot trade, tempting as that is:
 * `withdraw` and `transfer` below are `false` because the mechanism does not exist at all,
 * whereas a terminal the trader is logged into genuinely can place an order and what stops
 * it is our own allowlist plus a test. `docs/integrations/metatrader.md:118-120` calls that
 * "our code policing our code", and a `false` here would launder that code policy into a
 * broker-side refusal. `descriptor.ts` says as much to the trader in plain words.
 *
 * ================= UNVERIFIED, AND STATED AS SUCH =================
 * The exact semantics of `ACCOUNT_TRADE_ALLOWED` have not been confirmed against a real
 * terminal. The reading implemented here — "the broker permits trading on this account in
 * this session" — is the most defensible one available from the MQL5 reference's one-line
 * description, and it is an inference, not a checked fact. Specifically unknown:
 *
 *   - whether it goes false on a session opened with an investor password. It plausibly
 *     should, since that password is defined as read-only, and if it does then a `false`
 *     here is a much stronger read-only guarantee than anything else in this file. Nobody
 *     has logged in with one and looked.
 *   - whether it reflects a durable broker setting or a transient condition. An account in
 *     close-only mode, a market outside its session, and a server in maintenance are three
 *     different things that could each plausibly clear it, and only the first is a
 *     permission. If any of the others do, this flag will flap and `trade` will flap with it.
 *   - whether `ACCOUNT_TRADE_EXPERT` can be true while `ACCOUNT_TRADE_ALLOWED` is false.
 *     If the two are independent settings that combine, an inference from one to the other
 *     is invalid, which is why none is made below.
 *
 * WHAT WOULD SETTLE IT: reading both flags from three terminals — one logged in with a
 * master password, one with an investor password, and one on an account the broker has set
 * to close-only — and recording the six values. That is an afternoon with a demo account
 * from any broker that issues investor passwords, and until someone does it this comment
 * stays as it is. Do not delete it and do not soften it to "confirmed".
 * ==================================================================
 */
export function mapPermissions(account: ConnectorAccount | null): KeyPermissions {
  return {
    // Proven by the snapshot existing at all: something read this account's terminal and
    // the row reached the database.
    read: account !== null,
    /**
     * `ACCOUNT_TRADE_ALLOWED`, passed through with its three states intact.
     *
     * `null` is not `false` — `docs/integrations/security.md:62-63`. "We cannot tell" is
     * honest and "no trading permission" when nobody was asked is not, and the UI must not
     * render them alike. The MetaApi version of this line had the same shape for the same
     * reason: `trade: investor === undefined ? null : !investor`, where reporting `false`
     * from an unread field would have told a trader their master password was safely
     * read-only. The field being read has changed; the discipline has not.
     *
     * No inference from `tradeExpert`. It would reduce the number of nulls and it is not
     * sound: see the third unknown above.
     */
    trade: account === null ? null : account.tradeAllowed,
    /**
     * False, and this one is a fact rather than a hope: a MetaTrader terminal cannot
     * initiate a withdrawal at all — that is done on the broker's own portal — so the
     * connector's 18-function allowlist could not contain such a call even if someone
     * wanted it to. There is no capability here to be granted or refused.
     */
    withdraw: false,
    /** Same reasoning: MetaTrader has no internal transfer between accounts. */
    transfer: false,
    /**
     * Empty because MetaTrader has no scope strings to record. The two boolean flags above
     * are not scopes and listing them here as if they were would put invented vocabulary in
     * an audit trail; an audit trail with an invented scope name in it is worse than an
     * empty one.
     */
    scopes: [],
    /**
     * True only when the terminal actually reported the flag. This is what stops the UI
     * rendering "no trading permission" over an account where nobody could check — a
     * terminal that is running but signed out publishes no account information at all.
     */
    introspected: account !== null && account.tradeAllowed !== null,
  };
}

/**
 * The sentences a trader should read before trusting this connection.
 *
 * Separate from `mapPermissions` because they are prose for a human and it is data for a
 * machine, and because a warning is not a failure: none of these blocks a connection. The
 * one that would block it — a credential that can withdraw — cannot arise here.
 */
export function permissionWarnings(account: ConnectorAccount | null): string[] {
  const warnings: string[] = [];
  if (account === null) return warnings;

  if (account.tradeAllowed === true) {
    // The honest version of the old master-password warning. There is no longer a password
    // to swap for a safer one, so this says what actually protects the account instead of
    // recommending an action the trader can no longer take.
    warnings.push(
      "The MetaTrader terminal on your computer is logged in with full trading rights, " +
        "because that is what you use to trade. FortaFlow only ever reads it: the " +
        "connector calls a fixed list of read-only terminal functions, the order-placing " +
        "one is not on that list, and FortaFlow has no way to send the connector an " +
        "instruction because the connector reports in to FortaFlow and never the other " +
        "way round.",
    );
  }

  if (account.tradeAllowed === false) {
    warnings.push(
      "Your broker currently reports trading as disabled on this account. History and " +
        "balances still sync; this is the broker's setting, not FortaFlow's.",
    );
  }

  if (account.tradeAllowed === null) {
    warnings.push(
      "Your terminal did not report whether trading is enabled on this account, so " +
        "FortaFlow cannot show you that setting. It does not affect what FortaFlow reads.",
    );
  }

  return warnings;
}
