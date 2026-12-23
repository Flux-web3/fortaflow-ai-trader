# Supabase setup

Everything in here is Supabase-side setup — settings that live in the project
rather than in this repository, plus three Edge Functions to deploy. The app's code
for all of it is already written; until these are done, the affected sign-in
buttons, the `/accounts` page and every backtest fail.

Project ref: `mviixxdgkwjbkqnsozkr` (the host in `VITE_SUPABASE_URL`). That value
and the anon key are public by design — they are compiled into the JavaScript every
visitor downloads. The `service_role` key is not, and must never appear in `.env`
or in this file.

## Migrations

Run in order, from the SQL Editor (New query → paste → Run). All are idempotent.

**Every file in the table below is applied to the live project as of 2026-08-22** —
`0001`–`0004` by hand in the SQL Editor, `0005`–`0007` by `supabase db push`. The
table is the install order for a fresh project, not a to-do list.

| File                                         | What it does                                                                                                                                    |
| -------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| `0001_initial_schema.sql`                    | Tables, RLS policies, the `on_auth_user_created` trigger                                                                                        |
| `0002_profile_hardening.sql`                 | Stops a profile failure aborting signup                                                                                                         |
| `0003_profile_name_derivation.sql`           | Readable display names and two-letter initials                                                                                                  |
| `0004_account_equity_and_strategy_names.sql` | ✅ Run. `profiles.starting_equity`, plus a `strategy_name` snapshot on `journal_entries` and `alerts`                                           |
| `0005_trading_preferences.sql`               | ✅ Run. Stores the onboarding answers — markets, styles, risk-per-trade, and the free-text "Other"                                              |
| `0006_broker_connections.sql`                | ✅ Run. `broker_connections`, `broker_trades`, `broker_credentials` — see [section 4](#4-connected-trading-accounts-metatrader-4-5-and-ctrader) |
| `0007_backtest_diagnostics.sql`              | ✅ Run. `backtests.diagnostics` — what a run actually tested, now that runs replay real bars. See [section 5](#5-price-history-for-backtests)   |

`rollback/0001_rollback.sql` drops everything `0001` created. It is for a failed
first install, not for a project with data in it.

**It lives outside `migrations/` deliberately — do not move it back.** The Supabase
CLI applies every file in `migrations/` in sorted order, and it derives a version
from the numeric prefix, so `0001_rollback.sql` parsed as version `0001` — a
duplicate of `0001_initial_schema.sql` — and sorted immediately after it (`i` <
`r`). A `supabase db push` against a project whose migration history is empty — which
this one's was until 2026-08-22, because `0001`–`0004` were applied by hand in the SQL
Editor and that records nothing in `supabase_migrations.schema_migrations` — would
therefore create the schema and then drop it, cascade, with all data in it, before
applying 0002 onward to the wreckage. Repairing the history closed that particular
window, but the file still does not belong in `migrations/`: any future project, reset
or restore reopens it. Keeping teardown SQL in a directory a deploy tool sweeps is the
whole of that bug; `rollback/` is the fix.

### Using the CLI instead of the SQL Editor

The CLI is installed as a dev dependency (`supabase` in `devDependencies`), so it is
`bunx supabase …` — there is no global binary and `npm i -g supabase` is not a
supported install. `supabase/config.toml` exists as of 2026-08-22.

**The SQL Editor is still the right tool for a single pending migration.** It needs
no login and no database password, and it cannot touch a file you did not paste.
The CLI is worth setting up for the future, but it is more steps, not fewer.

The migration history is the thing to get right before pushing. **This was done on
2026-08-22 and does not need repeating** — the sequence is recorded here because it is
what a second project, or a restored one, would need. `supabase_migrations.schema_migrations`
started **empty**, because every migration up to `0004` was pasted into the SQL Editor,
which records nothing; a fresh `db push` therefore considered all seven files pending
and would have replayed `0001` over a live schema. Tell the remote what is already
applied, then confirm with a dry run before pushing:

```bash
bunx supabase login
```

```bash
bunx supabase link --project-ref mviixxdgkwjbkqnsozkr
```

```bash
bunx supabase migration repair --status applied 0001 0002 0003 0004
```

```bash
bunx supabase db push --dry-run
```

**Run all of these from the project directory,** not from your home directory. `link`
succeeds anywhere — it only writes `supabase/.temp/` — but `repair` globs
`supabase/migrations/0001_*.sql` relative to the working directory and fails with
`file does not exist` if you are in the wrong one. That error is about your shell's
location, not about the migration.

**Read the dry-run output before going further.** It must not name `0001`; if it does,
the repair did not take — stop, because pushing would replay the initial schema. Only
then:

```bash
bunx supabase db push
```

`--skip-vault` is worth adding: `db push` updates vault secrets from `config.toml`
first unless told not to, and `[db.vault]` here is commented out, so there is nothing
to sync and no reason to let it try.

The four-digit `0001_…` prefixes are not the CLI's canonical
`YYYYMMDDHHMMSS_…` form, and the open question was whether it would recognise them as
versions at all. It does: the dry run listed them, `repair` accepted them, and
`migration list` now reports a remote version for each.

**`db push` cannot push a subset.** There is no `--to-version` flag; it applies every
migration missing from the remote history. When `0008_integrations.sql` had to be held
back on 2026-08-22, the only way was to move the file out of `migrations/` for the
duration of the push and put it back afterwards.

**Do not run `supabase config push`.** `config.toml` here is the CLI's stock template
for local development; it is not a description of this project. The live auth
configuration — custom SMTP through Brevo, Google enabled, confirmations on, the
redirect allowlist, the 60-second resend interval — was all set by hand in the
dashboard and is documented in the sections below. Pushing the template would
overwrite that with defaults.

### Live schema state, verified 2026-08-22

Re-checked against the live project by selecting each column through PostgREST with
the public anon key. `[]` is the passing answer: it means the column resolved and
row-level security simply matched no rows for an anonymous caller.

```bash
curl -s -H "apikey: <VITE_SUPABASE_ANON_KEY>" -H "Authorization: Bearer <VITE_SUPABASE_ANON_KEY>" \
  "https://mviixxdgkwjbkqnsozkr.supabase.co/rest/v1/profiles?select=markets&limit=1"
```

| Probed                                                                              | Answer                     |
| ----------------------------------------------------------------------------------- | -------------------------- |
| `profiles.starting_equity`, `journal_entries.strategy_name`, `alerts.strategy_name` | `[]` — **0004 is applied** |
| `profiles.markets`, `profiles.styles`, `profiles.risk_pct`                          | `[]` — **0005 is applied** |
| `broker_connections`, `broker_trades`, `broker_credentials`                         | `[]` — **0006 is applied** |
| `backtests.diagnostics`                                                             | `[]` — **0007 is applied** |

`0005`–`0007` were applied by `supabase db push` on 2026-08-22, after the migration
history was repaired (see above). `supabase migration list` now shows a remote
version for `0001`–`0007`.

The write path was probed separately, because it is the one that failed in practice:
a `PATCH /profiles?id=eq.<uuid>` sending `markets`, `styles` and `risk_pct` returns
`204` rather than `PGRST204`, which is what confirms PostgREST's **schema cache** —
not just the catalogue — knows the columns. A push does not always reload that cache
immediately; if a freshly applied column still reports `PGRST204`, the cache is the
thing to suspect, not the migration.

**Three different errors mean the same thing,** which is worth knowing when reading a
bug report rather than a query:

- `42703 column … does not exist` — a `select` naming a missing column.
- `PGRST204 Could not find the 'markets' column of 'profiles' in the schema cache` —
  an `update` writing one. This is the wording a user sees, because onboarding writes
  these columns rather than reading them.
- `PGRST205 Could not find the table … in the schema cache` — the table itself is
  absent, i.e. a whole migration is missing rather than a column.

**One loss from `0005` is not recovered by applying it.** Any account that completed
onboarding while the columns were missing stored none of its three answers, and the
defaults (`markets '{}'`, `styles '{}'`, `risk_pct 1`) are indistinguishable from a
deliberate choice. Those users are not re-asked: `AuthGate.tsx` only redirects to
`/onboarding` while `onboarded` is false, and it was set to true regardless because
`onboarding.tsx` treats the preferences write as non-fatal. `/settings` edits starting
equity only, so there is no screen on which to supply them either — its meta
description claims otherwise. Recovering an affected account means either resetting
`profiles.onboarded = false` for it or building the missing Settings UI.

---

## Status as verified 2026-08-20

Read from `GET /auth/v1/settings`, which reports this project's live auth config:

| Setting              | Value   | Needs action                                 |
| -------------------- | ------- | -------------------------------------------- |
| `external.email`     | `true`  | —                                            |
| `external.google`    | `true`  | Done — [Google is enabled](#3-google-10-min) |
| `external.apple`     | `false` | No — Apple sign-in was dropped, see below    |
| `mailer_autoconfirm` | `false` | Done — confirmation is on                    |
| `disable_signup`     | `false` | —                                            |

Google flipped to `true` on 2026-08-20 and was checked past the settings endpoint:
`GET /auth/v1/authorize?provider=google` answers `302` to
`accounts.google.com/o/oauth2/v2/auth` carrying a real `client_id`, a
Supabase-callback `redirect_uri` and only the `email profile` scopes.

**Apple sign-in is deliberately not offered.** It was removed from the app on
2026-08-21 rather than finished, for three reasons that are all Apple's rather
than ours: it requires a paid Apple Developer membership ($99/year) where Google's
equivalent is free; its client secret is a JWT that Apple caps at six months, so
sign-in breaks on a timer with no code change and no warning; and when a user
picks _Hide My Email_ Apple hands over a `@privaterelay.appleid.com` address,
which cannot be matched against that person's existing email or Google identity —
so the same human silently ends up with two workspaces and no way to merge them.
`external.apple` staying `false` is the intended state, not an outstanding task.

`mailer_autoconfirm` reads backwards: `false` means confirmation is **on**. It was
`true` on 2026-08-18 and has since been switched, so new signups now have to prove
they can read the inbox.

To re-check at any time, without a dashboard login. The header is required — the
endpoint returns `"No API key found in request"` without it — and the key is the
same public `VITE_SUPABASE_ANON_KEY` from `.env`:

```bash
curl -s -H "apikey: <VITE_SUPABASE_ANON_KEY>" https://mviixxdgkwjbkqnsozkr.supabase.co/auth/v1/settings
```

What it cannot tell you: which email template is in use, and whether custom SMTP
is configured. Both matter, and both are step 2 below.

The app reads this same endpoint before starting an OAuth redirect, so while a
provider is off its button explains that instead of failing. See
`getEnabledProviders` in `src/lib/supabase/client.ts` for why the check has to
happen before the redirect rather than after it.

### Testing signups, now that confirmation is on

Use a real mailbox you control, or a Gmail `+tag` alias — which routes to your inbox
and counts as a distinct account, so you can run the flow end to end as many times
as the rate limit allows.

`@example.com` is worse than useless here. Checked on 2026-08-21, after custom SMTP
was switched on:

```json
{"id":"38fc550e-…","email":"fortaflow.probe2@example.com","confirmation_sent_at":"2026-08-21T16:55:47Z"}
HTTP:200
```

Supabase accepts it, creates the account, and hands the message to Brevo, which
accepts it too and bounces it later out of sight. Nothing fails in the foreground —
you are simply left with an unconfirmed account that can never be confirmed,
holding an address nobody can sign in with. Delete those rows when you find them
(Authentication → Users); they cost nothing but they make the user list lie.

---

The six steps below are ordered by what unblocks what. As of 2026-08-22, step 1
(redirect URLs), step 2a/2b (confirmation and custom SMTP), step 3 (Google) and
**every migration in the table above** are **done**; what is left is step **2c** —
switching the _Confirm signup_ template from a link to `{{ .Token }}` — and the
non-migration parts of step 4 (connected trading accounts), step 5 (price history)
and step 6 (the trading coach). Until 2c is done mail arrives but contains the wrong thing,
and no new account can be completed. Nothing outside the dashboard can read which
template is in use, so the test is to sign up and look at the email. Step 3 fails at
its final redirect without step 1, which is the most confusing place to debug —
worth knowing if the allowlist is ever edited.

Step 5 is the shortest and unblocks the most: one migration and one deploy, no
account to open and no key to buy, and without it the Backtest button cannot
work at all.

Step 6 is the only one that is genuinely optional. Without it the coach page still
loads and still shows the trader their own figures — it just labels them as figures
and says no interpretation is available.

## 1. Redirect URLs (2 min)

✅ **Done as of 2026-08-20**, and verified against the live project rather than
assumed — see _Reading this config back_ below for the command. Site URL is
`https://fortaflow-ai-trader.vercel.app`, and the dev, production and preview
callbacks are all accepted. The rest of this section is why it matters and what
still wants tidying.

**Authentication** → URL Configuration → Redirect URLs. Every origin the app is
served from needs its own entry, or the trip back from the provider is refused:

```
http://localhost:8080/auth/callback
https://fortaflow-ai-trader.vercel.app/auth/callback
https://*-forta-flow.vercel.app/auth/callback
```

Vercel preview deployments get a fresh subdomain per commit, so the wildcard on the
third line is the practical way to cover them. Without it, OAuth works in
production and silently breaks on every preview.

Set **Site URL** on the same page to exactly:

```
https://fortaflow-ai-trader.vercel.app
```

It is the fallback Supabase uses when a redirect target is missing or rejected, so
whatever sits here is where every misconfigured sign-in ends up. Leaving it at
`http://localhost:3000` sends real users to a dead address; pointing it at a
localhost port sends phones to one too.

### Use the alias, never a deployment URL

Vercel gives this project three shapes of URL, and only the first is publicly
reachable. Verified 2026-08-20:

| URL                                                        |                                               |
| ---------------------------------------------------------- | --------------------------------------------- |
| `https://fortaflow-ai-trader.vercel.app`                   | **200** — the production alias. Use this one. |
| `https://fortaflow-ai-trader-forta-flow.vercel.app`        | 302 → `vercel.com/sso-api`                    |
| `https://fortaflow-ai-trader-<hash>-forta-flow.vercel.app` | 302 → `vercel.com/sso-api`                    |

The team-suffixed and per-commit URLs are covered by Vercel's Deployment Protection
(_Standard Protection_: the alias stays public, every other URL demands a Vercel
login). They are also the URLs the Vercel dashboard and deploy emails show you
most prominently, which is the trap — paste one into **Site URL** and a phone that
signs in with Google gets bounced to a Vercel login page it can never pass,
because the visitor is not a member of the `forta-flow` team.

Nothing in this app can detect that. By the time Vercel answers with the SSO
redirect, the session has already been handed to an origin this code does not run
on.

**What it looks like when this step is missing.** Google accepts the sign-in, and
the browser still ends up on an error page — observed on 2026-08-20 as:

```
localhost:3000/#access_token=eyJhbGciOiJFUzI1NiIs…
ERR_CONNECTION_REFUSED
```

Read the URL, not the error. A real `access_token` means the provider and Supabase
both did their jobs; only the address the session was delivered to is wrong. Two
things identify it as this step rather than anything in `src/`:

- The path is the bare origin, not `/auth/callback` — so the `redirectTo` the app
  sent was thrown away, which Supabase does silently when the value is not on the
  allowlist, falling back to Site URL.
- That fallback is `:3000`, a port nothing in this project ever listens on. The dev
  server is fixed at **8080** by `@lovable.dev/vite-tanstack-config`, so `:3000`
  can only have come from the dashboard's own default.

Nothing in the app can work around it: an allowlist rejection is decided by
Supabase before the browser is sent anywhere this code runs.

### Reading this config back without a dashboard login

The dashboard shows Site URL and Redirect URLs on separate scroll positions of the
same page, which makes "what is actually set" annoyingly hard to state — and the
allowlist is the one thing you cannot infer from a failing sign-in, because a
rejection looks identical to a success that went somewhere else.

`/auth/v1/verify` answers both. Given a token it cannot redeem it still honours
`redirect_to` when that value is allowlisted, and falls back to Site URL when it is
not, so the `Location` header reports the decision without sending any email or
consuming anything. Confirmed working 2026-08-20.

**What is Site URL?** Ask with a target that is definitely not on the list; whatever
comes back is the fallback:

```bash
curl -s -D - -o /dev/null -H "apikey: <VITE_SUPABASE_ANON_KEY>" \
  "https://mviixxdgkwjbkqnsozkr.supabase.co/auth/v1/verify?token=probe-invalid&type=signup&redirect_to=https%3A%2F%2Fexample.invalid%2Fnope" \
  | grep -i ^location
```

**Is <some URL> allowlisted?** Pass the real candidate, URL-encoded. Echoed back
means allowlisted; replaced with Site URL means it is not:

```bash
curl -s -D - -o /dev/null -H "apikey: <VITE_SUPABASE_ANON_KEY>" \
  "https://mviixxdgkwjbkqnsozkr.supabase.co/auth/v1/verify?token=probe-invalid&type=signup&redirect_to=https%3A%2F%2Ffortaflow-ai-trader.vercel.app%2Fauth%2Fcallback" \
  | grep -i ^location
```

As of 2026-08-20 Site URL is `https://fortaflow-ai-trader.vercel.app`, and the
localhost, production-alias and per-deployment callbacks are all accepted.

### Entries worth deleting

Four rows in the allowlist can only ever end a sign-in at a Vercel login page, and
two of them cannot match anything at all:

```
https://fortaflow-ai-trader-forta-flow.vercel.app/
https://fortaflow-ai-trader-forta-flow.vercel.app/**
https://fortaflow-*-ai-trader-forta-flow.vercel.app
https://fortaflow-*-ai-trader-forta-flow.vercel.app/**
```

The first two name an SSO-protected host. The last two put the wildcard inside the
project name — real deployment hosts are `fortaflow-ai-trader-<hash>-forta-flow`,
so `fortaflow-*-ai-trader-forta-flow` never matches one. Preview deployments are
already covered by `https://*-forta-flow.vercel.app/auth/callback`, which is worth
keeping: it is what lets a logged-in team member finish a sign-in on a preview
build.

Three rows are load-bearing — `http://localhost:8080/auth/callback` for dev,
`https://fortaflow-ai-trader.vercel.app/auth/callback` for production, and that
wildcard for previews.

## 2. Email confirmation, as a 6-digit code

Three sub-steps, and **the order below is forced** — (c) cannot be done until (b)
is, which is not obvious until you try. **(a) and (b) are done**;
`mailer_autoconfirm` is `false` and custom SMTP is relaying through Brevo, verified
by a real signup on 2026-08-21.

**a. Require confirmation.** ✅ Authentication → Providers → Email → _Confirm
email_, enabled.

**b. Custom SMTP — a hard prerequisite, not a nice-to-have.** Authentication →
Emails → SMTP Settings. On the free plan the template editor is read-only, and the
Content tab says so outright (observed 2026-08-20):

> **Set up custom SMTP to edit templates.** Emails will be sent using the default
> templates. Set up custom SMTP to edit their subject and body.

So the default template — the one containing `{{ .ConfirmationURL }}` — is locked in
until SMTP is yours. There is no way to switch to codes without doing this first.

It fixes a second problem at the same time. The built-in shared mail service allows
**2 emails per hour for the entire project**, a ceiling that cannot be raised: it is
the one limit Supabase marks "Custom SMTP Only". The third person to sign up within
an hour gets a 429 and no email at all. Once SMTP is yours that cap becomes editable
under Authentication → Rate Limits.

Choosing a provider comes down to whether you control a domain:

|                          | Domain needed?                        | Free tier                   |
| ------------------------ | ------------------------------------- | --------------------------- |
| **Resend**               | Yes, with DNS records                 | 3,000/mo, 100/day           |
| **Brevo**                | No — validate a single sender address | 300/day                     |
| **Gmail + App Password** | No                                    | ~500/day, solo testing only |

Without a verified domain, Resend will only deliver to your own account address,
which looks exactly like a broken signup flow for everyone else. Brevo's
single-sender validation is the escape hatch: confirm one address by clicking a link
in that inbox and it will send to anybody.

#### Brevo values that work

Credentials live at `https://app.brevo.com/settings/keys/smtp` — the **SMTP** tab,
not the API tab. Ports confirmed against Brevo's own relay on 2026-08-20 by opening
a socket to each:

| Supabase field | Value                                                                                                                 |
| -------------- | --------------------------------------------------------------------------------------------------------------------- |
| Host           | `smtp-relay.brevo.com` — answered `220` on 587                                                                        |
| Port           | `587`, or `2525` if a network blocks it. `465` is implicit TLS (no plaintext banner, as expected)                     |
| Username       | the **Login** on that page, shaped `<digits>@smtp-brevo.com`. Not your Brevo account email, and not your project name |
| Password       | the **SMTP key**. Brevo's docs are explicit: "Use an SMTP key, not an API key"                                        |
| Sender email   | an address validated under Senders, or Brevo rejects the message                                                      |

Three traps that cost the most time here:

- **Username is not a name.** Supabase labels the field _Username_, which invites you
  to type the account or project name — `Fortaflowai` was what sat there while this
  was failing. Brevo authenticates the `<digits>@smtp-brevo.com` login and nothing
  else, so any other value fails the handshake and Supabase reports only _Error
  sending confirmation email_, with the real reason on Brevo's side of the wire.
- **API key vs SMTP key.** They sit on adjacent tabs of one page and both look like
  plausible secrets. An API key authenticates and then fails to relay.
- **A `gmail.com` sender address will not DMARC-align.** Brevo signs as Brevo, so
  SPF and DKIM pass for Brevo's domain and fail alignment for `gmail.com`. Mail
  still goes out, but spam placement gets likely — which for a signup code is
  indistinguishable from the feature being broken. Check the spam folder before
  concluding SMTP is misconfigured, and treat a real domain as the actual fix.

#### Confirming SMTP actually relays

Nothing in `/auth/v1/settings` reports SMTP state, so the only honest test is to
send one. A signup against a real mailbox does it, and needs no dashboard login:

```bash
curl -s -w '\nHTTP:%{http_code}\n' -X POST \
  "https://mviixxdgkwjbkqnsozkr.supabase.co/auth/v1/signup" \
  -H "apikey: <VITE_SUPABASE_ANON_KEY>" -H "Content-Type: application/json" \
  -d '{"email":"you+probe1@gmail.com","password":"<throwaway>"}'
```

`HTTP:200` with a `confirmation_sent_at` timestamp means the relay accepted the
message. A `500` with `unexpected_failure` / _Error sending confirmation email_ means
the handshake failed — Username is the first thing to check, then the key.

Each probe leaves an unconfirmed account behind. Delete them at Authentication →
Users once you are done; they are harmless but they clutter the list.

**Where the 2/hour ceiling actually bites.** Before custom SMTP, Supabase does not
merely rate-limit — it "restricts delivery to organization team members," and every
other recipient fails with _Email address not authorized_. That is why signup can
look fine for the account holder and be completely broken for everyone else. Saving
SMTP settings lifts the restriction and sets a new starting limit of **30 messages
per hour**, editable at Authentication → Rate Limits.

**c. Send a code instead of a link.** Now that the editor is unlocked:
Authentication → Emails → _Confirm signup_. Replace the `{{ .ConfirmationURL }}`
link with `{{ .Token }}`, which renders as a 6-digit number:

```html
<h2>Confirm your email</h2>
<p>Enter this code in FortaFlow to finish creating your account:</p>
<p style="font-size:28px;font-weight:bold;letter-spacing:4px">{{ .Token }}</p>
<p>If you didn't create an account, you can ignore this email.</p>
```

Both variables are always available — the template alone decides which the
recipient sees, so nothing else has to change to switch back.

Until (c) is done the flow is half-configured: the app asks for six digits and the
email contains a link, so nobody can get in. It is the step that blocks new signups
outright, and (b) is the toll gate in front of it.

Independent of any per-hour ceiling, one address may only request a code once every
_Minimum interval per user_ seconds — Authentication → Emails. **Set this to 60.**
It does not currently hold a value, and both extremes are harmful.

Measured twice on 2026-08-21, hours apart, with no deploy in between:

| Time (UTC) | Live interval | How it was measured                                                        |
| ---------- | ------------- | -------------------------------------------------------------------------- |
| 16:50      | **420 s**     | a resend refused with 312 s left, 107 s after the previous send            |
| 21:30      | **0 s**       | four resends at `21:29:34`, `21:30:04`, `21:30:14`, `21:30:25` — all `200` |

So an edit to that field either did not save or was cleared. Both readings are the
wrong value to run with:

- **At 420 (or the 480 that was attempted), the app is unusable for anyone whose
  code lands in spam.** Seven minutes is far past the point a person concludes the
  product is broken and leaves.
- **At 0 there is no rate control at all**, and `/auth/v1/resend` needs nothing but
  the anon key that ships inside the app's JavaScript. Anyone can call it in a loop
  against a known unconfirmed address: the target gets mail-bombed, and the
  project's 30-per-hour ceiling is drained in seconds, so _every_ real signup in
  that window silently gets no email. This is the more likely explanation for
  intermittent "no code arrived" reports than anything in the send path.

The client-side countdown is not a substitute. It stops the honest user from
double-pressing; it cannot stop anything that skips the UI and posts to the endpoint
directly. Only the dashboard field can.

60 seconds is the Supabase default and the right answer here — long enough that a
loop cannot drain the hourly cap, short enough that a legitimate retry is not
punished. `RESEND_COOLDOWN_S` in `src/routes/index.tsx` is set to match, and is
deliberately a _floor_: if the server's interval is longer, the first refusal
carries the true remaining seconds and the countdown rewrites itself from those.
Guessing low self-corrects; guessing high strands people.

To read the live value without a dashboard login, ask for a resend you know will be
refused and do the arithmetic — the 429 carries the seconds still to run, and
`confirmation_sent_at` from the signup response says when the clock started:

```bash
curl -s -D - -X POST "https://mviixxdgkwjbkqnsozkr.supabase.co/auth/v1/resend" \
  -H "apikey: <VITE_SUPABASE_ANON_KEY>" -H "Content-Type: application/json" \
  -d '{"type":"signup","email":"you+probe1@gmail.com"}'
```

```
{"code":429,"error_code":"over_email_send_rate_limit",
 "msg":"For security purposes, you can only request this after 312 seconds."}
Date: Fri, 21 Aug 2026 16:50:28 GMT
```

312 seconds left, 107 seconds after the send at `16:48:40` ⇒ 419, i.e. the 420 that
was in the dashboard at the time. Use the `Date` header rather than a local clock,
which may be skewed. Repeating the same probe at 21:30 returned `200` four times in
51 seconds, which is how the reset above was caught — so run this after any edit to
that field rather than trusting the form to have saved it.

### Why codes rather than links

A confirmation link is a single-use URL sent into an inbox, where corporate
scanners — Microsoft Defender Safe Links most often — fetch it before the recipient
ever clicks. The link is then spent, and the real user gets "Token has expired or
is invalid" on their first attempt. Nothing consumes a code by merely reading the
message. A code also keeps the user in the tab they started in, which matters on
mobile, where a link tends to open a different browser with none of the original
session.

### Why confirmation matters here at all

This is the one item that is a correctness issue rather than a missing feature.

Supabase links identities that share an email address to a single user
automatically. That is what lets someone who registered with a password press
_Continue with Google_ later and land in the same account, with the same strategy
library and no password required. It needs no code on our side.

With _Confirm email_ off, though, every signup was marked confirmed the moment it
was created — nobody proved they could read the inbox. Automatic linking then
matched on an address that was never verified, and two things followed:

- **Pre-account takeover.** Anyone could register `victim@gmail.com` with a
  password of their choosing. When the real owner later signed in with Google,
  Supabase linked the two identities into one account — and the attacker's password
  opened it.
- **The password could vanish.** Supabase removes other _unconfirmed_ identities
  when it links to an existing user. An unverified email identity is exactly that,
  so a user's password sign-in could be dropped the first time they used Google.

Turning it on closed both: the address is proven before anything links to it, and
the email identity is confirmed, so it survives being linked to.

### What the app already does

Nothing to deploy — the flow is built. `signUpWithEmail` returns
`confirmation-required`, the sign-in page swaps to a code screen naming the
address, and `confirmSignUpCode` calls `verifyOtp({ type: "email" })`. Verifying
returns a session, so confirming _is_ signing in: the user goes straight to
onboarding rather than being sent back to the form to retype the password they just
chose.

Accounts created before confirmation was switched on are unaffected. They are
already marked confirmed and stay signed in.

### Why this only works with Google

Linking matches on the email address, so it only merges accounts when the provider
hands over the _same_ address. Google always does, which is why it is the only
OAuth button the sign-in page offers.

Apple was the counter-example and is the reason it is not offered: with _Hide My
Email_ selected it hands over a `privaterelay.appleid.com` address, which matches
nothing and creates a second, separate account with an empty library. Nothing in
Supabase or in this app can join those two, because the whole point of the relay
is that the real address is never disclosed. Any provider added here later should
be checked against that same test first.

## 3. Google (10 min)

✅ **Done as of 2026-08-20** — `external.google` is `true` and the authorize
endpoint issues a real Google redirect. The rest of this section is the record of
what was set, for when the credential has to be rotated or rebuilt.

**Google Cloud Console** → APIs & Services → Credentials → Create credentials →
OAuth client ID → Web application.

- Authorised redirect URI — exactly this, and nothing else:

  ```
  https://mviixxdgkwjbkqnsozkr.supabase.co/auth/v1/callback
  ```

  This is Supabase's endpoint, not the app's. The app's own `/auth/callback` route
  is where Supabase forwards the visitor afterwards, and it belongs in step 1's
  allowlist instead. Confusing the two is the most common way this fails.

- On the OAuth consent screen, request only the `email` and `profile` scopes.
  Nothing here needs more, and anything more triggers Google's verification review.

Copy the client ID and client secret into **Supabase** → Authentication →
Providers → Google, and enable it.

Google supplies `full_name`, so the `handle_new_user` trigger stores a real display
name and correct initials for accounts created this way.

## 4. Connected trading accounts (MetaTrader 4 / 5 and cTrader)

This is the `/accounts` page: a trader connects a live or demo account, FortaFlow
pulls the closed trades the broker has on record, and disconnecting deletes every
one of them again.

Unlike sections 1–3, this one is **not** just dashboard clicking. It needs a
migration, two third-party accounts, five secrets and one deploy. None of it is
running yet as of 2026-08-21.

### Read-only, and what enforces it

FortaFlow reads. It pulls closed trades and the balance, equity and leverage
figures that go with them. It does not place, modify or close orders, and it does
not open accounts with brokers — a trader connects an account they already have.

Worth being precise about how that is guaranteed, because the two platforms
guarantee it differently:

| Platform   | Enforced by                                                        |
| ---------- | ------------------------------------------------------------------ |
| cTrader    | **Spotware.** The `accounts` scope is view-only.                   |
| MetaTrader | **The broker,** via the investor password. Not by MetaApi's token. |

For cTrader the platform does the work. With the `accounts` scope the docs say an
app "will be able to access account information and statistics" but "performing
trading operations will be impossible", so the restriction holds regardless of
what our code asks for.

MetaTrader has no equivalent. Checked on 2026-08-21, MetaApi documents a single
account-wide `auth-token` with no scopes, roles or read-only variant, so
`METAAPI_TOKEN` is capable of trading every account under the subscription even
though nothing in FortaFlow calls a trade endpoint. Two things close that gap, and
the second is the one that actually counts:

1. No code path in `supabase/functions/broker/` places an order. Real, but it is a
   property of our code, and code changes.
2. **The trader connects with their investor password,** which the broker issues
   as read-only and its own server refuses orders on. That holds even if the token
   leaked or the code changed, because the refusal comes from the broker.

So the investor password is not a nicety in the UI copy — it is the enforcement
mechanism for MetaTrader. The `/accounts` page asks for it by name and says why.

### What runs where, and why

|                              | Runs in                  | Holds                                      |
| ---------------------------- | ------------------------ | ------------------------------------------ |
| `/accounts` page             | the browser              | nothing secret; reads its own rows via RLS |
| `supabase/functions/broker/` | a Supabase Edge Function | all five secrets below                     |

Three things can never be in the browser bundle: the MetaApi token (which _could_
trade every account under the subscription, since MetaApi issues no read-only
variant), the cTrader client secret, and the trader's own broker password. That
alone would justify a server.

cTrader forces it a second time. Its API is not REST — it is a socket, and the
JSON flavour listens on **port 5036**. A runtime that only permits outbound HTTPS
cannot open that connection at all, which rules out the app's own server build
(nitro targets Cloudflare Workers here — see the deployment note in the root
`README.md`). Deno Deploy, which is what Edge Functions run on, can.

### a. Migration `0006_broker_connections.sql` — ✅ applied 2026-08-22

Applied by `supabase db push`, so there is nothing to paste. It creates three tables:

- `broker_connections` — one row per connected account. Readable and writable by
  its owner.
- `broker_trades` — the pulled history. **Read-only** from the browser; only the
  function writes it, so the mirror cannot drift from the account it reflects.
- `broker_credentials` — cTrader OAuth tokens. RLS is on and **no policy exists**,
  which means the publishable key matches zero rows in it, always.

Both child tables reference `broker_connections (id)` with `on delete cascade`.
That is the whole of the disconnect guarantee: one `delete` and the trades and
tokens go with it. It cannot half-happen and no application code can forget it.

MT4/MT5 accounts get **no `broker_credentials` row at all** — the investor
password is handed to MetaApi once and never stored here.

### b. MetaApi, for MetaTrader 4 and 5 (paid)

MetaTrader has no HTTP API. Reaching an account means running the MetaTrader
terminal itself somewhere and talking to it, which is what MetaApi rents out.

Sign up at `https://metaapi.cloud`, then **Settings → API access tokens → new
token**. Copy the token once; it is not shown again.

Do not go hunting for a read-only option on that screen — as of 2026-08-21 MetaApi
does not document one, and the token you get can trade. Keep it only as a function
secret, and rely on the investor password for the read-only guarantee (see
_Read-only, and what enforces it_ above). If their token screen has since grown a
scope or permission selector, use the narrowest one that still allows reading
account information and history deals.

Pricing as shown on their site on 2026-08-21:

| Plan                  | Cost                                                              |
| --------------------- | ----------------------------------------------------------------- |
| 7-day trial           | free, "can be activated only once"                                |
| Regular subscription  | **$30 per month**, excluding VAT/GST, **one MT account included** |
| Extended subscription | $100 per month — dedicated servers, priority support              |

Per-account API usage is billed on top of the subscription; their pricing page
renders "API access pricing is temporarily unavailable" rather than a number, so
confirm the per-account rate in their dashboard before connecting several.

`METAAPI_REGION` is optional and defaults to `new-york`. It decides which of their
data centres a **new** account is created in, which is most of the sync latency, so
set it to the region closest to the broker's server. Only `new-york` and `london`
are public — the other ids that appear in MetaApi's own docs samples (`vint-hill`,
`us-west`, `singapore`) do not resolve as client-API hosts.

It is deliberately **not** used to read an account back. The region is a property
of the account, MetaApi assigns one whether we ask or not, and a replica can sit in
a different region from its primary — so `ensureReady` reads the region off the
account and every client-API call is built from that. Changing this secret
therefore does not orphan accounts that were created under the old value.

**First connection to any given broker server takes one to three minutes**, and
that is normal rather than a fault. Two separate waits are involved and they fail
differently:

- MetaApi answers `202` to provisioning while it works out the broker's settings.
  The code specifically avoids provisioning a second (billable) copy while waiting.
- Then the account exists but the terminal behind it has not logged in to the
  broker yet. Reading it in that window returns `504` with "It seems like the
  account … is not connected to broker yet". `ensureReady` checks
  `state === DEPLOYED` and `connectionStatus === CONNECTED` — on the account or any
  replica — before any read is attempted, which is what MetaApi's own SDK does
  (`waitConnected`, 300s ceiling, 1s interval).

Throughout both, the row sits at `pending` with an **empty** `last_error` and the
card shows _Starting up_. That emptiness is load-bearing: `last_error` is what the
card draws as the reason an account needs attention, so a provider saying "come
back in a minute" must never be written there. An Edge Function cannot hold a
request open for three minutes, so the waiting happens on the client — `/accounts`
re-invokes `sync` while a connection is `pending` rather than only re-reading the
row.

Not implemented, and the documented next step if an account reaches `DEPLOYED` but
never `CONNECTED`: the provisioning `symbol` field, which MetaApi documents as "for
G1 accounts only and only in case your MT account fails to connect to broker". It
is not sent speculatively because it has to name a symbol the broker actually
lists, and broker suffixes vary (`EURUSD`, `EURUSD.ecn`, …) — guessing one would
trade a diagnosable failure for an undiagnosable one.

### c. cTrader Open API, for cTrader (free, but gated on approval)

Free, and available to anyone with a cTrader ID at a cTrader-affiliated broker.
The gate is human review, not money.

1. Go to `https://openapi.ctrader.com` and sign in with your cTrader ID.
2. Applications → **Add new app**. Their guidance is to "provide as many details
   as possible" and say "why it is needed and what it will allow users to do" —
   the docs call a detailed description the route to "fast approval".
3. Save. The status becomes **`submitted`**, and Spotware emails you either an
   approval or a request for more detail.
4. **Redirect URIs can only be added after approval.** Add both:

   ```
   http://localhost:8080/accounts/callback
   https://fortaflow-ai-trader.vercel.app/accounts/callback
   ```

   The portal's default redirect URI is playground-only — their docs state it
   "does not work outside the playground environment, you cannot use it in your
   code".

5. Copy the app's Client ID and Client Secret.

So the cTrader button cannot work before Spotware replies. Nothing in this repo
can shorten that wait, and the app is honest about it: while `CTRADER_CLIENT_ID`
or `CTRADER_CLIENT_SECRET` is unset, `/accounts` shows the cTrader chip disabled
with the reason next to it — "not set up on this FortaFlow deployment yet, so
connecting would fail. Nothing you can fix from here" — and the _Authorise with
cTrader_ button is disabled on the same condition.

It does not _hide_ the option, which this file claimed until 2026-08-29. Hiding
it would make our missing configuration look like cTrader being unsupported,
which is the reasoning `ProviderPicker` already records for the newer section on
the same page. Shown, disabled, with the reason.

The requested scope is `accounts`, which is view-only — cTrader itself refuses
order placement on a token issued for it. Traders type no password into FortaFlow
for cTrader at all; they authorise on cTrader's own domain and come back.

One behaviour to expect in support: **a grant only covers the accounts that existed
when it was given.** A cTrader account opened afterwards will not appear, no matter
how long the token stays valid, and the documented fix is to send the trader back
through the same authorisation URI. That is why _Authorise with cTrader_ stays on
`/accounts` after the first connection — re-running it is the remedy, and repeat
grants are harmless because connections are upserted.

### d. Set the five secrets on the function

Never in `.env`, and never prefixed `VITE_` — anything with that prefix is
compiled into the JavaScript every visitor downloads.

Dashboard route: **Edge Functions → broker → Secrets**. Or with the CLI, one
command per line (PowerShell rejects `&&`):

```bash
npx supabase login
```

```bash
npx supabase link --project-ref mviixxdgkwjbkqnsozkr
```

```bash
npx supabase secrets set METAAPI_TOKEN=<the-token-from-step-b>
```

```bash
npx supabase secrets set CTRADER_CLIENT_ID=<from-step-c> CTRADER_CLIENT_SECRET=<from-step-c>
```

`SUPABASE_URL`, `SUPABASE_ANON_KEY` and `SUPABASE_SERVICE_ROLE_KEY` are injected
into every Edge Function automatically — there is nothing to set for those, and
nothing to paste anywhere.

Each platform is independent. With only `METAAPI_TOKEN` set, MetaTrader works and
cTrader is hidden; with only the cTrader pair, the reverse. The `providers` action
reports which are configured, so the page never shows a button that cannot work.

### e. Deploy the function

```bash
npx supabase functions deploy broker
```

One function, six actions (`providers`, `connect-mt`, `ctrader-url`,
`connect-ctrader`, `sync`, `disconnect`) — because all six need the same caller
identity, the same connection row and the same service-role client, and six
deploys is five more than anyone wants to run.

JWT verification stays at its default of on. The function then verifies the token
a second time itself, with `auth.getUser`, and takes `user_id` from the result —
never from the request body. The service-role key ignores RLS, so that filter is
the only thing between one trader and another's history.

### Checking it works

`/accounts` in the app is the real test. Before connecting anything:

- Both platform options hidden → no secrets are set, or the function is not
  deployed.
- _Sign in again to manage connected accounts_ → the function is up and rejecting
  an anonymous call, which is correct.

Then connect a **demo** account first. For MetaTrader, use the **investor
password** (MetaTrader → Tools → Options → Server, or the broker's client area):
it can read the account and cannot trade it, so a mistake here cannot cost money.
The server name must match exactly what MetaTrader shows, including the part after
the dash — `E_SRV_NOT_FOUND` almost always means a typo there.

### What disconnecting removes

This is the `broker` function (cTrader, and MetaTrader through MetaApi). MetaTrader 5 through
the connector, and the exchanges, behave differently:
`docs/operations/connection-disconnect-runbook.md`.

- Every `broker_trades` row for that account — by cascade, not by application code.
- The `broker_credentials` row, if it is a cTrader connection.
- The MetaApi account itself, so the broker password does not live on at a third
  party. If MetaApi is unreachable the disconnect still completes and reports a
  warning: refusing would trap the trader's data here, which is worse.
- Journal entries are untouched. They are the trader's own writing, not a mirror
  of anything.

---

## 5. Price history for backtests

Two steps, no accounts to open and no keys to buy. Both current price sources are
keyless.

### a. Migration `0007_backtest_diagnostics.sql` — ✅ applied 2026-08-22

Adds one `jsonb` column, `backtests.diagnostics`. While it was missing, every backtest
read failed — `BACKTEST_COLUMNS` in `src/lib/supabase/rows.ts` selects the column
by name, so PostgREST rejected the whole query rather than omitting the field.

The column records what a run actually tested: which of the strategy's rules could
not be measured from price bars, which defaults were substituted for an unparseable
stop or target, the spread and commission assumed, and the price source and window
served. It is stored rather than recomputed because the same strategy re-parsed next
month may skip a different set of rules, and a saved result has to keep explaining
itself in the terms it was run under.

### b. Deploy the function

```bash
npx supabase functions deploy market-data
```

No secrets. Nothing to configure. If a paid provider is added later its key goes
in `supabase secrets set` and nothing else about the call path changes.

### Why a function at all, when there is no key to hide

Yahoo sends no `Access-Control-Allow-Origin` header, so a browser cannot call it
whatever the app would prefer — that alone settles it for forex, metals and
indices. Beyond that, candles are the one thing in this app that is not
per-account: EUR/USD H1 for last March is the same bytes for every trader, which
is why the response carries `Cache-Control: public, max-age=300` and a per-user
request never could.

`verify_jwt` stays at its default of on, but unlike the `broker` function this one
does no second identity check of its own. There is nothing user-scoped past the
gateway: the request names an instrument and a date range, the answer is public
market data, and which bars someone asked for reveals nothing about them.

### What is covered

| Asked for                                                     | Source                   | Notes                                                |
| ------------------------------------------------------------- | ------------------------ | ---------------------------------------------------- |
| Forex pairs (`EUR/USD`, `eurusd`, `GBPJPY`)                   | Yahoo `EURUSD=X`         | Volume is always 0 — spot forex has no central tape  |
| Gold, silver (`XAU/USD`, `XAG/USD`)                           | Yahoo spot               |                                                      |
| Indices (`US100`, `US500`, `US30`, `GER40`, `UK100`, `JP225`) | Yahoo `^NDX`, `^GSPC`, … |                                                      |
| Crypto (`BTC/USD`, `ETH/USD`, `SOL/USD`, `XRP/USD`)           | Binance `BTCUSDT`, …     | USD is served as USDT, which is what actually trades |

Anything unrecognised comes back as a sentence naming the instrument rather than
an empty chart.

### The lookback ceilings are real, and the app says so

Yahoo will not serve fine granularity indefinitely, and asking too far back
returns an HTTP 422 rather than fewer bars — so the window is clamped **before**
the request. When that happens the run still goes ahead over the shorter window,
`diagnostics.dataNotice` says which window was actually tested, and CAGR is
computed from the served start date rather than the requested one. Crediting a
strategy with two years of compounding over six months of bars would overstate it
fourfold.

Measured live on 2026-08-21: `1h` reaches back 730 days (12,530 bars in a single
request); `5m` at 60 days answers 422; `1d` goes back decades. Binance has no
ceiling worth modelling but caps a single response at 1,000 bars, so longer runs
page.

### H4 is not a real interval anywhere

Yahoo has no 4-hour bar and Binance's differs from the one traders mean. H4 is
fetched as H1 and rolled up in `aggregate()`. This is the only timeframe the
function synthesises, and it is why `fetchMinutes(timeframe)` exists separately
from `TIMEFRAME_MINUTES`.

---

## 6. The trading coach (optional, paid per question)

The `/copilot` page used to answer every question with the same hardcoded paragraph
about the London session. It now sends statistics this app computed to a real model
and returns what the model says about them. That needs one secret and one deploy.

**This step is optional.** With no key set, the function replies `configured: false`
and the page shows the trader their own figures under a "Figures only, not
interpreted" label. That is a usable screen. What it is not is an answer.

### a. Create an Anthropic API key

1. Go to <https://console.anthropic.com/settings/keys> and sign in (or sign up).
2. Add a payment method under **Billing** — the API is prepaid and a key with no
   credit on it returns 400 on every call.
3. **Create Key**, name it `fortaflow-coach`, copy the value. It starts `sk-ant-`
   and is shown once.

Cost is per question, not per month. Each question sends roughly 2–4k tokens of
statistics and gets back at most 1,024, so at Sonnet pricing a question is a
fraction of a cent — but it is a fraction of a cent every time anyone asks, which is
why the function throttles each account to 30 questions per 10 minutes.

### b. Set the secret and deploy

```bash
npx supabase secrets set ANTHROPIC_API_KEY=sk-ant-your-key-here --project-ref mviixxdgkwjbkqnsozkr
```

```bash
npx supabase functions deploy coach --project-ref mviixxdgkwjbkqnsozkr
```

Optionally pin a different model with `ANTHROPIC_MODEL`; it defaults to
`claude-sonnet-5`.

Nothing else is needed — no migration, no table. The coach stores nothing.

### The key is why this is a function

An API key in the browser bundle is an API key on Pastebin, and this one is attached
to a credit card. `VITE_`-prefixed variables are compiled into the JavaScript every
visitor downloads, so there is no version of this that works client-side. The
function is the only place in the request path that can hold it.

### What the model is allowed to do, and what computes the numbers

The PRD constrains this as "LLM explains, Quant Engine computes", and the split is
enforced in two places rather than hoped for:

- `src/lib/services/coachService.ts` builds every figure using the same analysis
  modules and the same `lib/format` functions that render the dashboard, then sends
  them as **finished strings**. The model never sees a raw float.
- The system prompt in `supabase/functions/coach/shared.ts` forbids deriving any new
  number, requires the sample size to be named alongside any conclusion, and
  requires it to say which figure is missing rather than estimate one.

The reason is not tidiness. A model asked to work out a profit factor produces a
plausible number, it is wrong often enough to matter, and the trader cannot tell
which time. A Sharpe ratio computed in `metrics.ts` can be tested. Formatting on the
client has a second benefit: the coach quotes the exact string the trader can see on
another tab, so it never renders 1.4 where the dashboard shows 1.42.

### Why the statistics come from the browser rather than being read server-side

The function trusts the figures the client posts. That is deliberate, and it is not a
hole: row-level security means a caller can only ever read their own rows, so a
caller who fabricates statistics has fabricated them for themselves and for nobody
else. The alternative — re-implementing `src/lib/analysis` in Deno — would guarantee
the two drift, and the first symptom would be the coach and the charts disagreeing
about the trader's own win rate.

### The throttle is a backstop, not a control

30 questions per 10 minutes per account, held in memory. Supabase runs several
instances and recycles them, so a determined caller gets more than that. It is sized
against the realistic accident — a component that re-asks on every render — rather
than against an attacker. A durable limit belongs in Postgres alongside billing, and
is worth adding when there is billing to attach it to.

### Checking it works

Open `/copilot` and ask something the data can answer, such as "which session is
costing me the most". Three outcomes, each meaning something different:

| What you see                                | What it means                                            |
| ------------------------------------------- | -------------------------------------------------------- |
| A paragraph naming your sessions and counts | Working.                                                 |
| "Figures only, not interpreted"             | The secret is not set, or the deploy did not take.       |
| "The coach's API key was rejected"          | The key is wrong, revoked, or the account has no credit. |

If the answer quotes a number you cannot find anywhere in the app, that is a bug
worth reporting rather than a quirk — the whole design exists to make that
impossible.

---

## 7. Broker and exchange integrations (migration `0008`)

Section 4 connects MetaTrader and cTrader through one function and two tables. This
is the general version of that: a provider-agnostic sync engine with its own schema,
its own queue and its own encrypted credential store. It runs **beside** 0006 rather
than replacing it — 0008 does not drop, rename or alter a single object belonging to
`0001`–`0007`, and `broker_connections`, `broker_trades` and `broker_credentials`
keep working unchanged.

### a. What migration `0008_integrations.sql` adds

Eleven tables, in dependency order. Every one of them carries `user_id` referencing
`auth.users (id) on delete cascade`, and `on delete cascade` runs the whole way down,
so deleting a connection with its history is one `DELETE` of the `provider_connections` row.
Disconnecting **without** deleting the history is `disconnect_provider_connection()` (migration
`0031`): see `docs/operations/connection-disconnect-runbook.md`.

- **`provider_connections`** — one credential grant: `provider_id` (the descriptor
  id, text rather than an enum so a new provider is a code deploy), `label`,
  `status`, `environment`, `external_id`, `last_verified_at`, `last_error`.
  Deliberately **not** unique on `(user_id, provider_id)`, because a trader may
  legitimately hold two Binance keys and a unique key there would make connecting
  the second silently overwrite the first.
- **`provider_credentials`** — the sealed secret, keyed by `connection_id` as its
  primary key: `ciphertext`, `iv`, `key_version` (checked against
  `^[0-9a-f]{12}$`, no default) and an optional `expires_at` for OAuth. One row per
  connection, not per account. RLS on, **no policy** — see subsection c.
- **`provider_accounts`** — a tradable account inside a connection, plus its latest
  snapshot as columns on the row (`balance`, `equity`, `leverage`, `margin_used`,
  `margin_free`, `unrealised_pnl`, `observed_at`) rather than as a history table.
  Every figure is nullable because some providers report balance without equity, and
  reporting the balance twice under two labels would tell a trader they had no
  floating loss. Unique on `(user_id, connection_id, external_id)`.
- **`provider_instruments`** — the markets an account can trade: `provider_symbol`,
  the normalised `symbol`, `base`/`quote`, `kind`, precisions and `min_quantity`.
  Unique on `(user_id, account_id, provider_symbol)`.
- **`provider_orders`** — intent. The provider's `external_id`, `side`, `"type"`
  (quoted, because `type` is a keyword in enough dialects to make an unquoted
  occurrence a coin flip), `status`, `quantity`, `filled_quantity`, prices and
  `time_in_force`. `reduce_only` and `post_only` are nullable rather than defaulted
  false, so "the provider does not expose this flag" stays distinguishable from "it
  does and the answer was no". Unique on `(user_id, account_id, external_id)`.
- **`provider_executions`** — fills, kept separate from orders because the two
  disagree usefully: a cancelled order has no fill and one order can fill in eleven
  pieces at eleven prices. `fee` is **signed**, negative when it cost the trader, so
  that a maker rebate sums correctly. Unique on
  `(user_id, account_id, external_id)` — the most important index in the file.
- **`provider_positions`** — current exposure, present tense. Unique on
  `(user_id, account_id, provider_symbol, side)`. `side` is in the key because a
  hedge-mode futures account holds a long and a short on the same market at once,
  and keying on the symbol alone would show one leg of a hedge as the whole
  exposure. `external_id` is stored but is not part of the key, since most providers
  give an open position no durable id.
- **`provider_balances`** — one asset's balance in one account: `free`, `locked`,
  `total`. `total` is stored as the provider reports it rather than computed as
  `free + locked`, because on several exchanges it is not that sum. Unique on
  `(user_id, account_id, asset)`.
- **`provider_transactions`** — everything that moved money and was not a fill:
  deposits, withdrawals, funding, interest, transfers, adjustments. The
  discriminated union is flattened into one table with the per-kind columns
  (`network`, `tx_id`, `funding_rate`, `from_account`, `to_account`, …) nullable,
  because reconciling a balance reads the ledger as one stream ordered by time.
  `amount` is **signed**. Unique on `(user_id, account_id, kind, external_id)` —
  `kind` is in the key because providers draw ledger ids from per-endpoint
  sequences, so a deposit and a funding payment can genuinely share the id `12345`.
- **`provider_sync_jobs`** — the queue. `mode`, `scope`, `status`, `attempts`,
  `locked_until`, `started_at`, `finished_at`, `window_from`/`window_to` and a
  `payload`. `account_id` is nullable, because the first sync of a connection has to
  discover the accounts before it can have one to work on. No unique constraint:
  jobs are inserted, never upserted.
- **`provider_sync_cursors`** — where the last durable write reached, per account and
  per capability. The cursor is an opaque `text` owned by the adapter that produced
  it: a Binance `fromId`, a Bybit `nextPageCursor` and an ISO instant are all valid
  values, which is what lets one paging loop serve every provider. Unique on
  `(user_id, account_id, capability)`.

Alongside the tables the migration creates the enum types those columns use,
indexes, `updated_at` triggers, and two SQL functions the queue needs because they
cannot be expressed over REST: `provider_claim_sync_jobs()` and
`provider_count_runnable_sync_jobs()`. `EXECUTE` on both is revoked from `PUBLIC`
and granted to `service_role` only — fully so from migration `0017`, which also
revokes the grants Supabase's default privileges make to `anon` and `authenticated`
by name (a revoke from `PUBLIC` does not remove those). To see what a project
actually has, run the read-only `supabase/checks/0017_function_privileges_check.sql`.

**The unique constraints are the contract, not an afterthought.** Every synced row is
written with `upsert`, never `insert`, because the incremental window deliberately
re-reads days already pulled — a three-day overlap, since brokers book swap and
commission after the fill. A conflict is therefore the _normal_ case, which means a
wrong conflict key does not raise an error: it silently doubles a trader's trade
history. Each key above matches `CONFLICT_KEYS` in
`supabase/functions/integrations/repo/tables.ts` exactly, and the two must be changed
together or not at all.

Every key leads with `user_id` even where `account_id` alone would be unique. That is
deliberate: the service-role key bypasses RLS, so `user_id` in the key means a row
can only ever collide with a row belonging to the same trader, and a bug that
confused two accounts inserts a duplicate rather than overwriting somebody else's
history.

### b. How to apply it

From the project directory, one command:

```bash
bunx supabase db push
```

That is the whole step. It runs against the live project without Docker and without
being asked for a database password. **Do not run `supabase config push`** — the
project's auth configuration is managed in the dashboard and documented in the
sections above, and pushing the config template would overwrite it with defaults.

`db push` is safe to re-run. The migration is idempotent by construction, because it
was written to be pasted into the SQL editor by hand and possibly twice: every table
is `create table if not exists`, every index `create index if not exists`, every
enum is wrapped in the `duplicate_object` handler that 0006 established, both
functions are `create or replace`, and every policy is dropped before it is created.
That last one matters more than it looks — see the next subsection.

**`0008` was deliberately held back on 2026-08-22** — the file was moved out of
`migrations/` for the duration of that push, because `db push` cannot apply a subset,
and put back afterwards. **It was applied on 2026-08-24**, and `migration list` now
reports `0008` on both the local and remote side, along with `0009` and `0010`;
`db push --dry-run` reports `upToDate`. Confirmed the same way the rest of this file
confirms: all eleven tables answer through PostgREST with the anon key, returning `[]`
rather than `PGRST205`.

### c. Row Level Security, including the table that deliberately has no policy

All eleven tables have RLS enabled. Ten of them get exactly one policy, and it is the
house idiom this project has used since 0006:

```sql
create policy "read own rows" on public.provider_executions
  for select using ((select auth.uid()) = user_id);
```

The `select` wrapper is not decoration. Wrapped in a subquery the planner can hoist
the call out of the per-row loop and evaluate it once per statement; written bare as
`auth.uid() = user_id` it is a function call per row, which on a history table of a
hundred thousand fills is the difference between a page that loads and one that times
out. The two forms are otherwise identical in meaning.

**The policies are `for select` only, including on `provider_connections`.** Nothing
below the connection row is ever written by a browser: everything from
`provider_accounts` down is a mirror of what the provider said happened, written
exclusively by the Edge Function under the service-role key. Letting a client edit one
would make the row disagree with the account it claims to reflect until the next sync
silently overwrote the change, and would make a fabricated fill indistinguishable from
a real one in the trader's own performance statistics. Connecting, verifying and
disconnecting are all function-mediated, and `src/` contains no reference to any
`provider_*` table, so nothing loses a capability.

An earlier draft gave `provider_connections` a `for all` policy named `own rows`. The
predicate held, so it was never a cross-tenant hole — but it let a client fabricate a
row with `status = 'connected'` that never went through the connect flow. The
migration still drops that policy by name, so a database carrying it from that draft
is narrowed rather than left with both.

#### `provider_credentials` has RLS enabled and no policy at all, and that is the point

This is not an omission and it is not a to-do. With RLS on and no policy, every
request carrying the publishable key — the key compiled into the JavaScript every
visitor downloads — matches **zero rows for `select`, `insert`, `update` and `delete`
alike**, including a request from the very user who owns the credential. No client can
read a credential row under any circumstances. Only `service_role` bypasses RLS, and
that key exists solely inside the `integrations` Edge Function.

So: **adding a policy here is a security bug, not a loosening.** A change titled
"add the missing RLS policy to provider_credentials" would look like tidying up and
would make sealed API secrets and OAuth refresh tokens readable by anyone holding the
publishable key alongside any session. The migration defends against this twice over.
It drops any policy on the table by name every time it is applied, so one added by
hand in the dashboard does not survive the next push; and §17 additionally runs
`revoke all on public.provider_credentials from anon` and the same for
`authenticated`, so that a future migration which adds a policy by accident still
finds no table privilege underneath it to unlock.

If you are reading a linter or advisor report that flags this table as "RLS enabled
with no policies", that finding is correct and the design is intentional. Leave it.

### d. The service-role key, and why tenancy is in the type system

The function needs the service-role key for two things RLS makes impossible: opening
a credential row on a table no policy admits, and draining a queue that spans every
trader. The key bypasses RLS entirely — which means that inside this function
`.eq("user_id", userId)` is the only thing separating one trader's history from
another's, and a missing one is invisible in every functional test, because a test
with a single user passes either way.

`supabase/functions/integrations/repo/port.ts` answers that by making the choice
unavoidable rather than conventional. The port's root interface offers no operations
at all, only two ways to obtain a handle:

```ts
export interface Repo {
  scoped(userId: string): ScopedRepo;
  service(reason: string): ServiceRepo;
}
```

- **`scoped(userId)`** is the request path. Every read and write through the handle is
  filtered by the user id taken from the verified JWT, and every write is stamped with
  it. It also owns the cursor operations (`cursor`, `setCursor`, `clearCursor`),
  because a cursor belongs to one trader's account.
- **`service(reason)`** is the cross-user handle, for the worker tick and nothing
  else. `reason` names the operation and is required, so the escape hatch cannot be
  reached without saying why in code a reviewer reads — and so its uses are
  greppable. It carries the two queue operations, `claimJobs` and `countRunnable`,
  and no cursor methods.

The unscoped reach ends at the queue. Every job row carries its own `user_id`, and the
worker re-enters `scoped()` with the id off the row before it touches any of that
trader's data.

Two further consequences worth knowing. The service-role key is read lazily by
`repo/db.ts` rather than handed around in the config object, so a request path with no
business bypassing RLS cannot accidentally hold it. And `selectOne` throws when its
filter matched several rows rather than quietly taking the first, because two rows
where one was expected means either a loose filter or a missing unique index, and the
quiet version produces a wrong answer nobody can reproduce.

The port exists for a second reason as well: nothing under `sync/**` may import
supabase-js or touch `Deno`, so the engine can be tested under `bun` against an
in-memory implementation of this same interface. `tests/architecture/testability.test.ts`
enforces that by reading the source of every other file in the tree.

### e. Environment variables the integration layer needs

Read in one place, `supabase/functions/integrations/config.ts`, which is one of only
three files in the tree permitted to touch `Deno`. `requireEnv` fails with a sentence
naming the missing variable rather than sending `""` into a Supabase client and
producing "unauthorized" from three layers down. Blank and whitespace-only values
count as absent.

| Variable                               | Required               | What it is for                                                                                                                                                   |
| -------------------------------------- | ---------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `SUPABASE_URL`                         | Yes — auto-injected    | The project the function talks to.                                                                                                                               |
| `SUPABASE_ANON_KEY`                    | Yes — auto-injected    | The request-scoped client, which carries the caller's JWT and therefore their RLS.                                                                               |
| `SUPABASE_SERVICE_ROLE_KEY`            | Yes — auto-injected    | The queue worker and the credential store. Bypasses RLS; read lazily by `repo/db.ts`.                                                                            |
| `INTEGRATIONS_ENCRYPTION_KEY`          | **Yes — you must set** | Base64 of the 32-byte AES key that seals `provider_credentials`. No default, and none is possible.                                                               |
| `INTEGRATIONS_ENCRYPTION_KEY_PREVIOUS` | No                     | The outgoing key during a rotation, so credentials sealed under it still open.                                                                                   |
| `INTEGRATIONS_ALLOWED_ORIGINS`         | For any browser caller | Comma-separated origins the function will return CORS headers for. Never `*`.                                                                                    |
| `INTEGRATIONS_TIMEOUT_MS`              | No — defaults to 15000 | Per-request timeout for provider calls.                                                                                                                          |
| `INTEGRATIONS_MAX_ATTEMPTS`            | No — defaults to 3     | Total attempts per provider request, including the first.                                                                                                        |
| `METAAPI_TOKEN`                        | Only for MetaTrader    | The MetaApi bearer token. Named in the MetaTrader descriptor's `serverSecrets`, so the registry can report the provider as unconfigured without ever reading it. |

`INTEGRATIONS_BUDGET_MS` (default `50000`) is also read: it is how long one invocation
may spend before it stops starting new work and returns what it has, kept well inside
the platform's own wall-clock limit because a job killed mid-write leaves a lease held
and a cursor unadvanced. Raise it only if you know the platform limit it sits under.

Three notes that are easy to get wrong:

- **The three `SUPABASE_*` variables are injected into every Edge Function
  automatically.** There is nothing to set and nothing to paste, exactly as in
  section 4.
- **An empty `INTEGRATIONS_ALLOWED_ORIGINS` is a valid deployment, not a broken one.**
  An unrecognised origin gets no CORS headers at all — which the browser turns into a
  refusal, rather than a 403 that confirms the endpoint exists. The empty list means
  "no browser origin configured", which is correct for a deployment whose only caller
  is the queue. It is also exactly what you will see if you forget to set it and then
  wonder why the app cannot reach the function.
- **Nothing is read at module scope.** An Edge Function isolate is reused across
  invocations and survives a secrets update, so a value captured at boot can be hours
  stale. `readConfig()` and `loadKeyring()` are called per request for that reason —
  and `loadKeyring()` additionally must not be cached, because it zeroes the decoded
  key material after use.

### f. Scheduling the sync worker

The queue is drained by one worker tick: `runJobs` in
`supabase/functions/integrations/sync/jobs.ts`, reached over the wire as the
`integrations` function's **`run-jobs`** action. A tick claims up to five jobs
(`DEFAULT_MAX_JOBS`), runs them one after another rather than concurrently — five
concurrent backfills is the reliable way to get five traders' API keys throttled at
the same instant — wraps each job individually so one revoked key cannot take the
other four down, and returns `{ ran, remaining, failed }`.

**It is safe to call concurrently, by design rather than by luck.** Claiming is a
single conditional write inside `claimJobs`, which takes the lease and selects the row
in one statement (`provider_claim_sync_jobs()` in §16 of the migration). The row goes
to whichever transaction gets there first; the loser sees a row that is no longer
claimable and moves on. Two ticks that each selected `status = 'queued'` and then each
wrote `running` would both run the whole backfill — every provider request doubled and
two paging loops writing the same cursor row in an order neither controls.

Every write a tick makes is additionally fenced on the lease it still holds, so a
worker whose lease expired mid-job changes zero rows instead of overwriting the
successor that took over.

The lease is five minutes (`LEASE_MS`). That number is chosen against the failures
either side of it: shorter, and a lease expires while the job is still legitimately
working; longer, and a job killed by the platform's wall-clock limit sits unclaimable
for that long, which the trader sees as a connection stuck at "syncing". Five minutes
clears the Edge Function wall-clock ceiling, so no honest tick can outlive its own
lease.

**Schedule it about once a minute.** One minute is the granularity the five-minute
lease was sized for: a job lost to a timeout is back in play within roughly one lease
rather than one backfill. With `pg_cron` and `pg_net` enabled, that is one
`cron.schedule` call in the SQL editor — a `net.http_post` to the function's URL with
`{"action":"run-jobs"}` as the body, `'* * * * *'` as the schedule, and the
authorization header it needs. Store the key it authenticates with in Vault rather
than inlining it in the job definition, and confirm the enabled extensions and the
exact call shape against Supabase's current cron documentation at deployment time —
this repo contains no cron migration to copy from, so that call is something you write
once and check.

**The browser calls it too, and that is intended.** While a job is visibly running the
app polls `run-jobs` from `src/lib/services/integrationService.ts`, precisely because a
deployment whose cron runs once a minute would otherwise show a trader a progress bar
that does not move for a minute. Two overlapping ticks are the normal case here, not a
rare race, which is the whole reason for the lease.

One caveat to resolve before relying on the schedule, and it is not the one this
section used to describe. `run-jobs` **is** registered — `ROUTES` in
`supabase/functions/integrations/index.ts` carries all eleven actions and the function
is deployed — but `identify()` runs before every handler and requires a bearer token
that `auth.getUser()` resolves to a **real user**. A service-role key does not satisfy
it: a service-role JWT carries no user, so `data.user` is null and the call returns 401. A `net.http_post` cron holding the service-role key therefore gets an
authentication failure rather than a tick, and no amount of scheduling will fix that.

The mismatch is worth stating plainly because the fix is a design decision, not a
patch: `runJobsAction` re-scopes every job to the job row's own `user_id`, so the
caller identity the gate demands is never used for scoping. Either the router gains a
narrow branch that accepts a shared secret **for `run-jobs` only** — never for a
user-scoped action — or the scheduler mints a genuine user JWT. Until one of those
exists, the browser poll in `src/components/integrations/queries.ts` is the only thing
that advances the queue, which means jobs progress only while a trader has the page
open.

### Checking it works

| What to run                                                                       | What you should see                                                                                                                                                    |
| --------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `bunx supabase db push` from the project directory                                | Every statement applied, and a second run reporting nothing left to do. `0008` is idempotent.                                                                          |
| `curl` a `provider_executions?select=id&limit=1` with the anon key                | `[]` — the table resolved and RLS matched no rows for an anonymous caller. `PGRST205` means the migration is not applied.                                              |
| The same probe against `provider_credentials`, signed in as a real user           | `[]`, always, for every caller. Anything else means a policy has been added and the credential store is exposed.                                                       |
| `select tablename, policyname from pg_policies where tablename like 'provider_%'` | Ten rows, all named `read own rows`, and **no row for `provider_credentials`**.                                                                                        |
| `select relname, relrowsecurity from pg_class where relname like 'provider_%'`    | `relrowsecurity` true for all eleven.                                                                                                                                  |
| `POST` the function with `{"action":"providers"}` and a valid bearer token        | A descriptor per provider, each with a `configured` flag reflecting whether its `serverSecrets` are set on this deployment.                                            |
| `POST` `{"action":"run-jobs"}`                                                    | `{ ran, remaining, failed }` when called with a signed-in user's token. With a service-role key instead: 401 — `identify()` requires a token resolving to a real user. |
| `POST` `{"action":"run-jobs"}` twice at the same instant                          | Two responses, and each job `ran` at most once across the pair. A doubled `ran` count means the lease is not holding.                                                  |
| `select status, count(*) from provider_sync_jobs group by status`                 | No row stuck in `running` with `locked_until` in the past for longer than a lease. One that is means no tick is reclaiming.                                            |

If a freshly applied column or table still reports `PGRST204` or `PGRST205`, suspect
PostgREST's schema cache before suspecting the migration — the same trap documented for
`0005` above.
