// Types for staging-guard.mjs, so the Bun integration test can import the one copy of
// the production guard and fixture registry instead of keeping a second one in sync.

export declare const PRODUCTION_SUPABASE_REF: string;
export declare const STAGING_SUPABASE_REF: string;
export declare const PRODUCTION_APP_HOSTS: readonly string[];
export declare const SYNTHETIC_EMAIL_DOMAIN: string;

export declare class ProductionTargetError extends Error {}

export declare function assertNotProductionSupabase(config: {
  url?: string | undefined;
  keys?: Record<string, string | undefined>;
}): void;
export declare function assertNotProductionApp(
  name: string,
  value: string,
  options?: { allowLocal?: boolean },
): void;

export declare function newRunId(): string;
export declare function runTag(runId: string): string;
export declare function syntheticEmail(runId: string, label: string): string;
export declare function isSyntheticEmailFor(runId: string, email: unknown): boolean;
export declare function randomPassword(): string;
export declare function redact(text: unknown): string;

export interface FixtureEntry {
  kind: string;
  id: string;
  [detail: string]: unknown;
}

export interface FixtureRegistry {
  readonly runId: string;
  readonly tag: string;
  readonly entries: FixtureEntry[];
  add(kind: string, id: string, details?: Record<string, unknown>): void;
  of(kind: string): FixtureEntry[];
  owns(value: unknown): boolean;
}

export declare function createFixtureRegistry(runId: string): FixtureRegistry;
