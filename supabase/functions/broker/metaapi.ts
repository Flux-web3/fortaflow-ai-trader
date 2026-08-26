/**
 * MetaTrader 4 and 5, via MetaApi (metaapi.cloud).
 *
 * WHY A BRIDGE AT ALL
 * MT4 and MT5 have no public retail HTTP API. They are Windows desktop terminals
 * that speak a proprietary binary protocol to the broker's server, and the only
 * sanctioned ways in are a DLL that runs inside the terminal or MetaQuotes' own
 * manager API, which brokers licence and individuals do not get. So there is no
 * URL a browser — or an Edge Function — can call to read someone's MT account.
 *
 * MetaApi runs those terminals as a service and puts a REST API in front of them.
 * That is the whole reason it is here. The alternatives were a Windows VPS running
 * MT5 with an expert advisor pushing data out (free, but the trader has to keep a
 * machine on) and importing an exported statement by hand (free, but not synced).
 * MetaApi is the only one of the three that satisfies "pulled, synced and
 * recorded" without asking the trader to run infrastructure.
 *
 * WHAT WE HAND OVER, AND WHAT WE KEEP
 * The trader's login, password and server go to MetaApi once, at connect time,
 * and are never stored here — see the note on broker_credentials in migration
 * 0006. What comes back is an account id, and every later request is that id plus
 * this server's MetaApi token.
 *
 * READ-ONLY, AND WHAT ACTUALLY ENFORCES THAT
 * This integration exists to read: closed trades, and the balance/equity figures
 * that go with them. It does not place, modify or close orders, and no function
 * below calls MetaApi's trade endpoint — that is the whole of the guarantee this
 * file can make on its own, and on its own it is only a promise in a comment.
 *
 * MetaApi cannot back it up. Checked on 2026-08-21, both docs/client/restApi/auth
 * and docs/provisioning/auth describe a single account-wide `auth-token` and
 * nothing else: no scopes, no roles, no read-only variant. So METAAPI_TOKEN can
 * trade every account under the subscription whether we call that endpoint or not,
 * which is why it is a function secret that no browser ever sees.
 *
 * The thing that does enforce it is the *investor* password, which is why the UI
 * asks for that one and says so. A broker issues it as a read-only credential and
 * its own server refuses orders placed with it — so trading stays impossible even
 * with a full-access token, and that refusal comes from the broker rather than
 * from us. Being unable to narrow the token is the reason this matters.
 *
 * Endpoints verified against metaapi.cloud/docs on 2026-08-21.
 */

import {
  type AccountSnapshot,
  BrokerError,
  type NormalisedTrade,
  requireEnv,
  toNumber,
} from "./shared.ts";

const PROVISIONING = "https://mt-provisioning-api-v1.agiliumtrade.agiliumtrade.ai";

/**
 * The client API is regional and there is no global alias — the host carries the
 * region, and calling the wrong one answers 404 for an account that exists. The
 * region a new account is deployed to is chosen by MetaApi unless asked for, so
 * this is set once, as a secret, and used for both provisioning and reading.
 */
const clientHost = () => `https://mt-client-api-v1.${region()}.agiliumtrade.ai`;
const region = () => Deno.env.get("METAAPI_REGION") ?? "new-york";

const token = () => requireEnv("METAAPI_TOKEN");

/** A fresh 32-character id per provisioning call, as the API requires. */
function transactionId(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)))
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

async function call(
  host: string,
  path: string,
  init: RequestInit & { transaction?: boolean } = {},
): Promise<{ status: number; body: unknown }> {
  const headers: Record<string, string> = {
    "auth-token": token(),
    Accept: "application/json",
  };
  if (init.body) headers["Content-Type"] = "application/json";
  if (init.transaction) headers["transaction-id"] = transactionId();

  const response = await fetch(`${host}${path}`, { ...init, headers });
  const text = await response.text();
  let body: unknown = null;
  if (text) {
    try {
      body = JSON.parse(text);
    } catch {
      body = text;
    }
  }
  return { status: response.status, body };
}

/** MetaApi's error bodies carry a `message`; fall back to the raw text. */
function messageFrom(body: unknown, fallback: string): string {
  if (typeof body === "string" && body) return body;
  const message = (body as { message?: unknown } | null)?.message;
  return typeof message === "string" && message ? message : fallback;
}

/**
 * The machine-readable code MetaApi put on an error, whichever shape it used.
 *
 * Not `body.id`, which is what this used to read: that field is documented as an integer
 * error *class* id, so stringifying it produced "3" and matched none of the codes it was
 * compared against. Every entry in the translation table below was therefore unreachable,
 * which is how a trader came to be shown ".dat file for server RoboForex-DemoPro not
 * found, please check the server name or use a provisioning profile instead" verbatim.
 *
 * The codes live on `details`, which MetaApi sends as a bare string for some errors and
 * as an object with `code` for others — the validation errors that carry
 * `serversByBrokers` alongside it use the object form. Both are read here so the table
 * works whichever arrives.
 */
function errorCode(body: unknown): string {
  const details = (body as { details?: unknown } | null)?.details;
  if (typeof details === "string") return details;
  const code = (details as { code?: unknown } | null)?.code;
  return typeof code === "string" ? code : "";
}

/**
 * Registers an account the trader already has, and returns MetaApi's id for it.
 *
 * "Account" is MetaApi's word for a stored connection to a trading account, and
 * POSTing to /accounts creates one of those — not a trading account. Nothing here
 * opens anything with a broker: the login, password and server this is given have
 * to identify an account that already exists, and the call fails with E_AUTH or
 * E_SRV_NOT_FOUND if they do not. Signing traders up with brokers is not something
 * this app does.
 *
 * @throws BrokerError with retryable=true on 202, which is not a failure: MetaApi
 *   answers it while it works out the broker's own settings, and asks for a retry
 *   in about a minute. The caller surfaces that as "still connecting" rather than
 *   as an error, because retrying is the correct next step and the trader has
 *   nothing to fix.
 */
export async function provisionAccount(input: {
  platform: "mt4" | "mt5";
  login: string;
  password: string;
  server: string;
  name: string;
}): Promise<string> {
  const { status, body } = await call(PROVISIONING, "/users/current/accounts", {
    method: "POST",
    transaction: true,
    body: JSON.stringify({
      name: input.name,
      login: input.login,
      password: input.password,
      server: input.server,
      platform: input.platform,
      // 0 because nothing here places orders. A magic number tags trades opened
      // through the API so they can be told apart from the trader's own, and there
      // are none to tag.
      magic: 0,
      region: region(),
      // Sent together deliberately, because both MetaApi defaults are wrong here.
      //
      // `reliability` defaults to "high", and raising reliability is one of MetaApi's
      // paid options — so a request that says nothing is a request to be billed. That is
      // what production hit: a valid MT5 server, correctly resolved, refused with "To
      // allow high reliability please top up your account".
      //
      // "regular" is the honest setting for this workload rather than merely the cheaper
      // one. High reliability buys redundant nodes so an order still reaches the broker
      // if one fails, and nothing here places an order — see `magic: 0` above. There is
      // nothing for that redundancy to protect.
      //
      // The coupling is why `type` appears too: "regular" is documented as not offered on
      // `cloud-g2`, and `cloud-g2` is the default. Opting out of the paid tier means
      // naming `cloud-g1` as well. Leave these two alone unless you are changing both.
      type: "cloud-g1",
      reliability: "regular",
    }),
  });

  if (status === 202) {
    // The retry this asks for would create a second copy of the account if the
    // first POST did land, so point the caller at the existing one when it has
    // appeared. Only when it has not is this genuinely "come back later".
    const existing = await findAccount(input.login, input.server);
    if (existing) return existing;
    throw new BrokerError(
      "Your broker's settings are still being detected. This takes about a minute the first time anyone connects to this server — press Connect again shortly.",
      { retryable: true },
    );
  }

  if (status === 201 || status === 200) {
    const id = (body as { id?: unknown } | null)?.id;
    if (typeof id !== "string") {
      throw new BrokerError("MetaApi accepted the account but did not return an id.");
    }
    return id;
  }

  // The documented failure codes are worth translating: each one is a different
  // thing for the trader to go and change, and "400 Bad Request" is none of them.
  const raw = messageFrom(body, `MetaApi answered ${status}.`);
  const code = errorCode(body);
  const explained: Record<string, string> = {
    // E_SRV_NOT_FOUND is deliberately absent. It is the one code whose raw sentence is
    // worth more than a translation of it: MetaApi fuzzy-searches its registry on a miss
    // and names the servers it does hold for the broker, and that list is the only
    // server data in the system that comes from the provider rather than from us.
    // Replacing the sentence would drop it. `describeBrokerFailure` in the client parses
    // the list out, rewrites the wording, and never lets ".dat" or "provisioning profile"
    // reach a trader — so the useful half survives and the internal half does not.
    E_AUTH:
      "The broker rejected that login and password. If you are using your investor (read-only) password, check it has not been reset — changing the master password clears it.",
    E_SERVER_TIMEZONE:
      "This broker's server timezone could not be determined, so the connection could not be completed.",
    ERR_OTP_REQUIRED:
      "This account has two-factor authentication switched on, which a connection like this cannot answer. A separate investor password without 2FA is the usual way round it.",
    E_PASSWORD_CHANGE_REQUIRED:
      "The broker is demanding a password change before it will allow a login. Sign in with MetaTrader once, set a new password, then reconnect.",
    E_TRADING_ACCOUNT_DISABLED:
      "The broker reports this account as disabled, so there is nothing to connect to.",
  };
  throw new BrokerError(explained[code] ?? raw);
}

/**
 * The id MetaApi already holds for this login and server, if any.
 *
 * Needed because provisioning is not idempotent and answers 202 without an id
 * while it detects the broker's settings. Without this, the retry that 202 asks
 * for would POST the same account a second time and the trader would be paying
 * for two copies of it. Filtering happens here rather than in the query string so
 * it does not depend on which filters the endpoint honours.
 *
 * Returns null on any failure: this runs as a precaution before provisioning, and
 * a lookup that could not be made is not a reason to refuse the connection.
 */
export async function findAccount(login: string, server: string): Promise<string | null> {
  const { status, body } = await call(PROVISIONING, "/users/current/accounts?limit=1000");
  if (status !== 200 || !Array.isArray(body)) return null;

  const match = (body as { id?: unknown; login?: unknown; server?: unknown }[]).find(
    (account) => String(account.login ?? "") === login && String(account.server ?? "") === server,
  );
  return typeof match?.id === "string" ? match.id : null;
}

/**
 * Removes the account from MetaApi.
 *
 * Called on disconnect, and the reason it matters is that MetaApi — not this app —
 * is holding the trader's broker password. Deleting our row without this would
 * leave those credentials live on a third party the trader thinks they have
 * disconnected from, and would keep billing them for the account.
 *
 * @returns an explanation when it could not be removed, so the caller can say so
 *   instead of claiming a clean disconnect. Local data is deleted either way:
 *   refusing to disconnect because a third party is unreachable would trap the
 *   trader's history here, which is the opposite of what they asked for.
 */
export async function deleteAccount(accountId: string): Promise<string | null> {
  const { status, body } = await call(PROVISIONING, `/users/current/accounts/${accountId}`, {
    method: "DELETE",
  });
  // 404 is success for our purposes — it is already gone.
  if (status === 204 || status === 200 || status === 404) return null;
  return messageFrom(body, `MetaApi answered ${status} when removing the account.`);
}

/**
 * Asks MetaApi to start the terminal for this account, if it is not already.
 *
 * Best-effort and deliberately silent. A newly created account is normally
 * deployed for you, but an account that was previously undeployed — MetaApi does
 * that to idle accounts on some plans — answers 404 from the client API until it
 * is running again, which reads to the trader as "my history vanished". Calling
 * this on every connect and before a failed sync is cheaper than explaining it.
 */
export async function deployAccount(accountId: string): Promise<void> {
  try {
    await call(PROVISIONING, `/users/current/accounts/${accountId}/deploy`, { method: "POST" });
  } catch {
    // Nothing to report: the sync that follows will say if the account is unreachable.
  }
}

export async function accountInformation(accountId: string): Promise<AccountSnapshot> {
  const { status, body } = await call(
    clientHost(),
    `/users/current/accounts/${accountId}/account-information`,
  );

  if (status === 404) {
    throw new BrokerError(
      "MetaApi has not finished starting this account yet. Give it a minute and sync again.",
      { retryable: true },
    );
  }
  if (status !== 200) throw new BrokerError(messageFrom(body, `MetaApi answered ${status}.`));

  const info = (body ?? {}) as Record<string, unknown>;
  return {
    brokerName: typeof info["broker"] === "string" ? info["broker"] : "",
    currency: typeof info["currency"] === "string" ? info["currency"] : "",
    balance: toNumber(info["balance"]),
    equity: toNumber(info["equity"]),
    leverage: toNumber(info["leverage"]),
  };
}

interface Deal {
  id?: string;
  positionId?: string;
  orderId?: string;
  symbol?: string;
  type?: string;
  entryType?: string;
  price?: number;
  volume?: number;
  profit?: number;
  commission?: number;
  swap?: number;
  time?: string;
  comment?: string;
}

const PAGE = 1000;
/**
 * Two years of history at a thousand deals a page. A cap is needed because an
 * Edge Function has a wall-clock limit and an account with a hundred thousand
 * scalps would hit it mid-write; stopping at a known point and reporting it is
 * better than a timeout that leaves the connection stuck in 'syncing'.
 */
const MAX_PAGES = 30;

/**
 * Every deal in the range, oldest first.
 *
 * Deals are not trades. MT records a position as at least two of them — one going
 * in, one coming out — and the endpoint returns both, plus deposits, withdrawals
 * and credit adjustments. Pairing happens in toTrades below.
 */
async function historyDeals(accountId: string, from: Date, to: Date): Promise<Deal[]> {
  const base = `/users/current/accounts/${accountId}/history-deals/time/${from.toISOString()}/${to.toISOString()}`;
  const deals: Deal[] = [];

  for (let page = 0; page < MAX_PAGES; page += 1) {
    const { status, body } = await call(
      clientHost(),
      `${base}?offset=${page * PAGE}&limit=${PAGE}`,
    );
    if (status === 404) {
      throw new BrokerError(
        "MetaApi has not finished starting this account yet. Give it a minute and sync again.",
        { retryable: true },
      );
    }
    if (status !== 200) throw new BrokerError(messageFrom(body, `MetaApi answered ${status}.`));

    const batch = Array.isArray(body) ? (body as Deal[]) : [];
    deals.push(...batch);
    if (batch.length < PAGE) break;
  }

  return deals;
}

const isBalanceDeal = (deal: Deal) =>
  Boolean(deal.type && !["DEAL_TYPE_BUY", "DEAL_TYPE_SELL"].includes(deal.type));

/**
 * Pairs entry deals with exit deals into one row per closed position.
 *
 * The direction is taken from the entry deal, because the closing deal always
 * carries the opposite side — a long is closed by a sell — and reading the side
 * off the closing deal would invert every trade in the history. When the entry
 * deal falls outside the requested window (a position opened months ago and
 * closed yesterday) the closing side is inverted instead, which is the same
 * answer by a longer route.
 */
function toTrades(deals: Deal[]): NormalisedTrade[] {
  const entries = new Map<string, Deal>();
  for (const deal of deals) {
    if (isBalanceDeal(deal) || !deal.positionId) continue;
    if (deal.entryType === "DEAL_ENTRY_IN" && !entries.has(deal.positionId)) {
      entries.set(deal.positionId, deal);
    }
  }

  const trades: NormalisedTrade[] = [];
  for (const deal of deals) {
    if (!deal.id || !deal.time) continue;

    if (isBalanceDeal(deal)) {
      // Deposits, withdrawals, credit and corrections. Kept so the balance on the
      // card reconciles against the trades below it rather than mysteriously
      // disagreeing with them.
      trades.push({
        externalId: deal.id,
        positionId: "",
        symbol: "",
        direction: null,
        volume: 0,
        entryPrice: null,
        exitPrice: null,
        openedAt: null,
        closedAt: deal.time,
        profit: toNumber(deal.profit) ?? 0,
        commission: toNumber(deal.commission) ?? 0,
        swap: toNumber(deal.swap) ?? 0,
        comment: deal.comment ?? deal.type ?? "",
        raw: deal,
      });
      continue;
    }

    const closing = deal.entryType === "DEAL_ENTRY_OUT" || deal.entryType === "DEAL_ENTRY_OUT_BY";
    if (!closing) continue;

    const entry = deal.positionId ? entries.get(deal.positionId) : undefined;
    const side =
      entry?.type ?? (deal.type === "DEAL_TYPE_BUY" ? "DEAL_TYPE_SELL" : "DEAL_TYPE_BUY");

    trades.push({
      externalId: deal.id,
      positionId: deal.positionId ?? "",
      symbol: deal.symbol ?? "",
      direction: side === "DEAL_TYPE_BUY" ? "long" : "short",
      volume: toNumber(deal.volume) ?? 0,
      entryPrice: entry ? toNumber(entry.price) : null,
      exitPrice: toNumber(deal.price),
      openedAt: entry?.time ?? null,
      closedAt: deal.time,
      profit: toNumber(deal.profit) ?? 0,
      // Both costs are the closing deal's own. MT books half the commission on the
      // way in on some brokers, so the entry deal's share is added when we have it.
      commission:
        (toNumber(deal.commission) ?? 0) + (entry ? (toNumber(entry.commission) ?? 0) : 0),
      swap: (toNumber(deal.swap) ?? 0) + (entry ? (toNumber(entry.swap) ?? 0) : 0),
      comment: deal.comment ?? "",
      raw: entry ? { close: deal, open: entry } : deal,
    });
  }

  return trades;
}

export async function pullHistory(
  accountId: string,
  from: Date,
  to: Date,
): Promise<NormalisedTrade[]> {
  return toTrades(await historyDeals(accountId, from, to));
}
