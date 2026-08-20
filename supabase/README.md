# Supabase setup

Everything in here is dashboard configuration — settings that live in the Supabase
project, not in this repository. The app's code for all of it is already written;
until these are done, the affected sign-in buttons fail.

Project ref: `mviixxdgkwjbkqnsozkr` (the host in `VITE_SUPABASE_URL`). That value
and the anon key are public by design — they are compiled into the JavaScript every
visitor downloads. The `service_role` key is not, and must never appear in `.env`
or in this file.

## Migrations

Run in order, from the SQL Editor (New query → paste → Run). All are idempotent.

| File | What it does |
| --- | --- |
| `0001_initial_schema.sql` | Tables, RLS policies, the `on_auth_user_created` trigger |
| `0002_profile_hardening.sql` | Stops a profile failure aborting signup |
| `0003_profile_name_derivation.sql` | Readable display names and two-letter initials |
| `0004_account_equity_and_strategy_names.sql` | **Not yet run.** `profiles.starting_equity`, plus a `strategy_name` snapshot on `journal_entries` and `alerts` |

`0001_rollback.sql` drops everything `0001` created. It is for a failed first
install, not for a project with data in it.

### 0004 is currently required, not optional

Checked against the live project on 2026-08-20 — all three columns are missing:

```bash
curl -s -H "apikey: <VITE_SUPABASE_ANON_KEY>" -H "Authorization: Bearer <VITE_SUPABASE_ANON_KEY>" \
  "https://mviixxdgkwjbkqnsozkr.supabase.co/rest/v1/profiles?select=starting_equity&limit=1"
```

```json
{"code":"42703","message":"column profiles.starting_equity does not exist"}
```

`journal_entries.strategy_name` and `alerts.strategy_name` answer the same way.
Until the migration runs, the journal and alerts screens fail their query outright
rather than degrading — the app selects those columns by name. `starting_equity`
is the softer of the three: `profileService.startingEquity()` swallows the error
and falls back to 10,000, so the dashboard renders with a placeholder denominator
instead of breaking.

---

## Status as verified 2026-08-20

Read from `GET /auth/v1/settings`, which reports this project's live auth config:

| Setting | Value | Needs action |
| --- | --- | --- |
| `external.email` | `true` | — |
| `external.google` | `true` | Done — [Google is enabled](#3-google-10-min) |
| `external.apple` | **`false`** | Yes — [enable Apple](#4-apple-30-min) |
| `mailer_autoconfirm` | `false` | Done — confirmation is on |
| `disable_signup` | `false` | — |

Google flipped to `true` on 2026-08-20 and was checked past the settings endpoint:
`GET /auth/v1/authorize?provider=google` answers `302` to
`accounts.google.com/o/oauth2/v2/auth` carrying a real `client_id`, a
Supabase-callback `redirect_uri` and only the `email profile` scopes. Apple still
answers `400` there, which is what a disabled provider looks like.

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

### Testing signups now that confirmation is on

`@example.com` no longer works. With confirmation off, Supabase never had to send
anything and accepted the address; now it validates deliverability up front and
rejects it with `Email address "..." is invalid` before creating anything. Use a
real mailbox you control — or a Gmail `+tag` alias, which routes to your inbox and
counts as a distinct account.

---

The four steps below are ordered by what unblocks what. As of 2026-08-20, step 1
(redirect URLs) and step 3 (Google) are **done**; what is left is migration `0004`
above, step 2b/2c (the email template and SMTP) and step 4 (Apple). Steps 3 and 4
both fail at their final redirect without step 1, which is the most confusing place
to debug — worth knowing if the allowlist is ever edited.

## 1. Redirect URLs (2 min)

✅ **Done as of 2026-08-20**, and verified against the live project rather than
assumed — see *Reading this config back* below for the command. Site URL is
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

| URL | |
|---|---|
| `https://fortaflow-ai-trader.vercel.app` | **200** — the production alias. Use this one. |
| `https://fortaflow-ai-trader-forta-flow.vercel.app` | 302 → `vercel.com/sso-api` |
| `https://fortaflow-ai-trader-<hash>-forta-flow.vercel.app` | 302 → `vercel.com/sso-api` |

The team-suffixed and per-commit URLs are covered by Vercel's Deployment Protection
(*Standard Protection*: the alias stays public, every other URL demands a Vercel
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
is, which is not obvious until you try. **(a) is already done** — `mailer_autoconfirm`
is now `false`.

**a. Require confirmation.** ✅ Authentication → Providers → Email → *Confirm
email*, enabled.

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

| | Domain needed? | Free tier |
|---|---|---|
| **Resend** | Yes, with DNS records | 3,000/mo, 100/day |
| **Brevo** | No — validate a single sender address | 300/day |
| **Gmail + App Password** | No | ~500/day, solo testing only |

Without a verified domain, Resend will only deliver to your own account address,
which looks exactly like a broken signup flow for everyone else. Brevo's
single-sender validation is the escape hatch: confirm one address by clicking a link
in that inbox and it will send to anybody.

#### Brevo values that work

Credentials live at `https://app.brevo.com/settings/keys/smtp` — the **SMTP** tab,
not the API tab. Ports confirmed against Brevo's own relay on 2026-08-20 by opening
a socket to each:

| Supabase field | Value |
|---|---|
| Host | `smtp-relay.brevo.com` — answered `220` on 587 |
| Port | `587`, or `2525` if a network blocks it. `465` is implicit TLS (no plaintext banner, as expected) |
| Username | the SMTP login shown on that page — read it off, do not assume it is your account email |
| Password | the **SMTP key**. Brevo's docs are explicit: "Use an SMTP key, not an API key" |
| Sender email | an address validated under Senders, or Brevo rejects the message |

Two traps that cost the most time here:

- **API key vs SMTP key.** They sit on adjacent tabs of one page and both look like
  plausible secrets. An API key authenticates and then fails to relay.
- **A `gmail.com` sender address will not DMARC-align.** Brevo signs as Brevo, so
  SPF and DKIM pass for Brevo's domain and fail alignment for `gmail.com`. Mail
  still goes out, but spam placement gets likely — which for a signup code is
  indistinguishable from the feature being broken. Check the spam folder before
  concluding SMTP is misconfigured, and treat a real domain as the actual fix.

**Where the 2/hour ceiling actually bites.** Before custom SMTP, Supabase does not
merely rate-limit — it "restricts delivery to organization team members," and every
other recipient fails with *Email address not authorized*. That is why signup can
look fine for the account holder and be completely broken for everyone else. Saving
SMTP settings lifts the restriction and sets a new starting limit of **30 messages
per hour**, editable at Authentication → Rate Limits.

**c. Send a code instead of a link.** Now that the editor is unlocked:
Authentication → Emails → *Confirm signup*. Replace the `{{ .ConfirmationURL }}`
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
60 seconds. The app already counts that down rather than letting the user hit it.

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
*Continue with Google* later and land in the same account, with the same strategy
library and no password required. It needs no code on our side.

With *Confirm email* off, though, every signup was marked confirmed the moment it
was created — nobody proved they could read the inbox. Automatic linking then
matched on an address that was never verified, and two things followed:

- **Pre-account takeover.** Anyone could register `victim@gmail.com` with a
  password of their choosing. When the real owner later signed in with Google,
  Supabase linked the two identities into one account — and the attacker's password
  opened it.
- **The password could vanish.** Supabase removes other *unconfirmed* identities
  when it links to an existing user. An unverified email identity is exactly that,
  so a user's password sign-in could be dropped the first time they used Google.

Turning it on closed both: the address is proven before anything links to it, and
the email identity is confirmed, so it survives being linked to.

### What the app already does

Nothing to deploy — the flow is built. `signUpWithEmail` returns
`confirmation-required`, the sign-in page swaps to a code screen naming the
address, and `confirmSignUpCode` calls `verifyOtp({ type: "email" })`. Verifying
returns a session, so confirming *is* signing in: the user goes straight to
onboarding rather than being sent back to the form to retype the password they just
chose.

Accounts created before confirmation was switched on are unaffected. They are
already marked confirmed and stay signed in.

### The caveat linking cannot solve

Linking matches on the email address, so it only merges accounts when the provider
hands over the *same* address. Google always does. Apple, when the user picks
*Hide My Email*, hands over a `privaterelay.appleid.com` address instead — which
matches nothing, and creates a second, separate account with an empty library.
Nothing in Supabase or in this app can join those two, because the whole point of
the relay is that the real address is never disclosed. It is a reason to lead with
Google in the UI, which the sign-in page does.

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

## 4. Apple (30 min)

More involved than Google, and it needs a paid Apple Developer membership. Five
things come from **Apple Developer** → Certificates, Identifiers & Profiles:

1. **Team ID** — the 10-character string in the top-right account menu.
2. **App ID** — an identifier in reverse-domain form, e.g. `com.fortaflow.app`,
   with *Sign in with Apple* enabled in Capabilities. Leave the server-to-server
   notification endpoint blank; Supabase does not support it.
3. **Services ID** — a second identifier, e.g. `com.fortaflow.app.web`. This is the
   client ID for web sign-in. Under its Website URLs, register:
   - Domain: `mviixxdgkwjbkqnsozkr.supabase.co`
   - Return URL: `https://mviixxdgkwjbkqnsozkr.supabase.co/auth/v1/callback`
4. **Signing key** — a new key in the Keys section with *Sign in with Apple*
   enabled. The `AuthKey_XXXXXXXXXX.p8` file downloads once and cannot be
   re-downloaded. Keep it somewhere durable and out of this repository.
5. **Email sources** — register the sending domain under *Sign in with Apple for
   Email Communication*, or Apple's relay addresses will not receive mail.

Then in **Supabase** → Authentication → Providers → Apple: enable it, put the
Services ID in **Client IDs**, and paste the generated secret. If a native client
ID is ever added to that field, the Services ID must stay **first** — Supabase uses
the first entry for the web flow.

Two things to plan for, both Apple-specific:

- **The secret expires every 6 months.** It is a JWT signed with the `.p8`, not a
  static password, and Apple caps its lifetime. When it lapses, Apple sign-in
  breaks with no warning and no deploy to blame. Put a calendar reminder on it.
- **Apple's web flow returns no name.** The trigger falls back to deriving one from
  the email, so a *Hide My Email* signup gets a display name derived from a relay
  address like `a1b2c3d4e5@privaterelay.appleid.com`. Cosmetic, not broken — but
  see [the linking caveat](#the-caveat-linking-cannot-solve) above, which is not.
