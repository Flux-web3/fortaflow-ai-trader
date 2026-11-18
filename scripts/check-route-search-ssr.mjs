/**
 * SSR check for the routes that validate their query string.
 *
 * A failed `validateSearch` makes TanStack Start answer HTTP 500, so a hand-edited URL
 * such as `/accounts/connect?from=not-onboarding` used to take the page down. The unit
 * tests in tests/lib/validation/routeSearch.test.ts pin the schemas; this pins what a
 * real server does with real URLs, which needs a running server and so cannot live in
 * `bun test`.
 *
 * What each case asserts:
 *   - no response in the chain is a 5xx;
 *   - a valid URL renders directly (200);
 *   - an invalid or JSON-parsed value is canonicalised by the router with a redirect
 *     (307) whose Location no longer carries the bad value, and that Location renders 200;
 *   - no rendered body contains Zod issue text.
 *
 * Run against a dev or preview server (any Supabase URL works; nothing here needs data):
 *   node scripts/check-route-search-ssr.mjs http://127.0.0.1:5173
 * Exits 1 on the first failed expectation, after printing every case.
 */

const base = process.argv[2] ?? "http://127.0.0.1:5173";

/** [path, expected first status, text the redirect target must not contain, ...] */
const CASES = [
  ["/accounts/connect", 200],
  ["/accounts/connect?from=onboarding", 200],
  ["/accounts/connect?provider=binance", 200],
  ["/accounts/connect?from=not-onboarding", 307, "from="],
  ["/accounts/connect?from=123", 307, "from="],
  ["/accounts/connect?provider=%7B%22a%22%3A1%7D", 307, "provider="],
  ["/accounts/connect?provider=123", 307],
  ["/accounts/oauth", 200],
  ["/accounts/oauth?provider=coinbase&code=abc&state=xyz", 200],
  ["/accounts/oauth?error=access_denied", 200],
  ["/accounts/oauth?provider=coinbase&code=123456&state=42", 307],
  ["/accounts/oauth?provider=coinbase&code=%7B%22a%22%3A1%7D&state=s", 307, "code="],
  ["/accounts/oauth?provider=coinbase&code=a&code=b&state=s", 307, "code="],
  ["/accounts/oauth?provider=coinbase&code=true&state=null", 307, "code=", "state="],
  ["/backtests/new", 200],
  ["/backtests/new?strategyId=abc-123", 200],
  ["/backtests/new?strategyId=123", 307],
  ["/backtests/new?strategyId=%5B1%2C2%5D", 307, "strategyId="],
  ["/alerts/new", 200],
  ["/alerts/new?strategyId=abc-123", 200],
  ["/alerts/new?strategyId=123", 307],
  ["/alerts/new?strategyId=%7B%7D", 307, "strategyId="],
];

const ZOD_TEXT = /invalid_type|invalid_value|invalid_union|SearchParamError/;

async function get(path) {
  const response = await fetch(new URL(path, base), { redirect: "manual" });
  return {
    status: response.status,
    location: response.headers.get("location"),
    body: await response.text(),
  };
}

let failed = 0;
for (const [path, expected, ...forbidden] of CASES) {
  const problems = [];
  const first = await get(path);
  let summary = `${first.status}`;
  if (first.status !== expected) problems.push(`expected ${expected}, got ${first.status}`);
  if (ZOD_TEXT.test(first.body)) problems.push("body contains Zod issue text");

  if (first.status === 307) {
    if (!first.location) problems.push("redirect without a Location");
    else {
      for (const text of forbidden) {
        if (first.location.includes(text)) problems.push(`Location still carries "${text}"`);
      }
      const second = await get(first.location);
      summary += ` -> ${first.location} -> ${second.status}`;
      if (second.status !== 200) problems.push(`redirect target answered ${second.status}`);
      if (ZOD_TEXT.test(second.body)) problems.push("redirect target contains Zod issue text");
    }
  }

  const ok = problems.length === 0;
  if (!ok) failed++;
  console.log(
    `${ok ? "ok  " : "FAIL"} ${path}  ${summary}${ok ? "" : `  (${problems.join("; ")})`}`,
  );
}

console.log(`\n${CASES.length - failed}/${CASES.length} passed`);
process.exit(failed === 0 ? 0 : 1);
