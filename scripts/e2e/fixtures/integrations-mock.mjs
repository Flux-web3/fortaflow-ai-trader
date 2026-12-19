/**
 * MOCKED: answers for the `integrations` edge function, for browser checks of the screens
 * that render its read model (accounts, the connect flow, connection detail).
 *
 * Edge functions do not run on the local Supabase stack, so without this every one of those
 * screens can only show its failure state. Everything here is synthetic: provider names are
 * generic, ids are fixed, and no request leaves the browser. A check that uses this proves
 * how the UI lays out the documented response shapes (src/lib/types PublicDescriptor,
 * PublicConnection, PublicSyncJob); it proves nothing about the real function.
 */

const NOW = Date.parse("2026-12-19T12:00:00Z");
const ago = (minutes) => new Date(NOW - minutes * 60_000).toISOString();

export const MOCK_PROVIDERS = [
  {
    id: "example-exchange",
    name: "Example Exchange",
    kind: "exchange",
    capabilities: [
      "spot",
      "futures",
      "executions",
      "orders",
      "positions",
      "balances",
      "permissionIntrospection",
    ],
    authFields: [
      { name: "apiKey", label: "API key", type: "text", required: true },
      { name: "apiSecret", label: "API secret", type: "password", required: true },
    ],
    readOnly: true,
    historyHorizonDays: 365,
    notes: "Create a key with read permission only. Leave trading and withdrawal unticked.",
    configured: true,
    authKind: "hmac",
    createKeyUrl: "https://example.test/api-keys",
  },
  {
    id: "example-broker",
    name: "Example Broker",
    kind: "broker",
    capabilities: ["forex", "cfd", "executions", "positions", "balances"],
    authFields: [],
    readOnly: true,
    historyHorizonDays: null,
    notes: "",
    configured: true,
    authKind: "oauth2",
    createKeyUrl: null,
  },
  {
    id: "metatrader5",
    name: "MetaTrader 5",
    kind: "broker",
    capabilities: ["forex", "cfd", "executions", "positions", "balances"],
    authFields: [],
    readOnly: true,
    historyHorizonDays: null,
    notes: "",
    configured: true,
    authKind: "connector",
    createKeyUrl: null,
  },
];

const account = (id, label, extra = {}) => ({
  id,
  externalId: `EXT-${id.slice(-4)}`,
  label,
  segment: "spot",
  currency: "USDT",
  settleAsset: "USDT",
  environment: "live",
  login: null,
  server: null,
  balances: [
    { asset: "USDT", free: 8240.5, locked: 0, total: 8240.5 },
    { asset: "BTC", free: 0.12, locked: 0.01, total: 0.13 },
  ],
  positions: [],
  equity: 16120.4,
  ...extra,
});

export const MOCK_CONNECTIONS = [
  {
    id: "00000000-0000-4000-8000-0000000000c1",
    providerId: "example-exchange",
    providerName: "Example Exchange",
    kind: "exchange",
    label: "Example Exchange — main",
    status: "connected",
    environment: "live",
    createdAt: ago(60 * 24 * 30),
    lastVerifiedAt: ago(60 * 24),
    lastSyncedAt: ago(12),
    lastError: "",
    accounts: [
      account("00000000-0000-4000-8000-0000000000a1", "Spot"),
      account("00000000-0000-4000-8000-0000000000a2", "USDT-M futures", {
        segment: "futures",
        positions: [
          {
            symbol: "BTC/USDT",
            providerSymbol: "BTCUSDT",
            side: "long",
            quantity: 0.05,
            entryPrice: 61250,
            markPrice: 62010,
            unrealisedPnl: 38,
            leverage: 5,
          },
        ],
      }),
    ],
    pulled: { executions: 412, orders: 530, balances: 4, positions: 1 },
  },
  {
    id: "00000000-0000-4000-8000-0000000000c2",
    providerId: "metatrader5",
    providerName: "MetaTrader 5",
    kind: "broker",
    label: "MetaTrader 5",
    status: "error",
    environment: "live",
    createdAt: ago(60 * 24 * 3),
    lastVerifiedAt: null,
    lastSyncedAt: null,
    lastError: "No connector has reported in yet. Pair a computer to start reading.",
    accounts: [],
    pulled: null,
  },
];

export const MOCK_JOBS = [
  {
    id: "00000000-0000-4000-8000-0000000000j1",
    connectionId: MOCK_CONNECTIONS[0].id,
    accountId: MOCK_CONNECTIONS[0].accounts[0].id,
    mode: "incremental",
    status: "succeeded",
    phase: null,
    progress: { done: 38, total: 38 },
    startedAt: ago(13),
    finishedAt: ago(12),
    error: null,
    attempts: 1,
    willRetry: false,
  },
  {
    id: "00000000-0000-4000-8000-0000000000j2",
    connectionId: MOCK_CONNECTIONS[0].id,
    accountId: MOCK_CONNECTIONS[0].accounts[1].id,
    mode: "initial",
    status: "succeeded",
    phase: null,
    progress: { done: 412, total: 412 },
    startedAt: ago(60 * 24 * 30),
    finishedAt: ago(60 * 24 * 30 - 4),
    error: null,
    attempts: 1,
    willRetry: false,
  },
];

/**
 * Routes the integrations function to the fixtures above.
 *
 * @param options.fail answer every action with a 503, as the local stack does, to check
 *   failure states against the same page.
 */
export async function mockIntegrations(page, options = {}) {
  await page.route("**/functions/v1/integrations", async (route) => {
    if (options.fail) {
      await route.fulfill({ status: 503, contentType: "application/json", body: "{}" });
      return;
    }
    const body = route.request().postDataJSON() ?? {};
    const json = (value) =>
      route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(value) });
    switch (body.action) {
      case "providers":
        return json({ providers: MOCK_PROVIDERS });
      case "connections":
        return json({ connections: MOCK_CONNECTIONS });
      case "sync-status":
        return json({
          jobs: MOCK_JOBS.filter(
            (job) => !body.connectionId || job.connectionId === body.connectionId,
          ),
        });
      case "connect":
        return json({
          connectionId: "00000000-0000-4000-8000-0000000000c9",
          accounts: [
            account("00000000-0000-4000-8000-0000000000b1", "Spot"),
            account("00000000-0000-4000-8000-0000000000b2", "USDT-M futures", {
              segment: "futures",
            }),
          ],
          verified: true,
          warnings: [],
        });
      case "sync":
        return json({ jobId: "00000000-0000-4000-8000-0000000000j9" });
      case "verify":
        return json({ ok: true, accounts: [], warnings: [] });
      default:
        return route.fulfill({ status: 400, contentType: "application/json", body: "{}" });
    }
  });
}
