/**
 * Before deletion is switched on, and after any change to the stores: do the two record stores
 * behave like separate ones? Run by the operator with the same setting the function will get.
 *
 *   bun scripts/ops/check-record-stores.ts        DELETION_RECORD_STORES, SUPABASE_URL and
 *                                                 SUPABASE_SERVICE_ROLE_KEY from the environment
 *
 * It writes one small file, `probe-<id>.txt`, to each store and tries to misuse it. The file names
 * nobody and stays, because a good store does not let us remove it. It never prints a token.
 * Exit code 0 only when every check passed. That is NOT proof of independence: see the end of its
 * output for what only people can confirm.
 */
import { randomUUID } from "node:crypto";
import { lookup } from "node:dns/promises";
import { httpStore, storeSettings } from "../../supabase/functions/account-data/records.ts";

const setting = process.env["DELETION_RECORD_STORES"];
const project = process.env["SUPABASE_URL"] ?? "";
const key = process.env["SUPABASE_SERVICE_ROLE_KEY"] ?? "";

let failed = 0;
const check = (what: string, ok: boolean) => {
  if (!ok) failed += 1;
  console.log(`${ok ? "PASS" : "FAIL"}  ${what}`);
};

async function main() {
  if (!project || !key) throw new Error("SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY is not set");
  const stores = storeSettings(setting, project, key);
  check("separate domains, tokens, providers, administrators and locations are declared", true);

  const local = new URL(project).hostname === "127.0.0.1";
  const addresses = await Promise.all(
    stores.map(async ({ url }) =>
      (await lookup(new URL(url).hostname, { all: true })).map((a) => a.address),
    ),
  );
  if (!local) {
    const all = addresses.flat();
    check("no two of them answer at the same address", new Set(all).size === all.length);
  }

  const name = `probe-${randomUUID()}.txt`;
  const text = "FortaFlow: a test of this store. It is about nobody.";
  for (const [i, store] of stores.entries()) {
    const at = `${store.url.replace(/\/+$/, "")}/${name}`;
    const other = stores[(i + 1) % stores.length]!;
    const send = async (method: string, token: string | null, body?: string) => {
      const response = await fetch(at, {
        method,
        redirect: "error",
        signal: AbortSignal.timeout(5000),
        ...(token ? { headers: { Authorization: `Bearer ${token}` } } : {}),
        ...(body === undefined ? {} : { body }),
      });
      return { ok: response.ok, text: await response.text() };
    };
    const still = async () => {
      const now = await send("GET", store.token);
      return now.ok && now.text === text;
    };
    const who = `store ${i + 1}`;
    check(
      `${who} does not claim to have what it was never given`,
      !(await send("GET", store.token)).ok,
    );
    check(`${who} refuses to write without a token`, !(await send("PUT", null, text)).ok);
    check(
      `${who} refuses to write with another store's token`,
      !(await send("PUT", other.token, text)).ok,
    );
    const saved = await httpStore(store.url, store.token)
      .save(name, text)
      .then(
        () => true,
        () => false,
      );
    check(`${who} keeps what it is given`, saved);
    check(
      `${who} refuses to read with another store's token, or none`,
      !(await send("GET", other.token)).ok && !(await send("GET", null)).ok,
    );
    await send("PUT", store.token, "changed");
    check(`${who} does not let the function change a record`, saved && (await still()));
    await send("DELETE", store.token);
    check(`${who} does not let the function remove a record`, saved && (await still()));
  }

  console.log("\nOnly people can confirm the rest. Declared, and NOT checked:");
  for (const [i, s] of stores.entries())
    console.log(`  store ${i + 1}: ${s.provider}; run by ${s.administrator}; in ${s.location}`);
  console.log(
    [
      "Ask, and write down the answers:",
      "  - Do they belong to different companies, also behind the name (resellers, one cloud under both)?",
      "  - Are the accounts, sign-in emails, second factors, recovery and payment all separate?",
      "  - Can any one person, or one password manager, change both?",
      "  - Can an administrator replace or remove a record, and is there a log of it?",
      "  - What happens to the records if a bill is not paid or the account is closed?",
    ].join("\n"),
  );
}

main().then(
  () => process.exit(failed ? 1 : 0),
  (error: unknown) => {
    // The message only: a request's own error could carry an address with a secret in it.
    console.error(`REFUSED  ${error instanceof Error ? error.message : "unknown error"}`);
    process.exit(2);
  },
);
