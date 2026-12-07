# FortaFlow-managed MetaTrader 5 gateway (FFB-134)

> **Status: implemented and tested against a simulated broker and a fake terminal. NOT proven
> against a real MetaTrader 5 terminal or broker, and NOT deployed.** The customer-off proof
> with a real MT5 demo account is **blocked** (§6). Live trading is not implemented and is
> structurally excluded from the read-only worker.

The customer enters a broker server, an account number and the **investor (read-only)
password**, and ticks a consent box. Everything after that runs on infrastructure FortaFlow
controls: nothing is installed on the customer's computer, and syncing continues while it is
off. This supersedes the customer-installed connector described in
[`metatrader.md`](./metatrader.md) and [`mt5-connector-plan.md`](./mt5-connector-plan.md) as the
path offered to new customers.

No MetaApi subscription, no paid per-account bridge, no third-party MetaTrader connectivity
provider, and no connection fee charged to users. That is **not** the same as zero cost: the
gateway needs an always-on Linux host that FortaFlow pays for (§8).

---

## 1. Audit inventory (what existed and was reused)

| Existing piece                                                                                             | Reused as                                                                        |
| ---------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------- |
| `provider_connections`, `provider_accounts/positions/orders/executions`, `provider_sync_jobs` (0008, 0014) | The data contract. The gateway writes nothing new into account data.             |
| `connector_devices` (0012) + `supabase/functions/connector` ingest                                         | Authenticated ingest. The gateway is a "device" whose token is rotated per job.  |
| Connector mappers (`accountRow`, `positionRow`, `orderRow`, `dealRow`)                                     | Normalisation. The gateway's snapshot mapper is tested against the real mappers. |
| Upsert on `(user_id, account_id, external_id)`; prune only when `final` and `positions` present            | Idempotency and "never delete on partial".                                       |
| `provider_*` vs VIE/MAVI market-data tables                                                                | Kept separate: account data never enters market-data stores.                     |
| `tests/security/no-order-write.test.ts` (R-64)                                                             | Extended to the gateway and MQL5 sources.                                        |

Defect found in the superseded Python connector: it treated MT5 server time as UTC. The gateway
converts broker server time to UTC with a measured offset (§5).

## 2. Architecture

```
Browser ──managed-connect──▶ Edge `integrations`  (seals with gateway PUBLIC key)
                                  │  mt_gateway_create / mt_gateway_store_credential (JWT, RLS)
                                  ▼
                       Postgres: mt_gateway_connections · mt_gateway_credentials · mt_gateway_jobs · mt_gateway_audit
                                  ▲  mt_gateway_g_* (service role only)
Gateway manager (Linux, always on) ── lease → open credential (PRIVATE key) → rotate device token
      │ one child process per account job (minimal env, credential on stdin only)
      ▼
workerMain ── WineMt5Runtime ── portable MT5 terminal (per-account WINEPREFIX) ── FortaFlowBridge.mq5 (file IPC)
      │
      └─▶ Edge `connector` ingest (device token) ──▶ provider_* tables ──▶ existing UI
```

| Concern                                                      | Where                                                                                      |
| ------------------------------------------------------------ | ------------------------------------------------------------------------------------------ |
| Registry, credential vault, jobs/outbox, audit               | `supabase/migrations/0025_mt_managed_gateway.sql`                                          |
| Sealing (ECDH P-256 → HKDF-SHA-256 → AES-256-GCM, AAD-bound) | `supabase/functions/integrations/core/gatewaySeal.ts`                                      |
| Customer actions                                             | `supabase/functions/integrations/actions/managed.ts` (`managed-connect`, `managed-revoke`) |
| Scheduler, fair admission, freemium governor, backoff        | `gateway/src/governor.ts`, `gateway/src/manager.ts`                                        |
| State machine                                                | `gateway/src/transitions.ts`, `src/lib/integrations/managedMt.ts`                          |
| Per-account isolation                                        | `gateway/src/runners.ts` (`ChildProcessRunner`), `gateway/src/wine.ts`                     |
| Bridge protocol and mapping                                  | `gateway/mql5/FortaFlowBridge.mq5`, `gateway/src/bridge.ts`                                |
| Long-running process                                         | `gateway/src/managerMain.ts`                                                               |
| Customer UI                                                  | `src/components/integrations/ManagedMtPanel.tsx` on `/accounts`                            |

## 3. Option A vs Option B

|                   | **A: Linux + Wine + MQL5 bridge EA** (implemented)                      | **B: Windows + `MetaTrader5` Python package**                           |
| ----------------- | ----------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| Host cost         | Cheapest Linux VM class                                                 | Windows licence/VM class, typically higher                              |
| Official support  | MetaQuotes does not support Wine; community-proven only                 | Official package, Windows-only                                          |
| Account switching | One terminal per account (per-account copy and prefix)                  | One terminal per process; same isolation need                           |
| Trade capability  | EA uses no trade functions; terminal started with `AllowLiveTrading=0`  | Package exposes `order_send`; must be excluded by code review and guard |
| Proven here       | Supervisor, IPC and mapping with a fake terminal; **not** with real MT5 | **Not testable**: no Windows host                                       |

Neither option has been proven end to end. A is implemented because it is the cheaper always-on
host and keeps trade calls out of the bridge's vocabulary. If Wine proves unreliable on the
broker set that matters, B reuses everything except `wine.ts` and the EA.

**MT4**: not supported. MT4 needs a different terminal, a different EA (MQL4) and has no Python
package. It is a separate investigation, and the UI does not offer it.

## 4. Security

- The password goes browser → Edge once over TLS, and is sealed there to the gateway's
  **public** key. The Edge tier cannot decrypt it. The private key lives only in the gateway
  host's secret store (`MT_GATEWAY_OPEN_JWK`) and is removed from `process.env` on start.
- The seal is bound (AAD) to format, purpose `mt5-investor-readonly`, connection, user, server
  and login: a ciphertext copied into another row does not open.
- `mt_gateway_credentials` has RLS on with no policy, and `authenticated` cannot select it. The
  browser never reads a credential back.
- A credential is released only to a valid, unexpired lease on a non-revoked connection
  (`mt_gateway_g_credential`). Stale workers cannot heartbeat, fetch, rotate or finish.
- Revoke deletes the credential, cancels jobs, revokes the device and purges the per-account
  terminal directory. A restarted worker cannot fetch it again (SQL-tested).
- Child processes get `HOME`, `PATH`, `LANG`, `TZ`, `WINEDEBUG` only. The credential and the
  per-job device token arrive on stdin. Logs pass through a redactor.
- The terminal's startup ini (0600) is deleted at hello and at stop; `accounts.dat` is removed.
- Master passwords are refused by field name at the Edge, and by behaviour at validation: a
  hello reporting `tradeAllowed !== false` ends the job with `trade_credential_refused` and the
  credential is deleted.
- R-64 guard: no `OrderSend`, `OrderSendAsync`, `OrderCheck`, `CTrade`, `#include <Trade\…>` or
  MQL4 order-write call anywhere in `gateway/`, mutation-tested.

## 5. Sync semantics

- **Validate** is a probe: it never moves the cursor. Success queues a backfill.
- **Backfill**: up to 90 days in 30-day windows. **Incremental**: from the cursor minus a 3-day
  overlap, so late-booked deals are re-read. Upserts make overlap idempotent.
- The cursor advances only to the end of the leading run of **complete** windows. A partial
  window never becomes "no data", and positions are pruned only when the read was complete.
- Broker time: offset = `TimeTradeServer() − TimeGMT()`, rounded to 15 min, measured per job.
  Limitation: a DST change inside one window uses one offset for that window.
- **Stale** is derived on read: age > cadence × 3 (default 1 h × 3), or state `error`. Stale
  data is never labelled live in the UI.

## 6. Proof status and blockers

| Claim                                                     | Evidence                                       | Status                            |
| --------------------------------------------------------- | ---------------------------------------------- | --------------------------------- |
| Sealing, binding, tamper refusal                          | `tests/gateway/seal.test.ts`                   | Unit-tested                       |
| Lease/credential/revoke invariants                        | `tests/sql/mt_gateway.sql` on a local Postgres | SQL-tested, mutation-checked      |
| Customer flow + gateway through real DB, RLS, GoTrue      | `tests/db/mt-gateway.local.test.ts`            | Local stack, **simulated broker** |
| Child-process isolation, crash, timeout, real HTTP ingest | `tests/gateway/process.test.ts`                | Local, simulated broker           |
| Wine supervisor, file IPC, journal auth-failure detection | `tests/gateway/process.test.ts`                | **Fake terminal, not MetaTrader** |
| MQL5 EA compiles and runs                                 | —                                              | **Not done**: no MetaEditor       |
| Real MT5 demo login, sync while the customer is off       | —                                              | **Blocked**                       |

Why the real proof is blocked (re-checked 2026-12-07):

- `download.mql5.com`, `download.terminal.free` and `www.metatrader5.com` are refused by this
  environment's egress proxy, so no MT5 terminal can be installed here.
- No MT5 demo credentials have been provided through an environment-injected secret.
- No always-on FortaFlow-controlled Linux host exists; the current free infrastructure (Supabase
  Edge Functions, Vercel) cannot run a persistent terminal.

Wine 9.0 is installable from Ubuntu 24.04 `universe` (not installed). Host here: 4 vCPU, 16 GiB.

## 7. Freemium governors

Defaults in `gateway/src/model.ts`: 2 managed connections per user, 2 terminals and 2 concurrent
jobs per host, 1 job per user, 90 days of history, hourly cadence, 200 queued jobs, 5 attempts
with full-jitter backoff (30 s → 30 min). Admission refuses with a reason
(`global_concurrency`, `user_concurrency`, `terminal_cap`, `memory_budget`) that the UI shows.

**Measured** (simulated or fake terminal, _not MT5_): one child job 46–51 ms; one fake-terminal
validate 156 ms. Terminal memory (512 MiB) and host budget (1 GiB) are **placeholders** until a
real terminal is measured.

## 8. Cost

The vendor fee is zero. Infrastructure is not. The minimum is one always-on Linux VM able to run
two Wine MT5 terminals (estimate 2 vCPU / 2–4 GiB) plus storage for per-account terminal copies.
That is a paid resource and needs owner approval; none has been purchased or activated.

## 9. Future execution (designed, disabled — FFR-036)

Trading would need a **different** credential purpose (not `mt5-investor-readonly`), a different
key pair, a separate worker image that is the only code allowed to contain trade calls, explicit
per-order user confirmation, and its own risk review. None of it exists. The read-only worker
cannot open a trade-purpose seal, and the R-64 guard fails the build if trade calls appear here.

## 10. Deployment (not done)

See [`gateway/README.md`](../../gateway/README.md). Prerequisites: migration 0025 on the target
project, `MT_GATEWAY_SEAL_PUBLIC_JWK` on the `integrations` function, the private key in the
gateway host's secret store, and a reviewed MT5 terminal template. Without the public key the
Edge action fails closed and the UI points customers to CSV import.
