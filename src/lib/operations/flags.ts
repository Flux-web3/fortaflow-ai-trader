/**
 * SPR-09: which of its server-backed parts are in this build?
 *
 * Three build-time, fail-closed switches with the same contract as
 * VITE_JOURNAL_ATTRIBUTION_UI_ENABLED: only the exact value `true` (surrounding whitespace
 * ignored) turns one on. Each belongs to one migration and must stay off until that migration
 * is applied, so a build of `main` works against a database without any of them:
 *
 *   VITE_ACCOUNT_DATA_UI_ENABLED         0029 + the `account-data` function: export, delete
 *   VITE_BACKTEST_ATTEMPTS_ENABLED       0028: record each attempt's operational state
 *   VITE_PRODUCT_MEASUREMENT_ENABLED     0030: consent choice and presentation events
 *
 * The privacy notice reads the same switches, so it describes the build it ships in.
 *
 * NOT an authorization boundary: they are compiled into public JavaScript and grant nothing.
 */
export function parseFlag(raw: unknown): boolean {
  return typeof raw === "string" && raw.trim() === "true";
}

export const ACCOUNT_DATA_UI_ENABLED = parseFlag(import.meta.env.VITE_ACCOUNT_DATA_UI_ENABLED);
export const BACKTEST_ATTEMPTS_ENABLED = parseFlag(import.meta.env.VITE_BACKTEST_ATTEMPTS_ENABLED);
export const PRODUCT_MEASUREMENT_ENABLED = parseFlag(
  import.meta.env.VITE_PRODUCT_MEASUREMENT_ENABLED,
);
