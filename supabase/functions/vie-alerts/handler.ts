/**
 * The request handler, separate from Deno.serve so it can be tested with injected env,
 * store and clock. Unattended only: there is no user path. Users read their alerts,
 * watchlists and rules directly through RLS; nothing here acts on a user's behalf.
 *
 *   POST { "action": "evaluate" | "deliver" | "tick" | "purge" }
 *   header x-vie-alerts-secret: <VIE_ALERTS_RUN_SECRET>
 *
 * Order of checks: method, secret (401, identical reply whether the secret is wrong or
 * unset), action, configuration (503 with the missing setting NAMES). Nothing in any reply
 * echoes a header, a secret or a stored value.
 */
import {
  ACTIONS,
  type Action,
  type Env,
  readConfig,
  SECRET_HEADER,
  verifySecret,
} from "./core/config.ts";
import { type AlertStore, runDelivery, runEvaluation } from "./core/run.ts";

export interface HandlerDeps {
  env: Env;
  store: () => AlertStore;
  purge: (keepDays: number) => Promise<number>;
  now: () => number;
}

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

export async function handle(request: Request, deps: HandlerDeps): Promise<Response> {
  if (request.method !== "POST") return json(405, { error: "method_not_allowed" });
  if (
    !(await verifySecret(request.headers.get(SECRET_HEADER), deps.env("VIE_ALERTS_RUN_SECRET")))
  ) {
    return json(401, { error: "unauthorized" });
  }
  let action: Action;
  try {
    const body = (await request.json()) as { action?: unknown };
    if (!(ACTIONS as readonly unknown[]).includes(body.action)) throw new Error("bad action");
    action = body.action as Action;
  } catch {
    return json(400, { error: "bad_request", actions: ACTIONS });
  }

  const config = readConfig(deps.env);
  if (!config.ok) {
    return json(503, {
      error: config.disabled ? "disabled" : "not_configured",
      problems: config.problems,
    });
  }

  const store = deps.store();
  const nowMs = deps.now();
  if (action === "purge") return json(200, { action, purged: await deps.purge(30) });

  const result: {
    action: Action;
    environment: string;
    evaluation?: Awaited<ReturnType<typeof runEvaluation>>;
    delivery?: Awaited<ReturnType<typeof runDelivery>>;
  } = {
    action,
    environment: config.environment,
  };
  if (action === "evaluate" || action === "tick") {
    result.evaluation = await runEvaluation(store, { nowMs, policy: config.policy });
  }
  if (action === "deliver" || action === "tick") {
    result.delivery = await runDelivery(store, deps.now());
  }
  const failed = result.evaluation?.status === "failed";
  return json(failed ? 500 : 200, result);
}
