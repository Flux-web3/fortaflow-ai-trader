/**
 * The readiness gate in front of MetaApi's client API.
 *
 * WHAT BROKE, AND WHY IT NEEDED A TEST RATHER THAN A FIX
 * MetaApi hands back an account id from provisioning one to three minutes before the
 * terminal behind that id has logged in to the broker. The code `ensureReady` replaces
 * treated the id as permission to read, so the client API answered
 *
 *   504  "It seems like the account <uuid> is not connected to broker yet, please retry
 *         in a few minutes. (<transaction id>)"
 *
 * and because the caller only special-cased 404 that sentence was written to
 * `broker_connections.last_error` and the row went to 'error'. The trader was shown
 * "Needs attention" on an account under a minute from working, and nothing ever asked
 * again. Every first MT5 connection failed this way.
 *
 * WHAT EVERY ASSERTION BELOW IS ACTUALLY ABOUT
 * One boolean. `BrokerError.retryable` is the only thing `broker/index.ts` branches on:
 * true writes `{ status: 'pending', last_error: '' }` and the client asks again; false
 * writes `{ status: 'error', last_error: message }` and the card says a human is needed.
 * Both directions of getting it wrong are silent and expensive — false-when-true pins a
 * working account as broken for ever, true-when-false hides a rejected password behind a
 * spinner that never resolves. Nothing in the codebase catches either, because both look
 * like a successful function call. So the classification is pinned here state by state.
 *
 * THE OTHER HALF: THE REGION
 * MetaApi's client API is regional with no global alias, and an account deployed to one
 * region answers 404 on another region's host — indistinguishable, from the caller's
 * side, from an account that has been deleted. That is why `ensureReady` returns a region
 * instead of a boolean and why both readers take one as an argument. A replica may live in
 * a different region from its primary and may be the copy that is up, so "which region"
 * has to be read off the node that is actually connected, not off the account or off
 * `METAAPI_REGION`.
 *
 * These tests describe `supabase/functions/broker/metaapi.ts` as it stands. Where current
 * behaviour is narrower than the product rule it is meant to satisfy, that is asserted as
 * it is and called out in a comment, because a test bent until it agrees with the source
 * is worth nothing.
 */

import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";

import { BrokerError } from "../../../supabase/functions/broker/shared.ts";
import {
  accountInformation,
  deployAccount,
  ensureReady,
  pullHistory,
} from "../../../supabase/functions/broker/metaapi.ts";

/* ------------------------------------------------------------------ */
/* Harness                                                             */
/* ------------------------------------------------------------------ */

/**
 * An account id shaped like MetaApi's own, so the id-leak assertions have something
 * realistic to fail on. It is the id from the production incident recorded in
 * `scrubProviderIds`, which is public in that comment already.
 */
const ACCOUNT = "5d53f294-24da-4618-bd53-2c9b9142f7cd";

/** A bare 32-hex transaction id, the second identifier MetaApi echoes back. */
const TRANSACTION = "f691bd5df8384874a7367d9364e26cbd";

/** The verbatim body of the 504 this whole gate exists to stop being recorded as fatal. */
const NOT_CONNECTED_YET =
  `It seems like the account ${ACCOUNT} is not connected to broker yet, ` +
  `please retry in a few minutes. (${TRANSACTION})`;

/**
 * Deliberately not "new-york", which is `requestedRegion()`'s fallback.
 *
 * If a test resolved to the env value or to the hardcoded default, and either happened to
 * equal the account's own region, the assertion would pass while the bug it is aimed at —
 * reading the wrong host for a per-account region — was fully present. Three distinct
 * values keep the three sources of a region apart.
 */
const ENV_REGION = "singapore";
const PRIMARY_REGION = "london";
const REPLICA_REGION = "new-york";

const TEST_ENV: Record<string, string> = {
  // Obvious placeholder. A real token in a repository is a real token, wherever it sits.
  METAAPI_TOKEN: "test-token-not-a-real-secret",
  METAAPI_REGION: ENV_REGION,
};

interface DenoStub {
  env: { get(name: string): string | undefined };
}

/**
 * A cast, for the same reason `tests/actions/connect-connector.test.ts` casts: the `Deno`
 * in `edge-globals.d.ts` is a namespace, and a namespace is not a property of
 * `typeof globalThis`, so there is nothing to assign to without asserting a shape first.
 */
const globals = globalThis as unknown as { Deno?: DenoStub; fetch: typeof fetch };

const realDeno = globals.Deno;
const realFetch = globals.fetch;
const denoWasAbsent = !("Deno" in globals);

interface Observed {
  url: string;
  method: string;
}

/** Every request the module made, in order, for the tests that assert on a URL. */
let observed: Observed[] = [];

/** What the stubbed `fetch` answers with. Set per test. */
let answer: (request: Observed) => Response = () => new Response(null, { status: 500 });

/**
 * `new Response(body, { status })` throws on a null-body status, so 204 has to be built
 * without one. Getting this wrong turns "deploy succeeded" into a thrown TypeError from
 * inside the harness, which reads as a source failure.
 */
const reply = (status: number, body?: unknown): Response =>
  status === 204 || status === 304
    ? new Response(null, { status })
    : new Response(typeof body === "string" ? body : JSON.stringify(body ?? {}), { status });

/** MetaApi's error envelope, with the fields the module actually reads. */
const errorBody = (message: string, code?: string): unknown => ({
  id: 3,
  error: "Error",
  message,
  ...(code === undefined ? {} : { details: code }),
});

/** One provisioning account node. Absent fields stay absent, as MetaApi leaves them. */
const node = (over: Record<string, unknown>): Record<string, unknown> => ({
  _id: ACCOUNT,
  login: "1234567",
  server: "ICMarketsSC-Demo",
  ...over,
});

/** Answer the provisioning read with this account, and any deploy with a bare 204. */
const provisioningReturns = (account: Record<string, unknown>): void => {
  answer = (request) => (request.url.endsWith("/deploy") ? reply(204) : reply(200, account));
};

/**
 * The rejected promise from an `await`, as a `BrokerError`.
 *
 * `expect(...).toThrow()` matches on the message, and the message is not what any of this
 * is about — every assertion here needs the `retryable` flag off the instance.
 */
async function failureOf(run: Promise<unknown>): Promise<BrokerError> {
  try {
    await run;
  } catch (cause) {
    expect(cause).toBeInstanceOf(BrokerError);
    return cause as BrokerError;
  }
  throw new Error("expected the call to reject, and it resolved");
}

/**
 * The two id shapes that must not reach a trader's screen — MetaApi's account uuid and
 * its bare 32-hex transaction id. Same patterns `scrubProviderIds` strips downstream.
 */
const ID_SHAPES = [
  /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/i,
  /\b[0-9a-f]{32}\b/i,
];

const expectNoIds = (message: string): void => {
  for (const shape of ID_SHAPES) expect(message).not.toMatch(shape);
};

beforeEach(() => {
  observed = [];
  // Assigned per test rather than once at module scope: `bun test tests` runs every file
  // in one process and `tests/actions/connect-connector.test.ts` installs its own `Deno`
  // at import time with a different env in it. Whichever file loads first would otherwise
  // decide whether METAAPI_TOKEN exists here.
  globals.Deno = { env: { get: (name) => TEST_ENV[name] } };
  globals.fetch = ((input: unknown, init?: RequestInit) => {
    const request: Observed = { url: String(input), method: init?.method ?? "GET" };
    observed.push(request);
    return Promise.resolve(answer(request));
  }) as unknown as typeof fetch;
});

afterEach(() => {
  globals.fetch = realFetch;
});

afterAll(() => {
  // Restored rather than left in place. Forty-nine other files share this global object,
  // and a `Deno` that answers only MetaApi's two secrets is worse for them than no `Deno`
  // at all — it turns "this module must not touch Deno" into a passing test.
  if (denoWasAbsent) delete globals.Deno;
  else globals.Deno = realDeno;
  globals.fetch = realFetch;
});

/* ------------------------------------------------------------------ */
/* ensureReady — the ready case, and which region it reports           */
/* ------------------------------------------------------------------ */

describe("ensureReady, when the terminal is up and logged in", () => {
  test("resolves to the account's own region, not to METAAPI_REGION", async () => {
    // The failure this guards is not a crash. An account deployed to London, read on the
    // Singapore host, answers 404 — which the client API documents as "not provisioned",
    // so the caller retries for ever against a host that will never hold it. Reading the
    // region off the account is the only thing that distinguishes the two.
    provisioningReturns(
      node({ region: PRIMARY_REGION, state: "DEPLOYED", connectionStatus: "CONNECTED" }),
    );

    expect(await ensureReady(ACCOUNT)).toBe(PRIMARY_REGION);
    expect(TEST_ENV["METAAPI_REGION"]).toBe(ENV_REGION);
  });

  test("reads the provisioning host, once, with GET", async () => {
    provisioningReturns(
      node({ region: PRIMARY_REGION, state: "DEPLOYED", connectionStatus: "CONNECTED" }),
    );
    await ensureReady(ACCOUNT);

    expect(observed).toEqual([
      {
        url: `https://mt-provisioning-api-v1.agiliumtrade.agiliumtrade.ai/users/current/accounts/${ACCOUNT}`,
        method: "GET",
      },
    ]);
  });

  test("a connected replica counts, and reports the replica's region", async () => {
    // MetaApi routes to whichever copy is up, and its own `waitConnected` accepts the
    // primary or any replica. A gate that only looked at the primary would report a
    // perfectly working account as "still connecting" indefinitely — and returning the
    // primary's region for a replica's connection sends every later read to a host where
    // that copy is not deployed.
    provisioningReturns(
      node({
        region: PRIMARY_REGION,
        state: "DEPLOYED",
        connectionStatus: "DISCONNECTED",
        accountReplicas: [
          { region: REPLICA_REGION, state: "DEPLOYED", connectionStatus: "CONNECTED" },
        ],
      }),
    );

    expect(await ensureReady(ACCOUNT)).toBe(REPLICA_REGION);
  });

  test("the primary wins when both it and a replica are connected", async () => {
    provisioningReturns(
      node({
        region: PRIMARY_REGION,
        state: "DEPLOYED",
        connectionStatus: "CONNECTED",
        accountReplicas: [
          { region: REPLICA_REGION, state: "DEPLOYED", connectionStatus: "CONNECTED" },
        ],
      }),
    );

    expect(await ensureReady(ACCOUNT)).toBe(PRIMARY_REGION);
  });

  test("both halves of the pair are required, in both directions", async () => {
    // `state` says a terminal is running; `connectionStatus` says it has logged in to the
    // broker. The 504 in the file header is exactly the gap between the two, so a gate
    // that checked either field alone would let the original bug straight through.
    provisioningReturns(
      node({ region: PRIMARY_REGION, state: "DEPLOYED", connectionStatus: "CONNECTED" }),
    );
    await expect(ensureReady(ACCOUNT)).resolves.toBe(PRIMARY_REGION);

    // Logged in, on a terminal MetaApi has not finished starting.
    provisioningReturns(
      node({ region: PRIMARY_REGION, state: "DEPLOYING", connectionStatus: "CONNECTED" }),
    );
    expect((await failureOf(ensureReady(ACCOUNT))).retryable).toBe(true);

    // Running, and not yet logged in. This is the production case.
    provisioningReturns(
      node({ region: PRIMARY_REGION, state: "DEPLOYED", connectionStatus: "DISCONNECTED" }),
    );
    expect((await failureOf(ensureReady(ACCOUNT))).retryable).toBe(true);
  });

  test("falls back to the requested region only when the live node names none", async () => {
    // Not a preference, a last resort: a node with no `region` is the one case where there
    // is nothing better to guess with, and guessing beats throwing on an account that is
    // otherwise ready.
    provisioningReturns(node({ state: "DEPLOYED", connectionStatus: "CONNECTED" }));

    expect(await ensureReady(ACCOUNT)).toBe(ENV_REGION);
  });
});

/* ------------------------------------------------------------------ */
/* ensureReady — the classification, state by state                    */
/* ------------------------------------------------------------------ */

describe("ensureReady, when the account is on its way", () => {
  /** Every state MetaApi leaves on its own, given a minute or two. */
  const onItsWay: [string, string][] = [
    ["CREATED", "DISCONNECTED"],
    ["DEPLOYING", "DISCONNECTED"],
    // The two that produce the 504. DEPLOYED means the terminal is running; it has not
    // reached the broker yet, which is a wait rather than a fault.
    ["DEPLOYED", "DISCONNECTED"],
    ["DEPLOYED", "DISCONNECTED_FROM_BROKER"],
  ];

  for (const [state, connectionStatus] of onItsWay) {
    test(`${state} + ${connectionStatus} is retryable and says nothing is wrong`, async () => {
      provisioningReturns(node({ region: PRIMARY_REGION, state, connectionStatus }));

      const failure = await failureOf(ensureReady(ACCOUNT));
      expect(failure.retryable).toBe(true);
      // The sentence has to survive being shown, because it is: the caller turns a
      // retryable sync failure into `Account connected. <message>`. "Still connecting"
      // is a status; a status code or a stack would read as a defect.
      expect(failure.message).toContain("Still connecting");
      // Retryable means `last_error` is cleared, so this path cannot leak an id — but it
      // is the path a 504 body would have flowed through, so it is worth pinning.
      expectNoIds(failure.message);
    });
  }

  test("an unrecognised state is treated as on its way, not as broken", async () => {
    // Open-world by design. MetaApi can add a state, and a gate that defaulted to
    // non-retryable would mark every account in a newly-named transitional state as
    // needing attention — the exact failure mode this file was written to remove.
    provisioningReturns(
      node({ region: PRIMARY_REGION, state: "SOMETHING_NEW", connectionStatus: "CONNECTING" }),
    );

    expect((await failureOf(ensureReady(ACCOUNT))).retryable).toBe(true);
  });

  test("no deploy is fired at an account that is already starting", async () => {
    // Deploying a DEPLOYING account is a no-op at MetaApi, but it is a billable call and
    // one more thing to go wrong on a path taken every 15 seconds by the client's refresh.
    provisioningReturns(
      node({ region: PRIMARY_REGION, state: "DEPLOYING", connectionStatus: "DISCONNECTED" }),
    );
    await failureOf(ensureReady(ACCOUNT));

    expect(observed.filter((request) => request.url.endsWith("/deploy"))).toEqual([]);
  });
});

describe("ensureReady, when the account will never start on its own", () => {
  /** The states in `FAILED`: MetaApi will sit in these however long anyone waits. */
  const terminal = ["DEPLOY_FAILED", "REDEPLOY_FAILED", "DELETE_FAILED", "DELETING"];

  for (const state of terminal) {
    test(`${state} is NOT retryable`, async () => {
      provisioningReturns(
        node({ region: PRIMARY_REGION, state, connectionStatus: "DISCONNECTED" }),
      );

      const failure = await failureOf(ensureReady(ACCOUNT));
      // false is what puts the row in 'error' with the message on the card. Marking these
      // retryable would leave a trader watching a spinner over an account whose password
      // the broker is rejecting — nothing would ever say so.
      expect(failure.retryable).toBe(false);
      expect(failure.message).toContain("Disconnect it and connect it again");
      expectNoIds(failure.message);
    });
  }

  test("no deploy is fired at an account MetaApi already failed to deploy", async () => {
    // Retrying a DEPLOY_FAILED deploy is how a billing refusal becomes a loop.
    provisioningReturns(
      node({ region: PRIMARY_REGION, state: "DEPLOY_FAILED", connectionStatus: "DISCONNECTED" }),
    );
    await failureOf(ensureReady(ACCOUNT));

    expect(observed).toHaveLength(1);
  });
});

describe("ensureReady, when the account exists but nothing is running", () => {
  /** The states in `STOPPED`: a deploy is the only thing that moves these. */
  const stopped = ["UNDEPLOYED", "UNDEPLOY_FAILED", "DRAFT"];

  for (const state of stopped) {
    test(`${state} posts a deploy and is retryable`, async () => {
      // The pair is the point. Without the deploy nobody ever starts the account, so the
      // retry the trader is asked to make would have failed identically for ever; without
      // the retryable flag the account is marked broken at the moment it starts working.
      provisioningReturns(
        node({ region: PRIMARY_REGION, state, connectionStatus: "DISCONNECTED" }),
      );

      const failure = await failureOf(ensureReady(ACCOUNT));
      expect(failure.retryable).toBe(true);
      expect(observed).toEqual([
        {
          url: `https://mt-provisioning-api-v1.agiliumtrade.agiliumtrade.ai/users/current/accounts/${ACCOUNT}`,
          method: "GET",
        },
        {
          url: `https://mt-provisioning-api-v1.agiliumtrade.agiliumtrade.ai/users/current/accounts/${ACCOUNT}/deploy`,
          method: "POST",
        },
      ]);
    });
  }

  test("a deploy MetaApi refuses on billing grounds surfaces as NOT retryable", async () => {
    // The refusal that sent this integration to `reliability: "regular"` lands here, and
    // it is answerable: somebody has to top the account up. `deployAccount` throws rather
    // than swallowing it, and `ensureReady` does not catch — so the 'still starting'
    // sentence below never reaches the trader and the real reason does.
    answer = (request) =>
      request.url.endsWith("/deploy")
        ? reply(402, errorBody("To allow high reliability please top up your account"))
        : reply(200, node({ region: PRIMARY_REGION, state: "UNDEPLOYED" }));

    const failure = await failureOf(ensureReady(ACCOUNT));
    expect(failure.retryable).toBe(false);
    expect(failure.message).toContain("top up your account");
  });

  test("a deploy that fails on MetaApi's side stays retryable", async () => {
    answer = (request) =>
      request.url.endsWith("/deploy")
        ? reply(503, errorBody("Service Unavailable"))
        : reply(200, node({ region: PRIMARY_REGION, state: "UNDEPLOYED" }));

    expect((await failureOf(ensureReady(ACCOUNT))).retryable).toBe(true);
  });
});

/* ------------------------------------------------------------------ */
/* ensureReady — transport and body failures                           */
/* ------------------------------------------------------------------ */

describe("ensureReady, when the provisioning read itself fails", () => {
  test("404 is NOT retryable — the account is gone, not late", async () => {
    // The one place a 404 means something permanent. Provisioning is the register of
    // accounts MetaApi holds; an id missing from it will not reappear, and retrying every
    // 15 seconds for ever is both useless and billable. Note this is the opposite of the
    // client API's 404, asserted below, and the asymmetry is deliberate.
    answer = () => reply(404, errorBody(`Account ${ACCOUNT} not found`));

    const failure = await failureOf(ensureReady(ACCOUNT));
    expect(failure.retryable).toBe(false);
    expect(failure.message).toContain("Disconnect it here and connect it again");
    // A fixed sentence rather than MetaApi's, which quotes the uuid back at us.
    expectNoIds(failure.message);
  });

  test("500 IS retryable — the provider being down is not the trader's fault", async () => {
    answer = () => reply(500, errorBody("Internal Server Error"));

    const failure = await failureOf(ensureReady(ACCOUNT));
    expect(failure.retryable).toBe(true);
    expect(failure.message).toContain("It will be retried");
  });

  test("a 200 with an unparseable body IS retryable", async () => {
    // A proxy in front of MetaApi answering 200 with an HTML error page. `call()` keeps
    // unparseable text as a string, and a string is not the account object this needs, so
    // the state checks would otherwise read every field as "" and classify it as broken.
    answer = () => reply(200, "<html><body>502 Bad Gateway</body></html>");

    expect((await failureOf(ensureReady(ACCOUNT))).retryable).toBe(true);
  });

  test("a 200 with an empty body IS retryable", async () => {
    answer = () => reply(200, "");

    expect((await failureOf(ensureReady(ACCOUNT))).retryable).toBe(true);
  });

  test("a malformed accountReplicas field does not throw", async () => {
    // MetaApi omits the field on accounts that have no replicas, and this has to survive
    // it being absent or the wrong type — a TypeError here is not a BrokerError, so the
    // caller's `instanceof` check misses it and the row goes to 'error' with a stack.
    provisioningReturns(
      node({ region: PRIMARY_REGION, state: "CREATED", accountReplicas: "not-an-array" }),
    );

    expect((await failureOf(ensureReady(ACCOUNT))).retryable).toBe(true);
  });
});

/* ------------------------------------------------------------------ */
/* deployAccount                                                       */
/* ------------------------------------------------------------------ */

describe("deployAccount", () => {
  test("posts to the account's deploy path on the provisioning host", async () => {
    answer = () => reply(204);
    await deployAccount(ACCOUNT);

    expect(observed).toEqual([
      {
        url: `https://mt-provisioning-api-v1.agiliumtrade.agiliumtrade.ai/users/current/accounts/${ACCOUNT}/deploy`,
        method: "POST",
      },
    ]);
  });

  for (const status of [200, 202, 204]) {
    test(`${status} resolves`, async () => {
      // 204 is the documented answer; 200 and 202 are accepted rather than assumed wrong,
      // because deploying an already-running account is a no-op whichever it returns.
      answer = () => reply(status, { state: "DEPLOYING" });

      await expect(deployAccount(ACCOUNT)).resolves.toBeUndefined();
    });
  }

  test("404 is NOT retryable", async () => {
    answer = () => reply(404, errorBody(`Account ${ACCOUNT} not found`));

    const failure = await failureOf(deployAccount(ACCOUNT));
    expect(failure.retryable).toBe(false);
    expectNoIds(failure.message);
  });

  test("500 IS retryable", async () => {
    answer = () => reply(500, errorBody("Internal Server Error"));

    expect((await failureOf(deployAccount(ACCOUNT))).retryable).toBe(true);
  });

  test("an unreachable MetaApi IS retryable", async () => {
    // DNS failure, TLS failure, a dropped connection. `fetch` rejects rather than
    // resolving, and an uncaught rejection here is not a BrokerError at all — so the
    // caller cannot classify it and the row lands in 'error' with a network message.
    answer = () => {
      throw new TypeError("fetch failed");
    };

    const failure = await failureOf(deployAccount(ACCOUNT));
    expect(failure.retryable).toBe(true);
    expect(failure.message).toContain("Try again shortly");
  });
});

/* ------------------------------------------------------------------ */
/* accountInformation — the regression, and the region it reads from    */
/* ------------------------------------------------------------------ */

describe("accountInformation", () => {
  test("builds its URL from the region it was given", async () => {
    // Given, not configured. This is the argument `ensureReady` returns, and it is what
    // makes the gate unskippable: there is no region in scope for a caller that did not
    // ask whether the account was ready.
    answer = () => reply(200, { broker: "IC Markets", currency: "USD", balance: 10_000 });
    await accountInformation(ACCOUNT, PRIMARY_REGION);

    expect(observed).toEqual([
      {
        url: `https://mt-client-api-v1.${PRIMARY_REGION}.agiliumtrade.ai/users/current/accounts/${ACCOUNT}/account-information`,
        method: "GET",
      },
    ]);
  });

  test("the region reaches the host name, not just the path", async () => {
    answer = () => reply(200, {});
    await accountInformation(ACCOUNT, REPLICA_REGION);

    expect(observed[0]?.url).toStartWith(
      `https://mt-client-api-v1.${REPLICA_REGION}.agiliumtrade.ai/`,
    );
  });

  test("the 504 'not connected to broker yet' IS retryable", async () => {
    // The production regression, with the provider's real sentence. Everything else in
    // this file exists so that this never arrives; `transient()` is the second line, for
    // the account that drops off between the readiness check and the read a moment later.
    answer = () => reply(504, errorBody(NOT_CONNECTED_YET));

    const failure = await failureOf(accountInformation(ACCOUNT, PRIMARY_REGION));
    expect(failure.retryable).toBe(true);
    // Replaced, not forwarded. The provider's sentence carries both ids, and this is the
    // exact string that was rendered on a card on /accounts with both of them intact.
    expectNoIds(failure.message);
    expect(failure.message).toContain("still starting up");
  });

  test("the 'not connected to broker' text is honoured whatever the status", async () => {
    // 504 is what MetaApi sends today. The text match is not conditioned on the status
    // because the sentence says in words that it is retryable, and that is the more
    // durable signal of the two — a gateway in front of it may relabel the code.
    answer = () => reply(400, errorBody(NOT_CONNECTED_YET));

    expect((await failureOf(accountInformation(ACCOUNT, PRIMARY_REGION))).retryable).toBe(true);
  });

  test("'not synchronized' IS retryable too", async () => {
    // The same wait, one step later: the terminal has reached the broker and is still
    // pulling history down. Nothing for a trader to do about either.
    answer = () => reply(400, errorBody("Account not synchronized with broker"));

    expect((await failureOf(accountInformation(ACCOUNT, PRIMARY_REGION))).retryable).toBe(true);
  });

  test("a genuine 400-class refusal is NOT retryable", async () => {
    // A refusal with no wait in it. Marking this retryable is the mirror-image defect:
    // `last_error` is cleared, the row sits in 'pending', and the trader is shown a
    // spinner over an account that has been rejected outright.
    answer = () => reply(400, errorBody("Invalid symbol specified", "E_VALIDATION"));

    const failure = await failureOf(accountInformation(ACCOUNT, PRIMARY_REGION));
    expect(failure.retryable).toBe(false);
    expect(failure.message).toBe("Invalid symbol specified");
  });

  test("a non-retryable refusal forwards MetaApi's sentence verbatim, ids included", async () => {
    // ASSERTED AS IT IS, NOT AS IT SHOULD BE. Every sentence this module composes itself is
    // id-free, which is what the `expectNoIds` calls above establish. This one path composes
    // nothing: it forwards `body.message`, and MetaApi quotes the account uuid and the
    // transaction id back inside it. `broker/index.ts` writes that string to
    // `broker_connections.last_error`, so the raw ids do reach the database.
    //
    // Not a live leak, because `toBrokerConnection` in `src/lib/supabase/rows.ts` runs
    // `scrubProviderIds` at the point the row becomes a domain object — deliberately there
    // rather than at the render sites, after three surfaces each failed to scrub it. This
    // test exists so that the edge function's half of that arrangement is written down: the
    // scrubber is the only thing standing between a provider sentence and a trader's screen,
    // and if it is ever moved or dropped, this is the path that starts leaking again.
    answer = () => reply(400, errorBody(`Account ${ACCOUNT} is not authorized (${TRANSACTION})`));

    const failure = await failureOf(accountInformation(ACCOUNT, PRIMARY_REGION));
    expect(failure.retryable).toBe(false);
    expect(failure.message).toContain(ACCOUNT);
    expect(failure.message).toContain(TRANSACTION);
  });

  test("401 is NOT retryable — our token, and no amount of waiting fixes it", async () => {
    // A rejected METAAPI_TOKEN is an operations failure. Retrying it silently for ever is
    // how it stays unnoticed; the row going red is what makes someone look.
    answer = () => reply(401, errorBody("Authorization token expired"));

    expect((await failureOf(accountInformation(ACCOUNT, PRIMARY_REGION))).retryable).toBe(false);
  });

  test("403 is NOT retryable", async () => {
    answer = () => reply(403, errorBody("Forbidden"));

    expect((await failureOf(accountInformation(ACCOUNT, PRIMARY_REGION))).retryable).toBe(false);
  });

  for (const status of [404, 408, 429, 500, 502, 503, 504]) {
    test(`${status} from the client API IS retryable`, async () => {
      // 404 here is the opposite of 404 from provisioning, deliberately: the client API
      // documents it as the answer for an account that is not deployed to this region
      // *yet*, and an undeployed account is a wait. 429 is our own rate limit, and
      // treating a rate limit as a fault would fail a sync for succeeding too often.
      answer = () => reply(status, errorBody(`Account ${ACCOUNT} not found`));

      const failure = await failureOf(accountInformation(ACCOUNT, PRIMARY_REGION));
      expect(failure.retryable).toBe(true);
      expectNoIds(failure.message);
    });
  }

  test("a snapshot's numbers come back as numbers, and absent ones as null", async () => {
    // `toNumber` is what stops an absent equity being persisted as a real £0.00, which on
    // the connection card is indistinguishable from a blown account.
    answer = () => reply(200, { broker: "IC Markets", currency: "USD", balance: "10000.5" });

    expect(await accountInformation(ACCOUNT, PRIMARY_REGION)).toEqual({
      brokerName: "IC Markets",
      currency: "USD",
      balance: 10_000.5,
      equity: null,
      leverage: null,
    });
  });
});

/* ------------------------------------------------------------------ */
/* pullHistory — the same classification, on the other reader          */
/* ------------------------------------------------------------------ */

describe("pullHistory", () => {
  const FROM = new Date("2026-01-01T00:00:00.000Z");
  const TO = new Date("2026-08-29T00:00:00.000Z");

  test("reads the history endpoint on the region it was given", async () => {
    answer = () => reply(200, []);
    await pullHistory(ACCOUNT, FROM, TO, REPLICA_REGION);

    expect(observed[0]?.url).toBe(
      `https://mt-client-api-v1.${REPLICA_REGION}.agiliumtrade.ai/users/current/accounts/` +
        `${ACCOUNT}/history-deals/time/${FROM.toISOString()}/${TO.toISOString()}` +
        `?offset=0&limit=1000`,
    );
  });

  test("the 504 'not connected to broker yet' IS retryable here too", async () => {
    // Both readers have to agree. A first sync calls `accountInformation` and then this,
    // and an account that drops off between them would otherwise be classified two
    // different ways depending on which call happened to catch it.
    answer = () => reply(504, errorBody(NOT_CONNECTED_YET));

    const failure = await failureOf(pullHistory(ACCOUNT, FROM, TO, PRIMARY_REGION));
    expect(failure.retryable).toBe(true);
    expectNoIds(failure.message);
  });

  test("a genuine refusal mid-pagination is NOT retryable", async () => {
    // Page one succeeds with a full page, so a second request is made and refused. The
    // classification must not depend on how far the pull got.
    const page = Array.from({ length: 1000 }, (_, index) => ({
      id: String(index),
      type: "DEAL_TYPE_BALANCE",
      time: "2026-02-01T00:00:00.000Z",
      profit: 0,
    }));
    answer = (request) =>
      request.url.includes("offset=0")
        ? reply(200, page)
        : reply(400, errorBody("Invalid time range"));

    const failure = await failureOf(pullHistory(ACCOUNT, FROM, TO, PRIMARY_REGION));
    expect(failure.retryable).toBe(false);
    expect(observed).toHaveLength(2);
  });
});

/* ------------------------------------------------------------------ */
/* The env reader                                                      */
/* ------------------------------------------------------------------ */

describe("the MetaApi token", () => {
  test("a missing METAAPI_TOKEN is NOT retryable, and names the setting", async () => {
    // Deployment configuration, not a broker problem. Retrying it hides an unset secret
    // behind the same spinner a first connection uses, and the sentence has to name the
    // variable — the alternative is an "authorization failed" from MetaApi that sends
    // whoever is debugging it to the trader's password instead of to the dashboard.
    globals.Deno = { env: { get: () => undefined } };

    const failure = await failureOf(ensureReady(ACCOUNT));
    expect(failure.retryable).toBe(false);
    expect(failure.message).toContain("METAAPI_TOKEN");
    // Thrown before any request: `call()` builds the header before it fetches.
    expect(observed).toEqual([]);
  });
});
