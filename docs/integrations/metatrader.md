# MetaTrader — MT4 and MT5 through a bridge

Every other provider in this layer is an exchange with a documented HTTP API and a key the
trader creates themselves. MetaTrader is neither, and almost every decision in
`providers/metatrader/` follows from one fact: there is no API to call.

Companions: [`architecture.md`](./architecture.md) for the adapter seam,
[`security.md`](./security.md) §1 for how credentials are sealed at rest,
[`decisions.md`](./decisions.md) §2 for how read-only is enforced rather than promised.

## There is no MetaTrader API

MetaQuotes publishes no retail HTTP API for MT4 or MT5. Both are Windows desktop terminals
speaking a proprietary binary protocol to the broker's own server, and the two sanctioned ways
into that protocol are a DLL loaded inside a running terminal and MetaQuotes' Manager API,
which brokers licence and individuals do not get. There is no URL a browser or an Edge
Function can call to read a trader's account.

So reading an MT account requires a process that speaks the terminal protocol, running
somewhere, for that account. The only question is whose process it is.

| Option | What it means | Why not |
| --- | --- | --- |
| Self-hosted terminal per account | A Windows VPS running the terminal with an expert advisor pushing history out | No vendor fee, but somebody keeps a machine switched on. If that is the trader, most will not; if it is us, we run a Windows fleet |
| Self-built bridge | We operate that fleet: terminal installs per broker server, process supervision, session recovery, a protocol that moves when MetaQuotes ships a build | Months of infrastructure before the first trade is read, and the failure mode is a silently stopped terminal rather than an HTTP status |
| Hosted bridge | A third party runs the terminals and puts REST in front of them | Per-account cost, and the trader's broker password goes to a third party |
| Manual statement import | The trader uploads an exported HTML statement | Free, and not synced — which is the one thing the product is |

FortaFlow uses a hosted bridge, [MetaApi](https://metaapi.cloud). The argument is scale, not
price or elegance. One manually managed terminal per user does not reach thousands of accounts: a
thousand connected traders is a thousand terminals to install against the right broker server,
restart when the broker cycles it, upgrade when MetaQuotes changes the build, and monitor well
enough that "my history stopped three days ago" is caught by us rather than reported to us. That is
an operations department, not a feature. The self-hosted option is the cheapest per account and the
only one that does not survive growth, so it loses on exactly the axis the product is betting on.

The bridge is declared as *two* providers, `metatrader5` and `metatrader4`, sharing one client.
MetaApi serves both platforms through one API and one token, but `ProviderDescriptor.id` is written
onto every persisted row and may never change, and one descriptor would have to advertise the union
of both capability sets to every account — telling an MT4 trader that FortaFlow reads their futures
positions. Everything the platforms share is a named constant in `descriptor.ts`.

## The credential model

This is the security-critical part of the provider. There are two credentials, they belong to
different parties, and they authorise different things.

**The trader's broker credentials** — login, password, server name — are forwarded to MetaApi
**once**, at connect time, in the single `POST /users/current/accounts` that registers the account
with the bridge (`broker/metaapi.ts`, `provisionAccount`). What comes back is MetaApi's account id.
FortaFlow does not store the password: not in `broker_credentials`, not in the `provider_*` tables,
not anywhere in the integrations layer. Nothing in `providers/metatrader/` can read it, because
nothing there ever sees it.

**The deployment's `METAAPI_TOKEN`** authorises every later call. One account-wide bearer token for
FortaFlow's whole MetaApi subscription, held as an Edge Function secret, injected into the adapter as
the `metaapiToken` credential, and sent as the `auth-token` header on every request in `client.ts`.
Reading a trader's history a month after they connected uses that token plus the account id, and
nothing else.

That split is why `AuthKind` in `core/capabilities.ts` has a distinct `bridge` value rather than
reusing `bearer`:

```ts
export type AuthKind = "hmac" | "ed25519" | "oauth2" | "bearer" | "bridge";
```

A `bearer` provider asks the *trader* for a token; MetaTrader has none to give. The distinction is
load-bearing for the UI rather than decorative: the connect form has to say that a third party will
receive the broker password, because a trader typing a broker password into a third party deserves to
know a third party is involved. `AuthSpec.serverSecrets` names `METAAPI_TOKEN` so the registry can
report the provider unconfigured without reading the value, and `createKeyUrl` is `null` because
there is no key to create.

**MetaTrader credentials are never exposed to the frontend.** The public descriptor projection
carries `authKind` and the field definitions, never a secret; the password field is `secret: true`
and is never rendered back; `METAAPI_TOKEN` never leaves the Edge Function, appears in no response
body, and `redactDeep` guards the error path so an adapter echoing a provider's copy of a request
cannot put it in a browser's network tab. No log line in `client.ts` takes a header object.

Three consequences.

**A 401 from MetaApi is our problem, not the trader's.** Everywhere else a 401 means a bad pasted
key; here the only thing in the header is FortaFlow's own token, so it means expired, revoked or
never configured. `translate()` replaces the default wording — which would send the trader off to
re-type a broker password to fix a server misconfiguration they cannot see — and marks the error
non-retryable, because waiting does not fix a revoked token. `readToken()` does the same for a
missing token, and avoids `requireCredential()` for that reason.

**The token cannot be narrowed.** MetaApi publishes no scopes, no roles, no per-account tokens and
no read-only variant; `auth-token` is the whole auth model on both its APIs. So the token *can*
call the trade endpoint on every account under the subscription. FortaFlow never does —
`client.ts` has no method parameter on any public function and no request body anywhere, and
`tests/architecture/testability.test.ts` fails the build if a mutating verb appears beside a
trading path — but the capability is real, and that is why the token is a server secret.

**One token makes the filtering a security boundary.** `GET /users/current/accounts` returns every
account under the subscription, not one trader's. `matchingAccounts()` filters it to the login and
server the connection supplied and to this descriptor's platform, and `matchesConnection()` fails
closed on a row missing either field. The `requireCredential` calls for `login` and `server` there
are not tidiness: the alternative to failing is matching everything, which hands one trader
another's brokers and logins.

## The investor password

The token cannot be narrowed. The trader's password can, and it is the only credential here
whose permissions can be reduced — so FortaFlow reduces it.

MetaTrader issues two passwords per trading account: a **master password**, which grants full
terminal access and can place orders, and an **investor password**, which grants read-only
access and whose orders the broker's own server refuses. Both see the full history and
balances. MetaApi accepts either at provisioning — its documentation says the password "can be
either investor password for read-only access or master password to enable trading features" —
so the trader chooses whether the forwarded credential is capable of trading at all.

FortaFlow asks for the investor password, and the `password` field's help text says so in those
words: not "you may use", but "use". A credential that *cannot* trade is a guarantee that survives a
bug in FortaFlow. Read-only enforcement inside this codebase is real (see
[`decisions.md`](./decisions.md) §2) but it is our code policing our code; an investor password
moves the refusal to the broker's server, where nothing we ship can undo it. Given that
`METAAPI_TOKEN` is full-access and unnarrowable, that is the only layer left which is not a promise.
`AuthSpec.requiredScopes` therefore carries `"Investor (read-only) password"` rather than a scope
name — MetaApi publishes no scopes, and naming the password serves the field's purpose exactly.

Where a broker offers no investor password the master password works and the connection is
flagged, not refused. MetaApi reports which was used through `investorMode`, and
`mapPermissions()` in `map/accounts.ts` maps it to `KeyPermissions.trade` in three states:

| `investorMode` | `trade` | Meaning |
| --- | --- | --- |
| `true` | `false` | An investor password was used. Trading is impossible at the broker |
| `false` | `true` | A master password was used. The credential is trade-capable |
| absent | `null` | MetaApi did not report. Not a synonym for "safe" |

The third row matters. `investorMode` is documented as g2-infrastructure only and is absent on
an account that has not finished deploying, so reporting `trade: false` from an unread field
would tell a trader their master password was safely read-only. `permissionWarnings()` says out
loud that FortaFlow could not confirm it, and a master-password connection gets a different
warning suggesting they reconnect with an investor password if their broker offers one. Neither
blocks the connection; the one that would — a credential that can withdraw — cannot arise, as
MetaApi has no endpoint that moves money and a terminal cannot initiate a withdrawal at all.

## What is readable

Both descriptors declare `forex`, `cfd`, `orders`, `openOrders`, `executions`, `positions`,
`balances`, `transactions`, `deposits`, `withdrawals`, `fundingPayments`, `instruments`,
`historicalBackfill`, `incrementalSync` and `serverTime`. MT5 adds `futures`, the one asset
class MT4 never had — MT4 brokers only ever offered CFDs over futures. `realtime` is absent
because MetaApi's streaming API needs a persistent socket and an Edge Function is a
request-scoped process that cannot hold one; `margin` is absent because every MetaTrader
account is leveraged and there is no second wallet to sync.

History is the unusual part. `GET /history-deals/time/...` does not return trades: it returns every
row MetaTrader wrote to the account's history in the window, and only two of the eighteen `type`
values are fills. The other sixteen are money movements — deposits, withdrawals, the broker's
commission sweep, swap rollovers, dividends on share CFDs, taxes, manual dealing-desk corrections.
On an exchange those sit behind four separate endpoints; here they are interleaved in one array
sharing an id space with the fills, which is why `map/deals.ts` returns two collections from one
input and handles all eighteen types. `balance` on the account header is the broker's arithmetic
over all eighteen, so a dropped type is a ledger that will not reconcile with the header.

Instruments are deliberately a subset on both platforms: enumerating symbol names costs 500 credits
and each specification 50, so specifying a two-thousand-symbol broker fully would cost 100,500 —
sixteen minutes of one account's entire per-minute budget, mostly on symbols the trader has never
touched. `MAX_SPEC_FETCHES` is 60, and `instrumentsForSymbols()` exists for the caller that knows
which symbols a history page actually mentioned.

### MT4 versus MT5

MT4 is not a subset of MT5 with fewer features; it is a different data model wearing the same
API. MetaApi presents a uniform schema over both, so MT4 responses arrive in MT5's shape
without a promise that every field is populated. Every MT4 behaviour in the adapter is
therefore *fallback* behaviour, triggered by what a response actually contains.

| | MT5 | MT4 |
| --- | --- | --- |
| Positions | First-class objects with their own tickets, open times and realised-so-far figures | No position objects. An open market order *is* the position; one ticket identifies both |
| Round-turn pairing | Deals carry `positionId`, so a round turn is reconstructible | No position id on a deal — a missing `positionId` is the signal to fall back |
| Netting/hedging | Either, and which one changes what the same history means | Always nets |
| Order types | Stop-limit and filling modes | Neither. Those columns stay empty rather than being filled with a plausible default |

`positions` is declared for MT4 anyway. The capability answers "can FortaFlow show this trader their
open exposure", and it can: `shouldSynthesisePositions()` and `positionsFromOpenOrders()` rebuild
positions from open market orders when the positions collection comes back empty on an account that
plainly has open trades. That path gives the correct symbol, size, direction and entry price, and
leaves floating P&L blank rather than guessing it. The loss is stated in the descriptor's
limitations, where a trader reads it, rather than hidden behind a capability they would read as
"open positions not supported".

### There is no permission introspection

`permissionIntrospection` is **not declared** on either descriptor, and the absence is a decision.
`account-information.investorMode` reports whether the *trader's* password is read-only, and it is
mapped. But it is g2-only, it is absent on an account that has not finished deploying, and —
decisively — it describes the trader's MT password, not the `METAAPI_TOKEN` that authorises every
call this adapter makes. That token has no scopes, no roles and no read-only variant. There is
nothing to introspect.

Stated honestly: FortaFlow cannot verify from MetaApi that its own credential is read-only, because
MetaApi offers no mechanism by which it could. The guarantee rests on the investor password,
enforced by the broker, and on the architecture test that greps this tree for mutating calls on
every commit. A capability flag is a static promise made once at registration; what MetaApi
supports is a per-account maybe. So the flag stays off and `KeyPermissions.introspected` carries
the per-account truth at runtime.

## Provisioning, and the states an account passes through

An account is not readable the moment a trader submits the connect form. Registering it starts a
terminal in a datacentre, logs it into the broker and downloads the account's history — seconds
to minutes, and longer the first time anyone connects to a given broker server. The write side
lives in `broker/metaapi.ts`, deliberately outside the integrations layer: the adapter cannot
create, deploy, undeploy or delete a MetaApi account, which is what makes "the integrations
layer never writes" a statement about the code rather than about intent.

Two hosts are involved. Provisioning — the registry of which accounts exist and where — is one
global host; reading an account is a *per-region* host, because the terminal runs in a specific
datacentre next to the broker. Asking the wrong region returns a 404 indistinguishable from a
deleted account, so `provisionedAccount().region` is authoritative and the adapter passes it to
`resolveHost()` rather than letting the default stand.

The provisioning row reports two fields that answer different questions:

| Field | Values | Question |
| --- | --- | --- |
| `state` | `CREATED`, `DEPLOYING`, `DEPLOYED`, `UNDEPLOYED`, `DEPLOY_FAILED` | Is a terminal running for this account? |
| `connectionStatus` | `CONNECTED`, `DISCONNECTED`, `DISCONNECTED_FROM_BROKER` | Has that terminal reached the broker? |

A deployed account is one MetaApi bills for; an undeployed one it does not, which is the
distinction the cost model below turns on. `deployAccount()` is called best-effort on connect and
before a failed sync, because MetaApi undeploys idle accounts on some plans and an undeployed
account answers 404 from the client API — which reads to the trader as "my history vanished".

### What the adapter does before an account is reachable

The first sync cannot run until the terminal is up, so the behaviour while it is not is designed
rather than incidental.

`verify()` returns `ok: false` in exactly one situation: the credentials are well-formed but no
MetaApi account matches this login and server, meaning the account was never registered. That is
a state the trader's own action resolves, so it is reported as a message about checking the
account number and the server suffix — not as an auth failure. A rejected *token* is a thrown
`auth` error and is never softened into `ok: false`, which is what lets the caller tell "MetaApi
said no" from "there is nothing here yet".

When an account does match, both follow-up reads are best-effort: `tryAccountInformation()` and
`trySkew()` swallow failures and return `null`, so a verification does not fail because a
terminal has not booted. The one exception is `isAuthFailure()`, which re-throws — a best-effort
read must never hide a rejected token. So a trader connecting an account that is still deploying
gets a successful connection, the accounts list from provisioning, `permissions.read: false`,
`trade: null`, and one warning: the account is still being prepared, it usually takes a minute or
two, and it needs nothing from them.

During sync, a 404 becomes a **retryable** `providerDown`. MetaApi documents the 404 on every
client endpoint as "MetaTrader account not found *or not provisioned yet*", the same status
covers a genuinely deleted account, and nothing in the body distinguishes them — both arrive as
`NotFoundError`. Retryable is the right guess: the transient case is overwhelmingly the common
one, and the permanent case terminates anyway when the job layer's attempt cap is reached.
Backwards, this bug fails a trader's very first sync and succeeds on the second press of the
button, which is the worst kind to have reported.

## Cost

MetaApi bills per provisioned account per month. No dollar figure appears in this document or
anywhere in this repository, and that is intentional: the rate changes, and a stale number in a
document is worse than none because someone will plan against it. **Read the current rate from
MetaApi's own pricing page at the time of deployment.** What follows is the shape of the bill,
which does not change.

```
monthly cost ≈ deployed_accounts × RATE_PER_ACCOUNT_MONTH
             + Σ(resource_slots beyond 1) × RATE_PER_EXTRA_SLOT
             + egress / data transfer
             − reserved-capacity discount at scale
```

`RATE_PER_ACCOUNT_MONTH` dominates everything else. `resourceSlots` on the provisioning row is 1
unless a broker demanded more to provision the account, and MetaApi prices extra slots
separately. Reserved capacity — committing to a block of accounts ahead of time for a lower unit
rate — is offered at scale, which changes the coefficient but not the shape.

| Connected accounts | Monthly bill |
| --- | --- |
| 100 | `100 × RATE` |
| 500 | `500 × RATE` |
| 1,000 | `1,000 × RATE`, the point at which reserved capacity is worth pricing |
| 10,000 | `10,000 × RESERVED_RATE`, negotiated — the per-account rate is the only term worth negotiating |

The table is deliberately boring, and that is the finding: cost is linear in connected accounts
with no volume break that arrives for free, so the only two levers are the rate and the count.

### Cost scales with accounts connected, not with syncs run

This is the single most important economic fact about this provider, and it inverts the intuition
every other provider in this layer builds. An exchange costs nothing to hold a connection to: a
trader who connects a Binance key and never returns costs FortaFlow nothing until a sync runs,
and a sync costs one request against a free rate limit. Cost there is a function of *activity*. A
MetaApi account is a running terminal in a datacentre, and it stays deployed whether or not
anybody reads it, because the terminal has to remain logged into the broker to keep history
synchronised — that persistence *is* the product. So an account connected in January and never
looked at again bills every month at the same rate as an account synced hourly — hourly being
the arithmetic here, not a cadence this deployment runs. Cost here is a
function of *accounts*: syncing more often is close to free, connecting one more trader is not.

Three consequences, none of them obvious from the code:

- **Sync frequency is not the cost lever.** Tuning the schedule to save money optimises the wrong
  term. Rate-limit pressure is a real constraint on frequency, but it is a capacity constraint,
  not a billing one. Note that there is no schedule to tune in this deployment: nothing but an
  open browser tab drives the queue, so frequency is bounded by attention rather than by cron or
  by cost.
- **Abandoned accounts are pure loss.** A trader who churns but whose connection is never removed
  bills forever. `deleteAccount()` on disconnect exists for two reasons and billing is the
  second; the first is that MetaApi, not FortaFlow, holds that trader's broker password, and
  leaving it live on a third party the trader believes they disconnected from is the worse
  failure. Undeploying idle accounts, or deleting and re-registering on next use, is the
  available mitigation — at the price of a re-provisioning wait, and a password FortaFlow no
  longer has to re-provision with.
- **Free-tier and trial users are the expensive ones.** A trader on a plan that does not cover a
  per-account monthly fee still costs one from the moment they connect.

### The other budget: CPU credits

Separate from money, MetaApi meters CPU credits in four simultaneous windows — 1,000 per second,
6,000 per minute, 18,000 per hour and 43,200 per six hours — each multiplied by the number of
accounts deployed, so quota grows with the fleet and the smallest fleets are the most constrained.
`RateLimitProfile` declares the per-minute bucket, the one a burst hits first, and the notes carry
the rest. The longer windows cannot be expressed in a limiter at all: 43,200 per six hours is 2
credits a second against 1,000 in the short window, and honouring that means choosing how often to
sync rather than how fast to send. It is a scheduling constraint, and the reason sync frequency has
a ceiling even though frequency is free in money terms — a ceiling nothing in this deployment comes
near, because there is no scheduler here to set a cadence with in the first place. What bounds a
trader's sync frequency today is how long they leave the page open: the queue advances only while
the app is polling `run-jobs`. So the credit windows above describe the constraint a scheduled
deployment would have to respect, not one that is currently being exercised.

The costs are copied from MetaApi's rate-limit page into `CREDITS` in `client.ts` rather than
estimated: 50 for a flat read, 500 for the whole symbol list, and `75 + rows × 0.65` for a history
page — so a full 1,000-row page is 725, fourteen times a flat read. `historyCredits()` prices every
page before `acquire()`, charging the requested `limit` rather than the rows returned, because a
limiter reserves before the response exists and one that under-reserves produces the 429 it was
installed to prevent. There is no remaining-credit header; what a 429 carries instead is
`recommendedRetryTime`, an absolute ISO datetime rather than a seconds offset. Read as a duration it
yields a wait of about fifty-four years, which in a log looks exactly like a stuck job, so
`retryAfterMs()` differences it against the injected clock and bounds it to six hours.

## Failure modes a trader will actually hit

| What happened | Where it surfaces | What FortaFlow says and does |
| --- | --- | --- |
| Broker rejects the login or password (`E_AUTH`) | Connect, from `provisionAccount()` | "The broker rejected that login and password. If you are using your investor (read-only) password, check it has not been reset — changing the master password clears it." The account is not registered, so nothing is billed |
| Server name not recognised (`E_SRV_NOT_FOUND`) | Connect | Tells the trader to copy the name exactly as MetaTrader shows it in File → Login to Trade Account, including the part after the dash. Suffixes are the usual cause: `ICMarketsSC-Live04` and `ICMarketsSC-Live` are different servers |
| Two-factor authentication on the account (`ERR_OTP_REQUIRED`) | Connect | Explains that a connection like this cannot answer an OTP prompt, and that a separate investor password without 2FA is the usual way round it |
| Broker demands a password change (`E_PASSWORD_CHANGE_REQUIRED`) | Connect | Tells the trader to sign in with MetaTrader once, set a new password, then reconnect |
| Broker settings still being detected (202) | Connect | "Your broker's settings are still being detected… press Connect again shortly." `findAccount()` runs first so the retry cannot create a second billable copy of the account |
| No matching account registered yet | `verify()` | `ok: false` with a message about the account number and server suffix. Not an auth failure, because the trader's own action resolves it |
| Account not yet deployed | `verify()`, and 404 during sync | Verification succeeds with a warning that the account is still being prepared and needs nothing from them. Sync raises a retryable `providerDown` saying MetaApi has not finished preparing the account and that the sync will pick up on its own |
| Broker server unreachable | 404 or `DISCONNECTED_FROM_BROKER`; transport failures as `network` | Retryable at both layers. `deployAccount()` is called before a failed sync in case the account was undeployed while idle. The trader's existing history stays visible; only the newest window is missing |
| Investor password rotated at the broker | Silently: the terminal stops logging in, so client reads 404 while provisioning still lists the account | This is the worst failure mode in the provider, because a rotated password looks like a slow account. Nothing in FortaFlow holds the password to retry with, so the fix is for the trader to disconnect and reconnect with the new one. Note that changing the master password clears the investor password at most brokers, so a trader who rotates one has rotated both |
| Wrong region | 404 on every client read, indefinitely retried | Not visible as a misconfiguration, which is why the region comes from `provisionedAccount().region` and never from a guess |
| `METAAPI_TOKEN` missing, expired or revoked | 401/403, or `readToken()` before any request | Non-retryable, and worded as a server-side problem that has been reported — explicitly not as something wrong with the trader's account, because re-typing a broker password cannot fix it |
| Credit budget exhausted | 429 | Rate-limited with the wait taken from `Retry-After`, else `recommendedRetryTime` differenced against the clock, else one second. Bounded to six hours |
| A response that is not the array it should be | Any list endpoint | `dataIntegrity`, not retried, naming the endpoint — rather than "positions.map is not a function" from inside a mapper, which names the wrong file and the wrong bug |

## Where things live

| Path | Owns |
| --- | --- |
| `providers/metatrader/descriptor.ts` | The two descriptors, the auth spec, the connect fields, the rate-limit profile, the trader-facing limitations |
| `providers/metatrader/client.ts` | GET-only MetaApi access, both hosts, credit pricing, error translation, `Retry-After` |
| `providers/metatrader/adapter.ts` | The `ProviderAdapter` implementation, account matching, per-job caches, pagination |
| `providers/metatrader/map/` | Accounts and permissions, deals into executions and transactions, orders, positions, instruments |
| `providers/metatrader/payloads.ts` | MetaApi's response shapes, as documented |
| `providers/metatrader/symbols.ts`, `scalars.ts` | Symbol parsing and instrument kinds; defensive number and date coercion |
| `broker/metaapi.ts` | The write side: provisioning, deploy, delete. Not reachable from the integrations layer |
