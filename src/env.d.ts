/// <reference types="vite/client" />

// Declares the environment variables this app reads, so TypeScript knows their
// type. Without this, `import.meta.env.VITE_SUPABASE_URL` is a compile error:
// tsconfig sets `noPropertyAccessFromIndexSignature`, which forbids reaching
// through Vite's catch-all `[key: string]: any` index signature with dot access.
//
// Anything prefixed VITE_ is baked into the browser bundle at build time and is
// therefore PUBLIC. Never declare a secret here.

interface ImportMetaEnv {
  /** e.g. https://mviixxdgkwjbkqnsozkr.supabase.co */
  readonly VITE_SUPABASE_URL: string;
  /** The publishable (a.k.a. "anon public") key. Safe to expose. */
  readonly VITE_SUPABASE_ANON_KEY: string;
  /**
   * Optional. The public origin the site is served from, e.g. https://fortaflow.app —
   * no trailing slash. When set, social-card images, og:url and the canonical link are
   * absolute, which LinkedIn, X and Facebook require. When unset they stay root-relative.
   */
  readonly VITE_SITE_URL?: string;
  /**
   * Optional, fail-closed. Exactly "true" shows the FFR-070 volume-alerts UI; anything
   * else (including unset) hides it. Set it only where migration 0026 is applied. Not an
   * access control: see src/lib/vieAlerts/flag.ts.
   */
  readonly VITE_VIE_ALERTS_UI_ENABLED?: string;
  /**
   * Optional, fail-closed. Exactly "true" shows the SPR-08 journal attribution UI (version
   * attribution, trade times and zones, the identity-based CSV import, planned versus
   * actual, event history); anything else (including unset) keeps the pre-SPR-08 journal.
   * Set it only where migration 0027 is applied. Not an access control: see
   * src/lib/journalAttribution/flag.ts.
   */
  readonly VITE_JOURNAL_ATTRIBUTION_UI_ENABLED?: string;
  /**
   * Optional, fail-closed (SPR-09, src/lib/operations/flags.ts). Exactly "true" turns each on;
   * set one only where its migration is applied: 0029 + the account-data function, 0028, 0030.
   */
  readonly VITE_ACCOUNT_DATA_UI_ENABLED?: string;
  readonly VITE_BACKTEST_ATTEMPTS_ENABLED?: string;
  readonly VITE_PRODUCT_MEASUREMENT_ENABLED?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
