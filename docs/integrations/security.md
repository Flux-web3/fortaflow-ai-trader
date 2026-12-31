# Integration layer — security

What protects a trader's credentials and a trader's data, and why each protection is shaped the way it is.
Read this before changing `core/crypto.ts`, `core/errors.ts`, `0008_integrations.sql` or `CredentialForm.tsx`.

Neighbouring ground, owned elsewhere and not restated:

- [`decisions.md`](./decisions.md) §2 — why read-only is not the same rule as "no POST", and why conflating
  them would force us to invent endpoints that do not exist.
- [`schema.md`](./schema.md) — the per-table RLS posture as a property of the schema.
- [`testing.md`](./testing.md) — how the tests named below are run.

## 1. Three tiers of access, one of them implemented

Every venue sells API access in three separable tiers:

| Tier           | What the holder can do                             | Implemented |
| -------------- | -------------------------------------------------- | ----------- |
| READ DATA      | List orders, fills, positions, balances, transfers | Yes         |
| EXECUTE TRADES | Place, amend or cancel an order                    | No          |
| WITHDRAW FUNDS | Move funds off the venue, or between wallets       | No          |

FortaFlow is a journal, so it needs only the first. The separation matters because a leaked read-only key costs a
trader their privacy while a leaked trading or withdrawal key costs them their money, so the second and third
tiers are not merely unused but structurally unreachable.

**Contradicting read-only is a compile error.** `core/capabilities.ts` types `readOnly` on `ProviderDescriptor`
as the literal `true`, not as `boolean`. There is no legitimate value of `false`, so the type does not offer one,
and an author who thought their provider was the exception would have to edit that line to ship — which turns a
policy discussion into a build failure and a diff that names itself in review. `PublicDescriptor` repeats the
literal and `toPublicDescriptor()` writes `readOnly: true` outright rather than copying the field, so what the
browser receives cannot be weakened by a descriptor either.

**No adapter reaches a mutating endpoint**, which is the other half — a literal type constrains what a provider
may _claim_, not what its client code does. `tests/architecture/testability.test.ts` reads the source text of
every file under `integrations/` and fails the build where a quoted mutating verb (`"POST"`, `"PUT"`, `"DELETE"`)
shares a line with an order, trade, transfer or withdrawal path: `/order`, `AddOrder`, `CancelOrder`,
`/Withdraw`, `asset/transfer` and the rest of `FORBIDDEN_MUTATION`. Both conditions are required because
Kraken's private reads are POST-only — `decisions.md` §2 owns that argument — and exactly one `method: "POST"`
exists under `providers/` today, in `providers/kraken/client.ts`, on that signing path. The check is
comment-aware in both directions and self-tests each way, so a note about _not_ implementing `AddOrder` cannot
fail the build and comment-stripping cannot hide a live URL.

## 2. Least privilege: ask for less, then check what was given

Not calling a dangerous endpoint is not the same as not holding the right to one: a key with withdrawal
permission is a liability from the moment it is stored. So two further things happen.

**We ask for the narrowest scopes, in the provider's own words.** `AuthSpec.requiredScopes` lists the permissions
the trader should tick, phrased as their provider phrases them, so the help text matches the checkboxes in front of
them: `["view"]` for Coinbase, `["Investor (read-only) password"]` for MetaTrader — a password rather than a scope,
because that is how the platform expresses the same idea. Bybit's,
`["Read-only", "ContractTrade", "Spot", "Wallet"]`, is wider than it looks: those are the permission-group names
Bybit's own `/v5/user/query-api` reports back, `Wallet` being the group its balance and ledger reads live in. No
trading or withdrawal scope is requested from any provider.

**`verify` reports what a key can actually see, before anything is stored.** It is deliberately the only action
accepting raw credentials in a body, and deliberately separate from connecting: it builds an adapter, calls
`adapter.verify()`, and persists nothing. A mistyped key is reported before a row exists, and an
over-permissioned key can be refused before it has ever been written down. `KeyPermissions` in `core/types.ts`
carries the answer — `read`, `trade`, `withdraw`, `transfer`, the provider's verbatim `scopes`, and
`introspected`. The three permission flags are `boolean | null`, and `null` is not `false`: "we cannot tell" is
honest, "no withdrawal permission" when nobody was asked is not, and the UI must not render them alike.

Bybit is the worked example. It declares `permissionIntrospection`, maps a `Wallet` group containing `Withdraw`
to `withdraw: true`, and then _fails_ verification — `ok` is literally `!permissions.withdraw`. A warning would
not do: a key that can trade but not withdraw is usable and worth warning about, while a key that can withdraw is
a refusal. MetaTrader shows the discipline the flag needs, because MetaApi can report whether the trader's own MT
password is read-only but says nothing about the `METAAPI_TOKEN` that actually authorises every call and has no
scopes at all — so the descriptor leaves the capability off and lets `introspected` carry the truth at runtime.

## 3. Credentials are sealed before they reach Postgres

`core/crypto.ts` is the only thing in the layer that encrypts anything, and every credential a provider needs —
API key, secret, passphrase, OAuth refresh token, MetaTrader investor password — goes through it. AES-256-GCM
with a 96-bit IV and a 128-bit tag, via Web Crypto's `crypto.subtle`; a sealed row is three columns, base64
`ciphertext` (ciphertext‖tag exactly as `crypto.subtle.encrypt` returns it), base64 `iv`, and `key_version`. GCM
rather than CBC plus a separate MAC, because a tampered ciphertext must fail on decryption rather than yield
plausible rubbish that is then signed and sent to an exchange — composing the two by hand is where that class of
bug lives.

**A fresh random 96-bit IV per seal**, twelve bytes being GCM's native nonce size, stored beside the ciphertext
because it need only be unique. Reusing one under a single key is not a weakness but a break: two ciphertexts
under one nonce leak the XOR of their plaintexts and permit forgery.

**The connection id and the key version are bound in as authenticated data**, which the file calls its most
important line. Encryption stops an attacker reading a credential; it does nothing to stop one _moving_ it.
Someone with write access to the table but not the key can copy a sealed blob into another row, and without AAD
binding it still opens — sync then runs the victim's key under the attacker's `user_id` and writes the victim's
trades where the attacker can read them, without their ever learning the secret. Because the AAD is
`fortaflow.integrations.credential.v1:connection:<id>:key:<version>`, a relocated blob is a tag failure instead,
and binding the version does the same in the time dimension. `sealCredential` seals the whole credential object
as one blob rather than a column per field, so the fields are authenticated together and an attacker cannot swap
one connection's secret in beside another's key.

**The key arrives as an argument.** `config.ts` reads `INTEGRATIONS_ENCRYPTION_KEY`, base64-decodes it and hands
the bytes to `createKeyring`; `core/crypto.ts` never touches `Deno.env`, so one place in the tree reads the
secret and the module stays testable with a known key. It also consumes what it is given: `importCredentialKey`
and `createKeyring` **zero the array they are handed**, because the imported `CryptoKey` is non-extractable and
that guarantee is worthless while a plain byte array of the same bytes is still reachable from a scope some error
serialiser might walk. The material is therefore single-use, which is why `loadKeyring()` decodes afresh on every
call — a module-level cache would work once and then import thirty-two zero bytes, which no length check can
detect, and what does detect it is `core/crypto.ts` rejecting an all-zero key outright.

**`open()` failures are indistinguishable.** Wrong key, wrong connection id, unknown version, tampered tag, bad
base64, wrong IV length, non-UTF-8 plaintext, plaintext that is not a flat JSON object — all raise the same
`CredentialSealError`, same message, no `cause`. Anything else is a decryption oracle: distinguishing "wrong
AAD" from "bad tag" confirms which connection a stolen blob belongs to, the fact the AAD exists to protect.

### `key_version`, and what rotation involves

`key_version` is not a number an operator maintains: it is `SHA-256(label ‖ key)` truncated to twelve hex
characters, the label being a fixed domain separator so the published value is not a bare hash of the key.
Deriving it rules out both halves of the obvious mistake — bumping the number without changing the key, changing
the key without bumping the number — each of which silently produces rows that can never be opened. The column
is `text not null` with **no default** and `check (key_version ~ '^[0-9a-f]{12}$')`, because a default would let
a row be written without saying which key sealed it, and `open()` would then have to try every key in the ring,
which is the oracle shape above.

The keyring holds at most two keys — `current`, which seals, and `previous`, which only opens — so rotation never
leaves a credential unreadable and no trader is asked to reconnect. Generate one with `openssl rand -base64 32`;
in a single deploy, move the old value to `INTEGRATIONS_ENCRYPTION_KEY_PREVIOUS` and set the new one as
`INTEGRATIONS_ENCRYPTION_KEY`, both together so there is no window with only one present. Rows re-seal as a side
effect of being touched — `needsResealing(sealed, keyring)` is true exactly when a row's version is not the
current one — and the previous key is unset only once
`select count(*) from provider_credentials where key_version = $outgoing;` reaches zero, the outgoing fingerprint
being what `keyringVersions()` reports. Gated on the count rather than a date because a connection nothing ever
syncs never re-seals on its own, and retiring the key under such a row breaks it silently; `key_version` is
indexed so that count is not a table scan.

**Status, because it is invisible from the code above.** `sealCredential`, `openCredential` and `loadKeyring`
have no callers anywhere in the repository. The Edge Function implements two actions, `providers` and `verify`,
and neither persists anything, while `integrationService.ts` already calls a `connect` action that does not
exist server-side yet. Nothing is written to `provider_credentials` today, so everything above is a guarantee
the module offers rather than one the deployment exercises.

## 4. `provider_credentials` has RLS enabled and no policy at all

This is the line in the migration most likely to be "fixed" by someone acting in good faith.
`0008_integrations.sql` gives `provider_credentials` `enable row level security` alongside the other ten tables,
and then never writes a `create policy` for it. RLS on with nothing permitted is deny-all: every request made
with the publishable key — which is compiled into the JavaScript every visitor downloads — matches zero rows, for
`select`, `insert`, `update` and `delete` alike. Only `service_role` bypasses RLS, and that key exists solely
inside the `integrations` Edge Function. That is the whole access model: reachable from server code, unreachable
from anything a browser holds, with no predicate to get wrong.

Adding a policy here is not a loosening, it is a bug — it would make sealed secrets and OAuth refresh tokens
readable by anyone holding the publishable key alongside any session. Because an absence is hard to review,
`tests/security/tenancy.test.ts` asserts it directly, and separately asserts that `key_version` is stored,
constrained and has no default. Even sealed, the row stays out of reach: `key_version` reveals which key sealed a
trader's credential, and roughly when it last changed.

## 5. Tenant isolation

The requirement is that a trader never reaches another trader's connections, accounts, orders, executions,
positions, balances, transactions, credentials or sync state. Two layers carry it, either one failing being a
breach on its own, and **layer one is RLS**: ten tables carry exactly one policy each, in one shape.

```sql
create policy "read own rows" on public.provider_orders
  for select using ((select auth.uid()) = user_id);
```

All ten are `for select` and nothing else; there is no insert, update or delete policy anywhere in the set.
Every row is written by the sync engine under `service_role` from what a provider actually reported, so a client
write could only ever be fiction — and a fabricated fill would be indistinguishable from a real one in the
trader's own performance statistics. The subquery form `(select auth.uid())` is used rather than a bare
`auth.uid()` because it lets the planner hoist the call out of the per-row loop and evaluate it once, where the
bare form is a function call per row; on a history table of a hundred thousand fills that is the difference
between a page that loads and one that times out. The two mean the same thing, and the subquery is the house
idiom — migration 0006 uses it too.

`provider_connections` was the exception and is no longer. An earlier draft gave it `for all`; the predicate
held, so it was never a cross-tenant hole, but it let a client fabricate a `status = 'connected'` row that never
went through the connect flow. It is `for select` now, with the wider policy dropped first and the INSERT and
UPDATE refusals pinned as regression tests. Nothing is lost: connect, verify, sync, reconcile and disconnect are
all function-mediated under `service_role`, and `src/` contains no reference to any `provider_*` table. (§14's
heading comment in the migration still describes the old posture; the policies are authoritative.)

**Layer two — the service role**, which no policy constrains at all. Since migration 0031, triggers on the
`provider_*` and `connector_*` tables refuse a row whose owner is not the connection's owner, and any row for a
disconnected connection, for this role too. Before the database is reached, the guard is an explicit `user_id`
filter on every query, which is what `ScopedRepo` makes unforgettable: `Repo.scoped(userId)` is the handle the
request path gets, `Repo.service(reason)` demands a reason string so a cross-tenant operation is visible in a
diff, and `InMemoryRepo` counts service calls so a test can assert `repo.serviceCalls === 0`. The tenancy filter
is applied **last** — `{ ...where, ...this.tenancy }` — so a caller-supplied `user_id` cannot override it. That
ordering was a live defect once: reversed, `repo.scoped(alice).select("provider_orders", { user_id: bob })`
returned Bob's rows, and `insert` and `upsert` let a request body claim another trader's id. A scoped handle asked
about another user now throws, because the question is never legitimate.

`tests/security/tenancy.test.ts` covers both layers on every commit, per table rather than by sample: the value is
catching the one table where a policy was forgotten, and that table is by definition the one a sample misses.

## 6. What happens to a secret while it is in the browser

`src/components/integrations/CredentialForm.tsx` is the only place a trader's API secret exists in plaintext on
their own machine, and the rule it is built around is that a typed credential reaches
`integrationService.connect` and goes nowhere else: not into React state, not into a query cache, not into
`localStorage`, not into a URL, not into a log, and never echoed back for display.

Controlled inputs cannot meet that rule, because a controlled input holds its value in component state by
definition, and from there the secret is in the React tree, in every re-render, and in any devtools inspection. So
**the inputs in this form are uncontrolled on purpose.** Values live only in the DOM nodes, are read once inside
the submit handler, are handed to the service, and the nodes are wiped. What state does track is one boolean per
field — whether it has anything in it — so the submit button can stay disabled until the required fields are
filled, and a boolean cannot leak a key.

Four consequences look like omissions and are not. `onSubmit` calls `preventDefault` and the form has no
`action`, so a stray Enter cannot turn these fields into a query string in the address bar. `autoComplete="off"`
sits on the form and on every field, so a password manager does not offer to store an exchange secret and later
autofill it elsewhere. Nothing is logged on the failure path, one `console.error(error)` here being enough on
some providers to put the key in a browser console. And there is no "show" toggle, which would mean a
screen-shared or recorded window contains a live secret. Nor are the fields always cleared: on success, and on a
rejection meaning the credential itself is wrong, they are wiped, but on a retryable failure they are left alone,
because making someone re-paste a sixty-four-character secret to retry something that was never their fault is
how people start keeping keys in a text file. The server half of the same rule is `AuthField.secret`, which
instructs every layer a field passes through: the browser masks it, the function never echoes it, the logger
never prints it, and `core/crypto.ts` encrypts it. A new secret input that omits the flag is a field that may
appear in a log line.

## 7. Redaction

`core/errors.ts` strips anything key-shaped out of a string. It is the last line of defence, not the first —
nothing logs a header value, a request body or a full URL — but a provider's error message sometimes quotes our
request back, an exception from `fetch` can contain the URL it was given, and a signed query string carries a
live HMAC.

`redact(input)` makes four passes: a named value in a query string or form body, a named value in JSON, a
`Bearer`/`Basic`/`Token` header value, and a bare high-entropy run of thirty-two characters or more with no label.
Ten names — `key`, `secret`, `token`, `password`, `passphrase`, `signature`, `sign`, `authorization`, `auth`,
`credential` — are matched case-insensitively and as substrings, so `apiKey`, `X-MBX-APIKEY`,
`OK-ACCESS-PASSPHRASE` and `refresh_token` are all caught by four of them. The over-eagerness is the point:
redacting a field that did not need it costs a log line some detail, while missing one puts a live credential in a
retained log. The field _name_ survives and only the value is replaced, because `signature=<redacted>` answers the
usual question — was it sent at all. Hyphens are excluded from the bare-blob class so a UUID survives, MetaApi
account ids being UUIDs that are not secrets. `redactDeep(value)` does the same for structured fields, recursing
to a depth of six and redacting any value whose _key name_ is secret-shaped whatever its type, which catches a
credential arriving as a number.

**Redaction has to happen at construction, not only at logging.** `toWire()` returns
`{ error: this.message, kind, retryable }`, and `this.message` is **not** passed through `redact()` on the way
out — that string is what the trader's browser receives. `toLog()` does redact, so the log side is covered, but
any text interpolated into a message reaches the client verbatim. The factories taking caller-supplied detail
therefore redact as they build the sentence: `badRequest(detail)`, `dataIntegrityError(detail)` and
`fromHttpStatus(..., providerMessage)` all interpolate `redact(detail)`. A new factory that accepts free text and
forgets is a leak with no test protecting it, and it is the first thing to look for in a diff here. `toWire()`
also omits `providerCode` and `cause`, a `cause` being able to carry a URL with a signature in it, which is how a
secret ends up in a browser's network tab.

## 8. What this does not protect against

A security document that lists only its wins is misleading, so:

- **A compromised `service_role` key.** `core/crypto.ts` says so in its own header: that attacker has already won.
  They read every table, and while sealed credentials stay sealed without `INTEGRATIONS_ENCRYPTION_KEY`, both
  secrets live in the same Edge Function secret store, so one compromise is likely to be both. Key custody and
  deploy access mitigate this; nothing in this layer does.
- **A malicious or careless deployment operator.** Anyone who can deploy the function can log a decrypted
  credential or read the encryption key out of the secret store. The architecture tests constrain a diff, not a
  human with production access.
- **A provider-side breach.** If an exchange leaks its own key database, our scoping and our encryption are
  irrelevant to that event. What limits the damage is that the key we hold can only read.
- **A trader handing us an over-permissioned key.** We refuse a key we can _see_ holds withdrawal rights, but where
  a provider exposes no introspection — MetaTrader being the clear case — we cannot tell, and a full-access key
  will be accepted. Binding the key to our egress addresses is the real mitigation, and only the trader can do it.
- **Unbounded verification attempts.** Nothing in the `verify` handler rate-limits it and each attempt reaches the
  provider, so the lock-out risk falls on the trader's own account rather than ours.
