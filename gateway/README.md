# FortaFlow MT5 gateway

Runs FortaFlow-managed, read-only MetaTrader 5 sessions on a FortaFlow-controlled Linux host.
Design, security and proof status: [`docs/integrations/mt-managed-gateway.md`](../docs/integrations/mt-managed-gateway.md).

**Not deployed. Not proven against a real MT5 terminal.**

## Processes

- `src/managerMain.ts`: the long-running manager. Leases jobs, opens credentials, spawns workers.
- `src/workerMain.ts`: one process per account job. No database access, no key material.
- `mql5/FortaFlowBridge.mq5`: read-only EA inside each terminal; talks to the worker by files.

## Configuration (environment)

| Variable                                                                                                                                                                    | Secret  | Notes                                                                                        |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------- | -------------------------------------------------------------------------------------------- |
| `MT_GATEWAY_SUPABASE_URL`                                                                                                                                                   | no      | https (loopback http allowed for local tests)                                                |
| `MT_GATEWAY_SERVICE_ROLE_KEY`                                                                                                                                               | **yes** | removed from `process.env` at start                                                          |
| `MT_GATEWAY_OPEN_JWK`                                                                                                                                                       | **yes** | P-256 private JWK; removed from `process.env` at start                                       |
| `MT_GATEWAY_INGEST_URL`                                                                                                                                                     | no      | the `connector` Edge Function URL                                                            |
| `MT_GATEWAY_RUNTIME`                                                                                                                                                        | no      | `wine-mt5` (default). `simulated` needs `MT_GATEWAY_ALLOW_SIMULATED=1` and is for tests only |
| `MT_GATEWAY_TEMPLATE_DIR`                                                                                                                                                   | no      | reviewed portable MT5 install, copied per account                                            |
| `MT_GATEWAY_DATA_ROOT`                                                                                                                                                      | no      | absolute; per-account dirs are created 0700                                                  |
| `MT_GATEWAY_WINE`, `MT_GATEWAY_WORKER_ID`, `MT_GATEWAY_TICK_MS`, `MT_GATEWAY_HISTORY_DAYS`, `MT_GATEWAY_MAX_TERMINALS`, `MT_GATEWAY_MAX_JOBS`, `MT_GATEWAY_HOST_MEMORY_MIB` | no      | optional, range-checked                                                                      |

Generate a key pair with `generateGatewayKeyPair()` from
`supabase/functions/integrations/core/gatewaySeal.ts`. Put the **public** JWK on the
`integrations` Edge Function as `MT_GATEWAY_SEAL_PUBLIC_JWK`; keep the private one only in the
gateway host's secret store. Never commit either.

## Run

```
bun gateway/src/managerMain.ts
```

Linux only (Wine, POSIX process groups). Tests: `bun test tests/gateway`.
