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

`0001_rollback.sql` drops everything `0001` created. It is for a failed first
install, not for a project with data in it.

---

## Status as verified 2026-08-18

Read from `GET /auth/v1/settings`, which reports this project's live auth config:

| Setting | Value | Needs action |
| --- | --- | --- |
| `external.email` | `true` | — |
| `external.google` | **`false`** | Yes — [enable Google](#1-enable-google) |
| `external.apple` | **`false`** | Yes — [enable Apple](#2-enable-apple) |
| `mailer_autoconfirm` | **`true`** | Yes — [confirm email addresses](#4-turn-on-email-confirmation) |
| `disable_signup` | `false` | — |

To re-check at any time, without a dashboard login:

```bash
curl -s https://mviixxdgkwjbkqnsozkr.supabase.co/auth/v1/settings
```

The app reads that same endpoint before starting an OAuth redirect, so while a
provider is off its button explains that instead of failing. See
`getEnabledProviders` in `src/lib/supabase/client.ts` for why the check has to
happen before the redirect rather than after it.

---

## 1. Enable Google

**Google Cloud Console** → APIs & Services → Credentials → Create credentials →
OAuth client ID → Web application.

- Authorised redirect URI — exactly this, and nothing else:

  ```
  https://mviixxdgkwjbkqnsozkr.supabase.co/auth/v1/callback
  ```

  This is Supabase's endpoint, not the app's. The app's own
  `/auth/callback` route is where Supabase forwards the visitor afterwards, and it
  belongs in the redirect allowlist in step 3 instead.

- On the OAuth consent screen, request only the `email` and `profile` scopes.
  Nothing here needs more, and anything more triggers Google's verification review.

Copy the client ID and client secret into **Supabase** → Authentication →
Providers → Google, and enable it.

Google supplies `full_name`, so the `handle_new_user` trigger stores a real display
name and correct initials for accounts created this way.

## 2. Enable Apple

More involved than Google, and it needs an Apple Developer account. Five things
come from **Apple Developer** → Certificates, Identifiers & Profiles:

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
  see the linking caveat below, which is not cosmetic.

## 3. Add the redirect URLs

**Authentication** → URL Configuration → Redirect URLs. Every origin the app is
served from needs its own entry, or the trip back from the provider is refused:

```
http://localhost:8080/auth/callback
https://<your-vercel-domain>/auth/callback
```

Vercel preview deployments get a fresh subdomain per commit, so a wildcard entry
(`https://*-<team>.vercel.app/auth/callback`) is the practical way to cover them.

Set **Site URL** on the same page to the production origin. It is the fallback
Supabase uses when a redirect target is missing or rejected, and leaving it at
`http://localhost:3000` sends real users to a dead address.

## 4. Turn on email confirmation

**Authentication** → Providers → Email → enable *Confirm email*.

This is the one item here that is a correctness issue rather than a missing
feature, and it is worth understanding before deciding when to do it.

### How signing in with Google works for an account that has a password

No application code arranges this. Supabase links identities that share an email
address to a single user automatically: someone who registered with a password and
later presses *Continue with Google* keeps one account, one profile row and one
strategy library, and does not need the password to get in. That is the behaviour
this app relies on, and it is Supabase's default.

### Why `mailer_autoconfirm: true` makes that unsafe

With *Confirm email* off, every signup is marked confirmed the moment it is
created — nobody has to prove they can read the inbox. Automatic linking then
matches on an address that was never verified, and two things follow:

- **Pre-account takeover.** Anyone can register `victim@gmail.com` with a password
  of their choosing. When the real owner later signs in with Google, Supabase links
  the two identities into one account — and the attacker's password now opens it.
- **The password can vanish.** Supabase removes other *unconfirmed* identities when
  it links to an existing user. An unverified email identity is exactly that, so a
  user's password sign-in can be dropped the first time they use Google.

Turning *Confirm email* on fixes both: the address is proven before anything links
to it, and the email identity is confirmed, so it survives.

### What changes when you turn it on

New signups must click a link before they can sign in. The app already handles
that path — `signUpWithEmail` returns `confirmation-required` and the login page
shows a "Confirm your email" notice naming the address. Existing accounts are
unaffected; they are already marked confirmed and stay signed in.

Also check **Authentication** → Emails that the confirmation template's link
points at the production Site URL, since that is the address people will be
clicking from their inbox.

### The caveat linking cannot solve

Linking matches on the email address, so it only merges accounts when the provider
hands over the *same* address. Google always does. Apple, when the user picks
*Hide My Email*, hands over a `privaterelay.appleid.com` address instead — which
matches nothing, and creates a second, separate account with an empty library.
Nothing in Supabase or in this app can join those two, because the whole point of
the relay is that the real address is never disclosed. It is a reason to lead with
Google in the UI, which the login page does.
