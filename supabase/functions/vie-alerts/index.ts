/**
 * vie-alerts Edge Function (FFR-070): evaluates users' VIE alert rules against trusted
 * observations and delivers in-app alerts. Informational only: it reads observations and
 * writes alert records; it has no exchange, broker or order code path of any kind.
 *
 * NOT DEPLOYED AND NOT SCHEDULED by this change. Deployment, secrets and the schedule are
 * owner-approved steps in docs/operations/vie-alerts-runbook.md. Until VIE_ALERTS_ENABLED
 * is "true" and every policy value is set, every request is refused.
 */
import { createClient } from "npm:@supabase/supabase-js@2.112.3";
import { handle } from "./handler.ts";
import { type DbClient, postgresStore } from "./repo.ts";

const env = (name: string) => Deno.env.get(name);

function client(): DbClient {
  const url = env("SUPABASE_URL");
  const key = env("SUPABASE_SERVICE_ROLE_KEY");
  if (!url || !key) throw new Error("SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY is not set");
  return createClient(url, key, {
    auth: { persistSession: false, autoRefreshToken: false },
  }) as unknown as DbClient;
}

Deno.serve((request) =>
  handle(request, {
    env,
    store: () => postgresStore(client()),
    purge: async (days) => {
      const { data, error } = await client().rpc("vie_alert_purge", { p_keep_days: days });
      if (error) throw new Error("purge failed");
      return Number(data);
    },
    now: () => Date.now(),
  }).catch(() => new Response(JSON.stringify({ error: "internal" }), { status: 500 })),
);
