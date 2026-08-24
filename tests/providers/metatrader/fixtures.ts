/**
 * MetaApi wire payloads, taken from MetaApi's own published examples rather than
 * invented.
 *
 * Every base object below is the example object printed in MetaApi's REST reference
 * for that model — the AUDNZD deal from `docs/client/models/metatraderDeal`, the
 * AUDNZD limit order from `metatraderOrder`, the AUDNZD position from
 * `metatraderPosition`, the ICMarketsSC-Demo header from `metatraderAccountInformation`
 * and the AUDNZD specification from `metatraderSymbolSpecification`. They are kept
 * whole, including the fields the mapper ignores, because a mapper that breaks when a
 * field it does not read changes should break in a test rather than in production.
 *
 * Hand-written fixtures are how mapping bugs survive: they get written from the same
 * misreading of the docs as the mapper, so they agree with it. These do not.
 *
 * Each factory takes an overrides object so a test can state only the field it is
 * about. Where MT4 and MT5 genuinely differ there is a second, MT4-flavoured factory
 * rather than an override at the call site, because the differences come in sets: an
 * MT4 deal has no `positionId` *and* names `platform: "mt4"`, and a test that changed
 * one without the other would be testing a payload no bridge produces.
 */

import type {
  MetaApiAccountInformation,
  MetaApiDeal,
  MetaApiOrder,
  MetaApiPosition,
  MetaApiProvisionedAccount,
  MetaApiSymbolSpecification,
} from "../../../supabase/functions/integrations/providers/metatrader/payloads.ts";

/**
 * The MT5 buy deal from MetaApi's `metatraderDeal` example.
 *
 * Note `positionId === orderId` here: that is genuinely what MT5 reports on the deal
 * that opened a position, and it is why the MT4 fallback in `positionIdFor` needs its
 * own fixture to be observable at all.
 */
export const deal = (overrides: Partial<MetaApiDeal> = {}): MetaApiDeal => ({
  clientId: "AS_AUDNZD_3zfxXl3RvJ",
  commission: -0.42,
  entryType: "DEAL_ENTRY_IN",
  id: "33582357",
  magic: 1000,
  platform: "mt5",
  orderId: "46648037",
  positionId: "46648037",
  price: 1.05782,
  profit: 0,
  swap: 0,
  symbol: "AUDNZD",
  time: "2020-04-17T04:30:03.223Z",
  brokerTime: "2020-04-17 07:30:03.223",
  type: "DEAL_TYPE_BUY",
  volume: 0.12,
  ...overrides,
});

/**
 * The same deal as MetaApi's MT4 bridge presents it: no `positionId`, because MT4 has
 * no position object to have a ticket, and the order id doing double duty.
 */
export const mt4Deal = (overrides: Partial<MetaApiDeal> = {}): MetaApiDeal => {
  const { positionId: _dropped, ...base } = deal({ platform: "mt4" });
  return { ...base, ...overrides };
};

/**
 * The resting MT5 limit order from MetaApi's `metatraderOrder` example.
 *
 * `currentVolume === volume` on it, which is what an untouched pending order looks
 * like: nothing has filled, so everything is still outstanding.
 */
export const order = (overrides: Partial<MetaApiOrder> = {}): MetaApiOrder => ({
  id: "47067192",
  type: "ORDER_TYPE_BUY_LIMIT",
  state: "ORDER_STATE_PLACED",
  symbol: "AUDNZD",
  magic: 123456,
  time: "2020-04-21T07:39:18.904Z",
  brokerTime: "2020-04-21 10:39:18.904",
  openPrice: 1.05235,
  currentPrice: 1.05335,
  platform: "mt5",
  volume: 0.01,
  currentVolume: 0.01,
  ...overrides,
});

/**
 * An MT4 open market order — the payload `positionsFromOpenOrders` was written for.
 *
 * `currentVolume` is deliberately absent, `fillingMode` too: MT4 has neither concept,
 * and several brokers' G1 bridges omit `currentVolume` on top of that. `positionId` is
 * absent because on MT4 the ticket in `id` *is* the position.
 */
export const mt4Order = (overrides: Partial<MetaApiOrder> = {}): MetaApiOrder => {
  const { currentVolume: _dropped, ...base } = order({
    id: "47067192",
    type: "ORDER_TYPE_BUY",
    state: "ORDER_STATE_PLACED",
    platform: "mt4",
    volume: 0.1,
  });
  return { ...base, ...overrides };
};

/** The AUDNZD position from MetaApi's `metatraderPosition` example. */
export const position = (overrides: Partial<MetaApiPosition> = {}): MetaApiPosition => ({
  id: "46648037",
  type: "POSITION_TYPE_BUY",
  symbol: "AUDNZD",
  magic: 1000,
  time: "2020-04-17T04:30:03.223Z",
  brokerTime: "2020-04-17 07:30:03.223",
  openPrice: 1.05782,
  currentPrice: 1.05299,
  currentTickValue: 0.59971,
  stopLoss: 0.99877,
  volume: 0.1,
  swap: -0.5,
  profit: -28.96846699999893,
  updateTime: "2020-04-20T08:54:42.119Z",
  commission: -0.5,
  clientId: "AS_AUDNZD_46648037",
  unrealizedProfit: -28.96599299999934,
  realizedProfit: -0.002473999999590859,
  reason: "POSITION_REASON_EXPERT",
  ...overrides,
});

/**
 * The ICMarketsSC-Demo header from MetaApi's `metatraderAccountInformation` example.
 *
 * MetaApi's own example omits both `platform` and `investorMode` — the first because
 * the example predates the field, the second because it is g2-only. Both absences are
 * load-bearing and are therefore left exactly as published: `normalisePlatform` has to
 * default and `mapPermissions` has to report "not introspected".
 */
export const accountInformation = (
  overrides: Partial<MetaApiAccountInformation> = {},
): MetaApiAccountInformation => ({
  broker: "True ECN Trading Ltd",
  currency: "USD",
  server: "ICMarketsSC-Demo",
  balance: 7319.9,
  equity: 7306.649913200001,
  margin: 184.1,
  freeMargin: 7120.22,
  leverage: 100,
  marginLevel: 3967.58283542,
  tradeAllowed: true,
  marginMode: "ACCOUNT_MARGIN_MODE_RETAIL_HEDGING",
  name: "Will Turner",
  login: 367906877,
  credit: 0,
  accountCurrencyExchangeRate: 1,
  type: "ACCOUNT_TRADE_MODE_DEMO",
  currencyDigits: 2,
  ...overrides,
});

/**
 * The AUDNZD specification from MetaApi's `metatraderSymbolSpecification` example.
 *
 * `marginCurrency` is "AUD" while `profitCurrency` is "NZD", which is the real case
 * `symbolPartsFromSpecification` populates `settle` for — a CFD whose margin is not
 * charged in its quote asset.
 *
 * The session tables and `hedgedMargin` from the published example are the one
 * omission: they are not declared on `MetaApiSymbolSpecification`, so no mapper can
 * see them and carrying them here would only fail the excess-property check.
 */
export const symbolSpec = (
  overrides: Partial<MetaApiSymbolSpecification> = {},
): MetaApiSymbolSpecification => ({
  symbol: "AUDNZD",
  tickSize: 0.00001,
  minVolume: 0.01,
  maxVolume: 100,
  volumeStep: 0.01,
  contractSize: 100000,
  initialMargin: 100000,
  maintenanceMargin: 0,
  priceCalculationMode: "SYMBOL_CALC_MODE_FOREX",
  marginCurrency: "AUD",
  baseCurrency: "AUD",
  profitCurrency: "NZD",
  swapMode: "SYMBOL_SWAP_MODE_DISABLED",
  allowedExpirationModes: [
    "SYMBOL_EXPIRATION_GTC",
    "SYMBOL_EXPIRATION_DAY",
    "SYMBOL_EXPIRATION_SPECIFIED",
    "SYMBOL_EXPIRATION_SPECIFIED_DAY",
  ],
  allowedOrderTypes: [
    "SYMBOL_ORDER_MARKET",
    "SYMBOL_ORDER_LIMIT",
    "SYMBOL_ORDER_STOP",
    "SYMBOL_ORDER_STOP_LIMIT",
    "SYMBOL_ORDER_SL",
    "SYMBOL_ORDER_TP",
    "SYMBOL_ORDER_CLOSEBY",
  ],
  digits: 5,
  description: "Australian Dollar vs New Zealand Dollar",
  ...overrides,
});

/**
 * A provisioning-API account row: `version: 5` and a string `login`, which is how the
 * provisioning API spells what account information spells `platform` and a number.
 */
export const provisionedAccount = (
  overrides: Partial<MetaApiProvisionedAccount> = {},
): MetaApiProvisionedAccount => ({
  _id: "1eda642a-a9b3-457c-99af-3bb5eb44c7e9",
  name: "Trading account #1",
  login: "5128834",
  server: "ICMarketsSC-Live",
  version: 5,
  region: "new-york",
  state: "DEPLOYED",
  connectionStatus: "CONNECTED",
  type: "cloud-g2",
  reliability: "high",
  resourceSlots: 1,
  tags: ["tag1"],
  baseCurrency: "USD",
  brokerTimezone: "EET",
  ...overrides,
});

/** The `specs` map every mapper takes, keyed the way `symbolRef` looks it up. */
export const specsFor = (
  ...specs: readonly MetaApiSymbolSpecification[]
): Map<string, MetaApiSymbolSpecification> =>
  new Map(specs.map((spec) => [spec.symbol, spec] as const));
