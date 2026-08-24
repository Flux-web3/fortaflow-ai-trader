# Adding a provider

A walkthrough for adding the seventh broker or exchange. It ends at a single line in a
single array, and nothing in it changes `core/` or `sync/`.

For the shape of the system this fits into, see
[`architecture.md`](./architecture.md). For read-only enforcement and the
`provider_*` / `broker_*` schema question, see [`decisions.md`](./decisions.md) §2 and
§1 — neither is restated here.

Worked example throughout: a fictional exchange called **Zephyr**, HMAC-signed, with
cursor pagination.

## The shape of the work

```
providers/zephyr/
  descriptor.ts     what it can do, and what the connect form asks for
  sign.ts           how a request is authenticated
  symbols.ts        its symbol notation, in and out
  map/
    accounts.ts     provider JSON -> ProviderAccount
    executions.ts   provider JSON -> Execution
    ...
  adapter.ts        implements ProviderAdapter over those
```

Then one line in `providers/index.ts`. That is the whole surface area.

## Step 1 — declare what it can do

`providers/zephyr/descriptor.ts` exports a `ProviderDescriptor`. This is a claim, and
Step 6 checks it.

```ts
import type { ProviderDescriptor } from "../../core/capabilities.ts";

export const descriptor: ProviderDescriptor = {
  id: "zephyr",              // lower-case, url-safe, persisted on every row: never changes
  name: "Zephyr",            // what the trader calls it
  kind: "exchange",
  capabilities: [
    "spot", "futures",       // which markets the key reaches
    "executions", "orders", "balances", "positions",
    "instruments", "serverTime",
    "historicalBackfill", "incrementalSync",
  ],
  auth: {
    kind: "hmac",
    serverSecrets: [],       // env vars this deployment must hold; [] for a trader-supplied key
    createKeyUrl: "https://zephyr.example/account/api",
    requiredScopes: ["Read"],
  },
  authFields: [
    { name: "apiKey", label: "API key", secret: false, required: true },
    { name: "apiSecret", label: "API secret", secret: true, required: true },
  ],
  rateLimit: { kind: "weighted", perMinute: 1200 },
  pagination: "cursor",
  historyHorizonDays: 365,
  readOnly: true,            // not optional
  limitations: [
    "Fills are only queryable symbol by symbol, so the first sync reads the symbols you hold balances in.",
  ],
};
```

Two fields do more than they look like they do. **`authFields`** generates the connect
form — the frontend renders whatever is listed here, so a seventh provider gets a
working form without a component being touched, and `secret: true` is what makes the
browser mask it, the logger skip it and `core/crypto.ts` encrypt it. **`limitations`**
are rendered as sentences to the trader, so write them as sentences.

Declare only what you will implement. An aspirational capability is worse than a
missing one: the engine trusts the descriptor and will schedule a job for it.

## Step 2 — signing

`sign.ts` takes the credentials and an outgoing request and returns the headers or the
query the provider expects. Use `requireCredential(context, "apiSecret")` rather than
indexing `context.credentials`: under `noUncheckedIndexedAccess` the index gives you
`string | undefined`, and the tempting `?? ""` signs the request with an empty secret.
The provider then answers "signature invalid", which sends whoever is debugging it to
the signing code when the real fault is a field the connect form never collected.

If the scheme signs a urlencoded form, build it into `HttpRequest.form` and sign
exactly those bytes. `form` exists separately from `body` for this reason: the
transport encodes it with `URLSearchParams` in insertion order and does not reorder it,
so the signature you computed matches the request that goes out.

Never log a credential. `tests/support/observability.ts` exports
`assertNoSecretsLogged()`; use it in the adapter's tests.

## Step 3 — mappings

One file per entity under `map/`, each a pure function from the provider's JSON to a
normalised type in `core/types.ts`. Pure means no context, no clock, no transport —
which makes them the cheapest things in the codebase to test: a captured fixture in,
an expected object out.

Guard the boundary with `expectObject()` and `expectArray()` from `core/http.ts`
instead of casting. A provider that answered with an HTML error page casts cleanly into
an object whose every field is `undefined`, and the first thing that notices is a row
of nulls in the trader's history. Failing at the boundary with a `dataIntegrity` error
means nothing is saved wrongly.

Money is the other trap. Parse decimal strings deliberately; do not let a
`Number("1e-8")` round-trip decide what a fill was worth.

## Step 4 — the adapter

`adapter.ts` implements `ProviderAdapter` over the context, and exports a
`ProviderModule`.

```ts
import type { AdapterContext, ProviderAdapter, ProviderModule } from "../../core/adapter.ts";
import { requireCredential } from "../../core/adapter.ts";
import { descriptor } from "./descriptor.ts";

export function createZephyr(context: AdapterContext): ProviderAdapter {
  const baseUrl = context.baseUrl ?? hostFor(context);

  return {
    descriptor,

    async verify() { /* ... */ },
    async listAccounts() { /* ... */ },

    async fetchExecutions(account, window) {
      const response = await context.transport<ZephyrFills>({
        url: `${baseUrl}/v1/fills`,
        query: { account: account.externalId, after: window.cursor, limit: 500 },
        headers: sign(context, "GET", "/v1/fills"),
      });
      const items = expectArray(response.body.fills, "the fills list").map(toExecution);
      return { items, cursor: response.body.next, done: items.length < 500 };
    },
  };
}

export const zephyrModule: ProviderModule = { descriptor, create: createZephyr };
```

Set `done` from the condition that genuinely means the end for *this* provider — an
empty batch, a short batch, an absent cursor. Several providers return a cursor on the
final page too, and treating "cursor present" as "more to come" turns a finished
backfill into a loop that runs until the function is killed.

Throw `IntegrationError`s from `core/errors.ts`, translating the provider's own error
codes where you know them. `fromHttpStatus()` is the floor, not the ceiling: Binance
answers 400 with `-2015` for a permission problem and `-1021` for clock drift, and
calling `fromHttpStatus` and stopping turns a recoverable clock skew into a permanent
"our bug" in the trader's error log.

### The factory must be synchronous and must not touch the network

`AdapterFactory` is `(context: AdapterContext) => ProviderAdapter`. Not a promise. And
constructing an adapter must not make a request, must not validate credentials, and
must not throw for a missing one.

That is a real constraint, so here is why it exists. `providers/index.ts` validates
every descriptor against the adapter that published it, and the only way to check that
`fetchPositions` exists is to build the adapter and look. So `validateModule` builds
one — at boot, with `inertContext()`: empty credentials, a limiter that does nothing, and
a transport that throws if called.

If a factory were async, validation could not happen at registration time and would
have to move into the first request, where the answer to "which provider was that?"
arrives as a rejected promise three frames from anything that knows. If a factory
reached the network, the function would issue an unauthenticated request while booting.
If it validated credentials, boot would fail on the empty ones — so `inertContext`
would have to carry fake credentials, and then validation would be exercising a code
path no real request takes.

Anything an adapter needs from outside — a server time, a bridge session, an instrument
list — is fetched lazily inside the method that needs it. If a factory does throw,
`validateModule` reports it with that explanation attached.

## Step 5 — register it

One entry in the `MODULES` array in `providers/index.ts`:

```ts
import { zephyrModule } from "./zephyr/adapter.ts";

const MODULES: readonly ProviderModule[] = [
  metatraderModule,
  binanceModule,
  zephyrModule,        // <- the only line outside providers/zephyr/
];
```

That is the entire registration mechanism. There is no decorator, no side-effecting
`register()` at import time, and no directory scan — all three would make the set of
providers depend on which modules happened to be loaded, which is untestable in one
process and unreviewable in a diff.

The registry now refuses to boot on a duplicate id, an unknown capability, a descriptor
whose `readOnly` is not `true`, an id that is not url-safe, an adapter whose descriptor
disagrees with the module's, or a declared capability with no method behind it. Refusing
to boot is deliberate: a registry that skipped the bad entry would leave a provider
missing from the connect screen with no indication why, which is much harder to find
than a stack trace at startup.

If you find yourself needing a sixth step — a change in `core/`, a branch in `sync/`, a
component in the UI that names your provider — something above the adapter seam has
learned a provider's name and should be changed back instead.

## Step 6 — tests

Build the context from the doubles; they are already written.

```ts
import { testContext } from "../../support/index.ts";

const ctx = { ...testContext({ credentials: { apiKey: "k", apiSecret: "s" } }) };
ctx.transport.reply({ fills: [ /* fixture */ ], next: "abc" });

const adapter = createZephyr(ctx);
const page = await adapter.fetchExecutions({ externalId: "spot" }, window);

expect(page.items).toHaveLength(2);
expect(ctx.transport.lastRequest.header("x-signature")).toBe(expected);
assertNoSecretsLogged(ctx.log, ["s"]);
```

Cover at minimum: the signature, one mapping per entity against a captured fixture,
pagination termination, a 429 with `Retry-After`, an auth rejection surfacing as kind
`auth`, and `assertNoSecretsLogged`. `tests/architecture/testability.test.ts` will
independently fail the build if any new file reaches for `Deno`, imports supabase-js, or
calls global `fetch`.

## If the provider uses OAuth

**No currently-registered provider does.** All five exchanges authenticate with API keys
(Binance, Bybit, OKX, Kraken) or CDP keys (Coinbase Advanced), and MetaTrader uses a
MetaApi token. `oauth2` is a legitimate entry in the `AuthKind` vocabulary in
`core/capabilities.ts`, but no descriptor declares it.

So the OAuth flow is **unimplemented, not incomplete**. There is no token-exchange route
in `index.ts` and no token-endpoint field on `AuthSpec`, because nothing needs either
yet. Do not go looking for the exchange and conclude it was forgotten, and do not build
it speculatively for zero providers.

### The decision that is already made

When the first OAuth provider does arrive: **the provider id travels in the signed
`state` parameter.** Not in the redirect URI.

The reason is worth one paragraph, because the query-parameter approach
(`.../accounts/oauth?provider=zephyr`) is the obvious-looking answer and it is the wrong
one. The provider id selects which client secret and which token endpoint the exchange
uses. Sourced from a URL query, it is attacker-controllable — which is precisely the
OAuth mix-up attack, and binding the callback to the authorization request via `state`
is its documented mitigation. Two supporting reasons: `state` is mandatory anyway as the
CSRF defence, so carrying the id costs nothing extra; and a static redirect path
sidesteps every exact-match registration rule, including the providers that refuse to
register a redirect URI containing a query component at all.

### What to add when that day comes

- [ ] A token-endpoint field on `AuthSpec` in `core/capabilities.ts` (authorize URL,
      token URL), alongside the existing `serverSecrets` list that `isConfigured()`
      already reads
- [ ] The exchange itself in the provider's own adapter, not in `index.ts` — it is a
      signed request to a provider-specific endpoint, which is what an adapter is for
- [ ] `state` signed on the way out and verified on the way back, carrying the provider
      id and a nonce; reject an unsigned, expired or replayed one before the id is read
- [ ] A route that hands the callback's `code` and `state` to the adapter the *verified*
      state names — never a provider id taken from the request
- [ ] The client id and secret env var names in `auth.serverSecrets`, so the connect
      screen shows the provider as unavailable rather than offering a form that cannot work
- [ ] A static redirect URI, registered at the provider with no query component

If a query-bearing redirect URI ever becomes unavoidable for one provider, note that the
transport already handles it correctly: `withQuery()` in `core/http.ts` appends with `&`
when the URL carries a `?`, and `HttpRequest.form` is encoded with `URLSearchParams`, so
a nested `?provider=` percent-encodes to `%3Fprovider%3D` and decodes at the provider to
exactly the bytes sent. That is a fallback, not the design.


## Checklist

- [ ] `descriptor.ts` declares only capabilities that are implemented, `readOnly: true`
- [ ] `authFields` covers every input, with `secret: true` on each secret
- [ ] Signing uses `requireCredential()`, and signs `form` bytes as sent
- [ ] Mappings are pure, guarded by `expectObject` / `expectArray`
- [ ] `Page.done` comes from a real end condition, not "cursor absent"
- [ ] Provider error codes translated; `fromHttpStatus` only as the fallback
- [ ] The factory is synchronous, makes no request, validates no credential
- [ ] One entry added to `MODULES`
- [ ] Tests cover signature, mappings, pagination end, 429, auth failure, no secrets logged
- [ ] `bun run check:edge`, `bun test tests`, `bun run check:tests` all clean
- [ ] No mutating endpoint anywhere in the directory — see [`decisions.md`](./decisions.md) §2



