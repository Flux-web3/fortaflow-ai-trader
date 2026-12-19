/**
 * Vercel deployment preflight for the browser harness.
 *
 * WHY A HOSTNAME RULE IS NOT ENOUGH
 * Every Vercel deployment, production included, gets a unique URL of the same shape
 * (`fortaflow-ai-trader-<hash>-flux-build.vercel.app`). A list of production aliases can
 * refuse the aliases, but it cannot tell a unique production URL from a Preview, and
 * aliases move from deployment to deployment. So the browser may only be pointed at a
 * deployment whose metadata, read from Vercel itself with the operator's own signed-in
 * CLI session, says all of the following:
 *
 *   - readyState is READY;
 *   - target is Preview (`null` or "preview"); "production" and anything else refuse;
 *   - it belongs to this Vercel project and team;
 *   - its Git source is github.com/Flux-web3/fortaflow-ai-trader;
 *   - its branch is the expected QA branch, and that branch is not `main`;
 *   - its commit SHA is exactly the expected full 40-character SHA (no prefix matching);
 *   - its team ownership is positively evidenced (`ownerId` and/or `team.id`), not merely
 *     "not contradicted".
 *
 * If the metadata cannot be fetched, is not JSON, lacks a field, or two sources of the
 * same fact disagree, the run is refused. Unknown means no.
 *
 * WHERE THE METADATA COMES FROM
 * `vercel api /v13/deployments/<host>?withGitRepoInfo=true --scope <team> --raw`, which
 * calls the documented "Get a deployment by ID or URL" endpoint with the CLI's existing
 * login. The fields read below are the documented v13 deployment object: `id`, `url`,
 * `readyState`, `target`, `projectId`, `ownerId` (and `team.id` where returned), `name`,
 * `alias`, `meta.githubCommit*`,
 * `meta.github{Org,Repo}` and, with `withGitRepoInfo`, `gitSource`. Nothing here creates,
 * uses or revokes a protection bypass.
 *
 * WHAT THE CALLER GETS BACK
 * The deployment's own unique URL. The harness browses that, not the URL it was given,
 * so an alias that moves after this check cannot redirect the run to another deployment.
 */

import { spawn } from "node:child_process";

export const VERCEL_TEAM_SLUG = "flux-build";
export const VERCEL_TEAM_ID = "team_4UZsBli9Ci6SOD03FuUHQKM4";
export const VERCEL_PROJECT_ID = "prj_xD3yBw5mq2MKV9rID0iHI0apGkof";
export const VERCEL_PROJECT_NAME = "fortaflow-ai-trader";
export const GITHUB_REPO = "flux-web3/fortaflow-ai-trader";

/** Hosts that always point at production: the domain, the team alias, the main-branch alias. */
export const PRODUCTION_APP_HOSTS = Object.freeze([
  "fortaflow-ai-trader.vercel.app",
  "fortaflow-ai-trader-flux-build.vercel.app",
  "fortaflow-ai-trader-git-main-flux-build.vercel.app",
]);

/**
 * The only hosts this project's deployments are served from: unique deployment URLs and
 * git-branch aliases, both `fortaflow-ai-trader-<something>-flux-build.vercel.app`.
 */
const PROJECT_HOST = /^fortaflow-ai-trader-[a-z0-9][a-z0-9-]*-flux-build\.vercel\.app$/;

export class PreviewTargetError extends Error {
  constructor(message) {
    super(`REFUSING TO RUN: ${message}`);
    this.name = "PreviewTargetError";
  }
}

const isLocal = (host) => host === "localhost" || host === "127.0.0.1" || host === "[::1]";

/**
 * Static check, no network. Accepts a project deployment host that is not a production
 * alias, or — only when `allowLocal` — a local dev server. Anything else is refused:
 * an arbitrary HTTPS host is not a FortaFlow Preview.
 */
export function assertPreviewHostShape(name, value, { allowLocal = false } = {}) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new PreviewTargetError(`${name} is not a valid URL.`);
  }
  const host = url.hostname.toLowerCase();
  if (isLocal(host)) {
    if (allowLocal) return { host, local: true };
    throw new PreviewTargetError(`${name} is a local address; that is only allowed in local mode.`);
  }
  if (url.protocol !== "https:") throw new PreviewTargetError(`${name} must be https.`);
  if (PRODUCTION_APP_HOSTS.includes(host)) {
    throw new PreviewTargetError(`${name} is a PRODUCTION alias. Use a Preview deployment URL.`);
  }
  if (!PROJECT_HOST.test(host)) {
    throw new PreviewTargetError(
      `${name} is not a ${VERCEL_PROJECT_NAME} deployment on the ${VERCEL_TEAM_SLUG} team.`,
    );
  }
  return { host, local: false };
}

/** Expected-target configuration, checked before anything is fetched. */
export function assertExpectedTarget({ branch, sha }) {
  if (!branch) throw new PreviewTargetError("QA_EXPECTED_BRANCH is required.");
  if (branch === "main" || branch === "master") {
    throw new PreviewTargetError(
      `QA_EXPECTED_BRANCH is ${branch}; QA runs only on a branch Preview.`,
    );
  }
  if (!sha || !/^[0-9a-f]{40}$/i.test(sha)) {
    throw new PreviewTargetError(
      "QA_EXPECTED_SHA must be the full 40-character commit SHA; abbreviations are refused.",
    );
  }
}

/** Runs the Vercel CLI; resolves with its exit code and output. Never logs the output. */
export function runVercelCli(args, { bin = process.env.QA_VERCEL_BIN || "vercel" } = {}) {
  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let child;
    try {
      child = spawn(bin, args, { stdio: ["ignore", "pipe", "pipe"] });
    } catch (error) {
      resolve({ code: -1, stdout: "", stderr: String(error) });
      return;
    }
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    child.on("error", (error) => resolve({ code: -1, stdout, stderr: String(error) }));
    child.on("close", (code) => resolve({ code: code ?? -1, stdout, stderr }));
  });
}

const lower = (value) => (typeof value === "string" ? value.toLowerCase() : undefined);

/** Every non-empty value of one fact must agree; at least one must exist. */
function agreed(label, values) {
  const present = values.filter((value) => typeof value === "string" && value.length > 0);
  if (present.length === 0) throw new PreviewTargetError(`deployment metadata has no ${label}.`);
  const distinct = new Set(present.map((value) => value.toLowerCase()));
  if (distinct.size > 1) {
    throw new PreviewTargetError(`deployment metadata disagrees about its ${label}.`);
  }
  return present[0];
}

/**
 * Validate one deployment object against the expected target. Pure: exported so tests
 * can feed it recorded or synthetic metadata.
 */
export function validateDeployment(deployment, { requestedHost, branch, sha }) {
  if (typeof sha !== "string" || !/^[0-9a-f]{40}$/i.test(sha)) {
    throw new PreviewTargetError("the expected SHA must be a full 40-character commit SHA.");
  }
  if (!deployment || typeof deployment !== "object") {
    throw new PreviewTargetError("deployment metadata is not an object.");
  }
  const meta = deployment.meta && typeof deployment.meta === "object" ? deployment.meta : {};
  const git =
    deployment.gitSource && typeof deployment.gitSource === "object" ? deployment.gitSource : {};

  if (deployment.readyState !== "READY") {
    throw new PreviewTargetError(
      `deployment is not READY (readyState: ${JSON.stringify(deployment.readyState ?? null)}).`,
    );
  }
  if (!("target" in deployment)) {
    throw new PreviewTargetError("deployment metadata has no target field.");
  }
  const target = deployment.target;
  if (target === "production") {
    throw new PreviewTargetError("deployment target is PRODUCTION.");
  }
  if (target !== null && target !== "preview") {
    throw new PreviewTargetError(`deployment target is ${JSON.stringify(target)}, not Preview.`);
  }
  if (typeof deployment.projectId !== "string") {
    throw new PreviewTargetError("deployment metadata has no projectId.");
  }
  if (deployment.projectId !== VERCEL_PROJECT_ID) {
    throw new PreviewTargetError(`deployment belongs to a different Vercel project.`);
  }
  // Team ownership must be evidenced, not merely not contradicted. The v13 object carries
  // `ownerId`; some responses also nest `team: { id }`. Every value present must be the
  // FortaFlow team, and at least one must be present.
  const team = deployment.team && typeof deployment.team === "object" ? deployment.team : {};
  const teamIds = [deployment.ownerId, team.id].filter(
    (value) => value !== undefined && value !== null,
  );
  if (teamIds.length === 0) {
    throw new PreviewTargetError("deployment metadata does not identify its owning team.");
  }
  if (teamIds.some((value) => value !== VERCEL_TEAM_ID)) {
    throw new PreviewTargetError(`deployment belongs to a different Vercel team.`);
  }
  if (deployment.name !== undefined && deployment.name !== VERCEL_PROJECT_NAME) {
    throw new PreviewTargetError("deployment name does not match the Vercel project.");
  }

  const repo = agreed("repository", [
    meta.githubOrg && meta.githubRepo ? `${meta.githubOrg}/${meta.githubRepo}` : undefined,
    meta.githubCommitOrg && meta.githubCommitRepo
      ? `${meta.githubCommitOrg}/${meta.githubCommitRepo}`
      : undefined,
    git.org && git.repo ? `${git.org}/${git.repo}` : undefined,
  ]);
  if (lower(repo) !== GITHUB_REPO) {
    throw new PreviewTargetError(`deployment was built from another repository (${repo}).`);
  }
  if (git.type !== undefined && git.type !== "github") {
    throw new PreviewTargetError(
      `deployment git source is ${JSON.stringify(git.type)}, not GitHub.`,
    );
  }

  const deployedBranch = agreed("branch", [meta.githubCommitRef, git.ref]);
  if (deployedBranch === "main" || deployedBranch === "master") {
    throw new PreviewTargetError(`deployment was built from ${deployedBranch}.`);
  }
  if (deployedBranch !== branch) {
    throw new PreviewTargetError(`deployment branch is ${deployedBranch}, expected ${branch}.`);
  }

  const deployedSha = lower(agreed("commit SHA", [meta.githubCommitSha, git.sha]));
  if (!/^[0-9a-f]{40}$/.test(deployedSha ?? "")) {
    throw new PreviewTargetError("deployment commit SHA is not a full SHA.");
  }
  if (deployedSha !== sha.toLowerCase()) {
    throw new PreviewTargetError(
      `deployment commit is ${deployedSha.slice(0, 12)}, expected ${sha.slice(0, 12)}.`,
    );
  }

  const uniqueHost = lower(deployment.url);
  if (!uniqueHost || !PROJECT_HOST.test(uniqueHost) || PRODUCTION_APP_HOSTS.includes(uniqueHost)) {
    throw new PreviewTargetError("deployment metadata has no usable unique URL.");
  }
  const aliases = Array.isArray(deployment.alias) ? deployment.alias.map(lower) : [];
  if (requestedHost !== uniqueHost && !aliases.includes(requestedHost)) {
    throw new PreviewTargetError(
      "the requested host is neither the deployment's unique URL nor one of its aliases.",
    );
  }
  if (aliases.some((alias) => PRODUCTION_APP_HOSTS.includes(alias))) {
    throw new PreviewTargetError("deployment currently carries a PRODUCTION alias.");
  }

  return {
    deploymentId: String(deployment.id ?? ""),
    url: `https://${uniqueHost}`,
    host: uniqueHost,
    branch: deployedBranch,
    sha: deployedSha,
    target: target ?? "preview",
    readyState: deployment.readyState,
  };
}

/**
 * Fetch and validate. `run` is injectable for tests; the default shells out to the CLI.
 * Throws PreviewTargetError for every refusal; never returns an unverified target.
 */
export async function verifyPreviewDeployment(
  previewUrl,
  { branch, sha, run = runVercelCli } = {},
) {
  assertExpectedTarget({ branch, sha });
  const { host } = assertPreviewHostShape("PREVIEW_URL", previewUrl);
  const result = await run([
    "api",
    `/v13/deployments/${encodeURIComponent(host)}?withGitRepoInfo=true`,
    "--scope",
    VERCEL_TEAM_SLUG,
    "--raw",
  ]);
  if (!result || result.code !== 0) {
    throw new PreviewTargetError(
      "could not read the deployment from Vercel (is the Vercel CLI installed and logged in " +
        `to the ${VERCEL_TEAM_SLUG} team?).`,
    );
  }
  let deployment;
  try {
    deployment = JSON.parse(result.stdout);
  } catch {
    throw new PreviewTargetError("Vercel returned something other than JSON for the deployment.");
  }
  if (deployment && typeof deployment === "object" && "error" in deployment) {
    throw new PreviewTargetError("Vercel returned an error for the deployment.");
  }
  return validateDeployment(deployment, { requestedHost: host, branch, sha });
}
