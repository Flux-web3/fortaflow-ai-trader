/**
 * FFB-048: what an account export contains, and what it leaves out and why.
 *
 * Every public table that can hold a person's data is in exactly one of these lists.
 * tests/db/account-data.local.test.ts compares them with the live schema, so a table added
 * later fails the build until someone decides.
 */
export interface ExportTable {
  table: string;
  /** Unique and ordered: pages are read by it. */
  key: string;
  /** The column naming the person; `user_id` unless stated. */
  owner?: string;
}

const byId = (...tables: string[]): ExportTable[] => tables.map((table) => ({ table, key: "id" }));

export const EXPORT_TABLES: readonly ExportTable[] = [
  { table: "profiles", key: "id", owner: "id" },
  ...byId(
    "strategies",
    "strategy_versions",
    "strategy_version_confirmations",
    "strategy_drafts",
    "strategy_imports",
    "backtests",
    "backtest_trades",
    "backtest_attempts",
    "stress_tests",
    "journal_entries",
    "journal_entry_images",
    "journal_entry_events",
    "journal_import_batches",
  ),
  { table: "journal_import_rows", key: "row_number" },
  { table: "trade_adherence", key: "entry_id" },
  ...byId(
    "adherence_violations",
    "alerts",
    "broker_connections",
    "broker_trades",
    "provider_connections",
    "provider_accounts",
    "provider_balances",
    "provider_executions",
    "provider_instruments",
    "provider_orders",
    "provider_positions",
    "provider_sync_cursors",
    "provider_sync_jobs",
    "provider_transactions",
    "vie_watchlists",
    "vie_watchlist_items",
    "vie_alert_rules",
    "vie_alert_events",
    "vie_alert_evaluations",
    "vie_alert_deliveries",
    "product_measurement_consents",
  ),
  { table: "product_events", key: "event_id" },
];

/** Shown to the person in the export itself. */
export const NOT_EXPORTED: Readonly<Record<string, string>> = {
  broker_credentials:
    "Access tokens for connected accounts. Secrets are never sent to a browser; deleting the account deletes them.",
  provider_credentials:
    "Encrypted exchange API keys. Secrets are never sent to a browser; deleting the account deletes them.",
  connector_devices:
    "The name, version and dates of each computer you paired, shown on the connection's page, and its hashed token, which is never sent to a browser. Deleting the account deletes them.",
  connector_pairings:
    "Hashed, short-lived pairing codes. Secrets are never sent to a browser; deleting the account deletes them.",
  account_credential_changes:
    "When your password, email, phone or another way to sign in last changed, to protect your account from somebody else deleting it. Deleting the account deletes it.",
  product_measurement_exclusions:
    "An internal list of staff and test accounts to leave out of statistics.",
};

/**
 * Held outside `public`, by the sign-in and file services. The email and name on the login are
 * the ones in `profiles`. Anything held that is in no list here makes the export say it is
 * incomplete (buildExport.ts).
 */
const LOGIN = "Kept by the sign-in service. Deleting the account deletes it.";
export const NOT_EXPORTED_ELSEWHERE: Readonly<Record<string, string>> = {
  "auth.users": `Your login: email, password hash and sign-in dates. ${LOGIN}`,
  "auth.identities": `How you sign in. ${LOGIN}`,
  "auth.sessions": `Where you are signed in, with browser and network address. ${LOGIN}`,
  "auth.refresh_tokens": `Secrets that keep you signed in. ${LOGIN}`,
  "auth.flow_state": `Short-lived sign-in attempts. ${LOGIN}`,
  "auth.one_time_tokens": `Email confirmation and reset codes. ${LOGIN}`,
  "auth.mfa_factors": `Second sign-in steps. ${LOGIN}`,
  "auth.mfa_recovery_code_sets": `Recovery codes. ${LOGIN}`,
  "auth.oauth_authorizations": `Apps you allowed to use your login. ${LOGIN}`,
  "auth.oauth_consents": `Apps you allowed to use your login. ${LOGIN}`,
  "auth.webauthn_challenges": `Passkey sign-in attempts. ${LOGIN}`,
  "auth.webauthn_credentials": `Passkeys. ${LOGIN}`,
  "auth.audit_log_entries": `Sign-in history, if the service keeps any. ${LOGIN}`,
};

export const NOT_ON_THE_SERVER =
  "Price files and results under Personal data are kept only in the browser that imported them. " +
  "FortaFlow has no copy, so they are not in this file. Neither is what other companies keep: " +
  "Anthropic, for what you sent to the AI features, and the brokers and exchanges you connected.";
