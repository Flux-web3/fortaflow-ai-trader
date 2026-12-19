# MT5 read-only sync: architecture, security, hosting, cost and acceptance plan

Status: **plan for approval**. Nothing here is purchased, provisioned or deployed. No credentials
have been requested or received. This plan builds on the FFB-134 managed gateway (draft PR #34,
branch `ccr-3406d4c6-7ca5we-mt-gateway`). That gateway is implemented and tested only against a
simulated broker and a fake terminal. It has **not** run against real MT5.

Constraints held throughout:

- First-party and managed. No MetaApi and no paid per-account bridge.
- Investor (read-only) credentials only. Investor credentials never authorize trading
  (AC-EIE-05).
- No order execution code path (FFR-036 stays Conditional).

## 1. Architecture (unchanged from FFB-134)

```
Browser ─TLS─▶ Edge fn `integrations` ── seals password with gateway PUBLIC key (ECDH P-256 → HKDF → AES-256-GCM,
                                         AAD = format|purpose "mt5-investor-readonly"|connection|user|server|login)
                    │ RLS-scoped RPCs
                    ▼
Postgres: mt_gateway_connections · mt_gateway_credentials (no client SELECT) · mt_gateway_jobs · mt_gateway_audit
                    ▲ service-role RPCs only (lease, heartbeat, credential, finish)
Gateway manager (always-on host) ── fair scheduler, governors (global / per-user / terminal cap / memory budget)
   └─ one child process per account job (minimal env; credential on stdin only)
        └─ portable MT5 terminal in a per-account WINEPREFIX (Option A) + FortaFlowBridge.mq5 (file IPC, no trade calls)
             └─ snapshot → existing connector mappers → `connector` ingest (per-job rotated device token)
```

Sync semantics:

- **Backfill:** 90 days, fetched in 30-day windows.
- **Incremental sync:** a 3-day overlap.
- **Idempotent upsert:** on `(user_id, account_id, external_id)`.
- **Pruning:** only on a final, complete snapshot.
- **Timestamps:** broker server time is converted to UTC with a measured offset.

## 2. Security model

| Threat                                   | Control (implemented in PR #34 unless marked)                                                                                                                                                                                                    |
| ---------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Password exposed in transit or at Edge   | TLS. Sealed at the Edge with the gateway public key, so the Edge cannot decrypt it.                                                                                                                                                              |
| Credential read back by a client         | `mt_gateway_credentials` has RLS on with no policy, and no `authenticated` SELECT.                                                                                                                                                               |
| Ciphertext replayed onto another account | The AAD binds purpose, connection, user, server and login.                                                                                                                                                                                       |
| Master (trading) password supplied       | Refused by field name at the Edge. At runtime, a hello reporting `tradeAllowed !== false` ends the job with `trade_credential_refused` and deletes the credential.                                                                               |
| Bridge or EA places orders               | The EA has no trade functions. The terminal starts with `AllowLiveTrading=0`. The R-64 `no-order-write` guard fails the build if trade calls appear.                                                                                             |
| Stale or rogue worker                    | Leases expire. A revoked connection cannot fetch, heartbeat or finish (SQL-tested).                                                                                                                                                              |
| Secrets in logs or env                   | Child env is limited to HOME/PATH/LANG/TZ/WINEDEBUG. Logs pass through a redactor. The startup ini (0600) and `accounts.dat` are deleted.                                                                                                        |
| Host compromise (**operational, to do**) | SSH keys only, no password auth. Unattended security updates. Host firewall with egress to broker servers and Supabase only. Private key held in the host secret store, never in the repo or chat. Disk encryption where the provider offers it. |
| Revocation                               | Deletes the credential, cancels jobs, revokes the device and purges the terminal directory.                                                                                                                                                      |

How credentials enter the system:

- Customers type investor passwords only into the FortaFlow UI.
- For acceptance testing, the operator's demo investor password goes through the same UI, or through
  the environment's secure credential form. **Never through chat.**

## 3. Hosting alternatives and actual prices (checked 18 Dec 2026)

Only figures read from the provider's own pricing page are marked **official**. Third-party
figures are marked as such and must be confirmed in the provider console before purchase.

| Option | Provider and plan                    | vCPU / RAM | Monthly                                   | Source and note                                                                                                                                             |
| ------ | ------------------------------------ | ---------- | ----------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A      | DigitalOcean Basic `s-2vcpu-4gb`     | 2 / 4 GiB  | **$24.00** (hourly $0.03571, capped)      | Official: digitalocean.com/pricing/droplets.                                                                                                                |
| A      | DigitalOcean Basic `s-4vcpu-8gb`     | 4 / 8 GiB  | **$48.00**                                | Official, same page.                                                                                                                                        |
| A      | Hetzner CX23 / CX33 (cost-optimized) | 2/4, 4/8   | **€5.99 / €8.99** excl. VAT, "incl. IPv4" | Official: hetzner.com/cloud/cost-optimized. **The page showed EU locations as "currently unavailable" on 18 Dec.** Do not plan on it until it is orderable. |
| A      | Hetzner CPX22 / CPX32 (regular)      | 2/4, 4/8   | **€16.99–19.99 / €30.49–35.99** excl. VAT | Official: hetzner.com/cloud/regular-performance. Also marked unavailable in EU on 18 Dec.                                                                   |
| A      | OVHcloud VPS-1 / VPS-2               | 2/4, 4/8   | "from $4.54 / $8.50"                      | **Unverified.** The page fetch was truncated. Commitment-term conditions are unknown.                                                                       |
| B      | Azure B2s Windows, East US, PAYG     | 2 / 4 GiB  | ≈ **$36.21** compute only                 | Third party (cloudprice.net, Sep 2026). Azure's static page shows no per-SKU rows. Disk, IP and egress are extra: one estimate puts the total at $50–60.    |
| B      | AWS t3.medium Windows, us-east-1     | 2 / 4 GiB  | ≈ **$39.71** (730 h × $0.0544)            | Third party. Linux is $0.0416/h, about $30.37. EBS and egress are extra.                                                                                    |

Reading the prices:

- Option A (Linux and Wine) costs about **$6–$48 a month** for the first host.
- Option B (Windows with the official MT5 Python package) costs about **$40–$60 a month** for the
  same size, before storage.
- Contabo was not checked: its page refused automated access.
- Prices change. Hetzner raised prices during 2026, and the third-party pages disagree with one
  another.

**Recommended first host:** DigitalOcean `s-2vcpu-4gb` at $24 a month. Its price is verified
official and it can be ordered now. Use hourly billing for acceptance (§5). Keep the plan
provider-neutral, and move to Hetzner if it becomes orderable and the Wine terminal proves stable there.

## 4. Scaling assumptions (a model, not measured)

Nothing below has been measured on a real terminal. These are inputs to replace in §5.

- Terminal memory: the community reports 300–400 MB idle per MT5 terminal under Wine, and it is
  disputed (mql5.com forum). PR #34 uses 512 MiB as a placeholder, with a 1 GiB host budget.
- The gateway runs a terminal only for the length of a sync job, not continuously. So capacity is
  bounded by **concurrent terminals × job duration**, not by connected accounts.
- Capacity per host ≈ `terminal_cap × sync_interval ÷ job_duration`. With 2 terminals, a 15-minute
  interval and 60 s per incremental job (an assumption), that gives about **30 accounts per 2 vCPU /
  4 GiB host**. With 4 terminals on 4 vCPU / 8 GiB it gives about 60.
- Disk: each account keeps a portable terminal copy plus history cache, size **unmeasured**. The
  starting budget is 1 GB per account, so 80 GB of disk holds about 60 accounts.
- Cost per account at the modelled capacity is about **$0.80 a month** (DO $24 ÷ 30). This assumes
  the job duration holds, which is the largest unknown.
- Freemium defaults stay at 2 connections per user and 2 terminals per host until §5 replaces them
  with measured figures.

## 5. Real-terminal acceptance plan

Prerequisites, each needing your approval:

1. A paid host. The suggestion is an hourly DO droplet, about $0.04 an hour, destroyed after the
   test.
2. A **demo** MT5 account from a broker, with its investor password.
3. The gateway key pair, generated on the host. The private key never leaves the host.
4. Migration 0025 applied to a **non-production** Supabase project: local or staging, never
   production.

| #   | Test                                                                                                  | Pass criterion                                                                                                                        |
| --- | ----------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| R1  | Install Wine and portable MT5. Start the terminal headless with `AllowLiveTrading=0`.                 | The terminal starts and the bridge EA writes hello within 120 s.                                                                      |
| R2  | Investor login on the demo account.                                                                   | Hello reports `tradeAllowed=false`, and the job proceeds.                                                                             |
| R3  | **Master** password on the same demo account (negative test).                                         | The job ends `trade_credential_refused`, and the credential row is deleted.                                                           |
| R4  | 90-day backfill.                                                                                      | Deals, orders and positions match the terminal's History tab, row for row, by ticket. Timestamps are in UTC with the measured offset. |
| R5  | Incremental sync after one new demo trade, placed manually in the broker's own app, not by FortaFlow. | Exactly one new deal. No duplicates on re-run (idempotency).                                                                          |
| R6  | Revoke.                                                                                               | Credential deleted, jobs cancelled, terminal directory purged, and a re-fetch is refused.                                             |
| R7  | Two concurrent accounts at terminal cap 2.                                                            | Both complete. Peak RSS per terminal is recorded and replaces the 512 MiB placeholder.                                                |
| R8  | Measurements.                                                                                         | Job durations (cold and warm), disk per account and CPU are recorded and replace the §4 assumptions.                                  |
| R9  | Grep the host logs and the database for the password and the investor login.                          | No plaintext occurrence.                                                                                                              |
| R10 | Kill the worker mid-job.                                                                              | The lease expires, the job retries, and no partial prune happens.                                                                     |

The evidence goes in `docs/integrations/mt5-acceptance-<date>.md`, with command output and no
secrets. Only after R1–R10 pass can FFB-134 move to "Tested". A production rollout is a separate
approval.

## 6. Decisions requested

1. Approve the hosting option (A: Linux/Wine on DO $24/mo recommended; or B: Windows ≈$40–60/mo) and the hourly acceptance host.
2. Approve obtaining a broker demo account (free) for R1–R10.
3. Confirm a non-production Supabase target for migration 0025.
