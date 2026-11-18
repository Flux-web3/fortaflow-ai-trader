// Types for vercel-preflight.mjs, so Bun tests can import the one copy of the preflight.

export declare const VERCEL_TEAM_SLUG: string;
export declare const VERCEL_TEAM_ID: string;
export declare const VERCEL_PROJECT_ID: string;
export declare const VERCEL_PROJECT_NAME: string;
export declare const GITHUB_REPO: string;
export declare const PRODUCTION_APP_HOSTS: readonly string[];

export declare class PreviewTargetError extends Error {}

export interface CliResult {
  code: number;
  stdout: string;
  stderr: string;
}

export interface VerifiedTarget {
  deploymentId: string;
  url: string;
  host: string;
  branch: string;
  sha: string;
  target: string;
  readyState: string;
}

export declare function assertPreviewHostShape(
  name: string,
  value: string,
  options?: { allowLocal?: boolean },
): { host: string; local: boolean };
export declare function assertExpectedTarget(expected: { branch: string; sha: string }): void;
export declare function runVercelCli(
  args: string[],
  options?: { bin?: string },
): Promise<CliResult>;
export declare function validateDeployment(
  deployment: unknown,
  expected: { requestedHost: string; branch: string; sha: string },
): VerifiedTarget;
export declare function verifyPreviewDeployment(
  previewUrl: string,
  options: {
    branch: string;
    sha: string;
    run?: (args: string[]) => Promise<CliResult>;
  },
): Promise<VerifiedTarget>;
