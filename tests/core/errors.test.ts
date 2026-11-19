/**
 * The normalised error taxonomy: the classification decisions, not the constructors.
 *
 * Five exchanges and MetaTrader have to produce one set of error kinds, and three
 * consumers act on that set — the retry loop, the sync engine, the trader. So what is
 * worth asserting here is not that `authError()` returns kind `auth`, which is one
 * line of the implementation restated, but the three things that go wrong in
 * production if the taxonomy is subtly off:
 *
 *  - retryability that disagrees with the kind, which either hammers a provider that
 *    asked us to stop or gives up on a sync that would have succeeded unchanged;
 *  - a status the mapping does not recognise throwing while it is handling an error,
 *    which loses the original failure entirely;
 *  - a credential reaching a message, because error paths are where secrets leak.
 */

import { describe, expect, test } from "bun:test";

import {
  authError,
  badRequest,
  dataIntegrityError,
  fromHttpStatus,
  IntegrationError,
  isIntegrationError,
  isRetryableKind,
  networkError,
  notSupported,
  permissionError,
  providerDown,
  rateLimited,
  redact,
  redactDeep,
  timeoutError,
  unknownError,
  type ErrorKind,
} from "../../supabase/functions/integrations/core/errors.ts";

/**
 * A 64-character hex HMAC, the shape every one of these providers actually signs
 * with. Deliberately realistic: a short fake secret would pass tests that a live
 * signature fails, because the bare-blob redaction pass has a length threshold.
 */
const HMAC = "9f2c4b7e1a8d3f6021c5e948b7d0a3f25e8c1b904d7a6f3e2c095b8471da6e3f2";

/** A signed request line of the kind a provider quotes back in an error body. */
const SIGNED_URL = `GET /api/v3/account?timestamp=1755820800000&signature=${HMAC}`;

/**
 * Retryability, spelled out as a total map over the union rather than as a list.
 *
 * `Record<ErrorKind, boolean>` is the point: adding a kind to `ErrorKind` without
 * deciding whether it is retryable stops this file compiling, which is the only
 * moment anyone is thinking about the question.
 */
const EXPECTED_RETRYABLE: Record<ErrorKind, boolean> = {
  auth: false,
  permission: false,
  rateLimit: true,
  network: true,
  timeout: true,
  providerDown: true,
  badRequest: false,
  notSupported: false,
  dataIntegrity: false,
  unknown: false,
};

const ALL_KINDS = Object.keys(EXPECTED_RETRYABLE) as ErrorKind[];

describe("retryability is decided by the kind and nowhere else", () => {
  test("every kind has one answer, and the transient four are the retryable ones", () => {
    // Getting this backwards is the failure the whole taxonomy exists to prevent:
    // retrying an `auth` failure counts towards a ban at most of these exchanges,
    // and not retrying a `network` blip abandons a sync that needed no change.
    for (const kind of ALL_KINDS) {
      expect(isRetryableKind(kind)).toBe(EXPECTED_RETRYABLE[kind]);
    }
    expect(ALL_KINDS.filter((kind) => isRetryableKind(kind)).sort()).toEqual([
      "network",
      "providerDown",
      "rateLimit",
      "timeout",
    ]);
  });

  test("an instance never disagrees with its own kind", () => {
    // `retryable` is derived rather than passed, so a constructor cannot introduce a
    // mismatch by omission — the case where a thrower forgets the flag and the retry
    // loop reads the default for the wrong kind.
    for (const kind of ALL_KINDS) {
      const error = new IntegrationError(kind, "test");
      expect(error.retryable).toBe(isRetryableKind(kind));
      expect(error.toWire().retryable).toBe(isRetryableKind(kind));
    }
  });

  test("a transient failure is retryable however it was constructed", () => {
    expect(rateLimited(1_000).retryable).toBe(true);
    expect(networkError().retryable).toBe(true);
    expect(timeoutError(30_000).retryable).toBe(true);
    expect(providerDown().retryable).toBe(true);
    expect(fromHttpStatus(429).retryable).toBe(true);
    expect(fromHttpStatus(503).retryable).toBe(true);
    expect(fromHttpStatus(504).retryable).toBe(true);
  });

  test("a permanent failure is not retryable however it was constructed", () => {
    expect(authError().retryable).toBe(false);
    expect(permissionError("executions").retryable).toBe(false);
    expect(badRequest("the window was inverted.").retryable).toBe(false);
    expect(notSupported("fundingPayments").retryable).toBe(false);
    expect(dataIntegrityError("a fill arrived with no symbol.").retryable).toBe(false);
    expect(unknownError().retryable).toBe(false);
    expect(fromHttpStatus(401).retryable).toBe(false);
    expect(fromHttpStatus(403).retryable).toBe(false);
    expect(fromHttpStatus(404).retryable).toBe(false);
  });

  test("an override is possible but has to be asked for explicitly", () => {
    // The one real case: a `providerDown` on an endpoint known to be permanently
    // broken for this account, where retrying spends the whole job's attempt budget.
    expect(providerDown(undefined, { retryable: false }).retryable).toBe(false);
    expect(isRetryableKind("providerDown")).toBe(true);
  });
});

describe("classifying an HTTP status", () => {
  test("401 is auth and 403 is permission, which are different instructions", () => {
    // 403 means the credential was accepted and then found insufficient. Telling a
    // trader to reconnect a working key sends them round a loop that cannot help.
    expect(fromHttpStatus(401).kind).toBe("auth");
    expect(fromHttpStatus(403).kind).toBe("permission");
    expect(fromHttpStatus(403).message).toContain("accepted the credential");
  });

  test("a rate limit carries a wait, and a 418 ban carries a much longer one", () => {
    // 418 is Binance's status for "you ignored a 429 and are now banned", so the
    // floor has to be higher than the 429 default: retrying in a second is what
    // earned it.
    expect(fromHttpStatus(429).kind).toBe("rateLimit");
    expect(fromHttpStatus(429).retryAfterMs).toBe(5_000);
    expect(fromHttpStatus(418).kind).toBe("rateLimit");
    expect(fromHttpStatus(418).retryAfterMs).toBe(120_000);
    // A `Retry-After` the provider actually sent wins over either fallback.
    expect(fromHttpStatus(429, { retryAfterMs: 42_000 }).retryAfterMs).toBe(42_000);
    expect(fromHttpStatus(418, { retryAfterMs: 900_000 }).retryAfterMs).toBe(900_000);
  });

  test("a negative wait is clamped rather than passed on to the retry loop", () => {
    // A `Retry-After` derived from a clock-skewed date arithmetic can go negative,
    // and a negative delay in a scheduler is either an immediate retry or a throw.
    expect(rateLimited(-5_000).retryAfterMs).toBe(0);
  });

  test("408 and 504 are timeouts, and the budget is recorded for the log", () => {
    const timeout = timeoutError(30_000, undefined, { providerId: "kraken" });
    expect(timeout.kind).toBe("timeout");
    expect(timeout.providerCode).toBe("timeout:30000ms");
    expect(fromHttpStatus(408).kind).toBe("timeout");
    expect(fromHttpStatus(504).kind).toBe("timeout");
  });

  test("5xx is the provider's fault and 4xx below it is ours", () => {
    expect(fromHttpStatus(500).kind).toBe("providerDown");
    expect(fromHttpStatus(502).kind).toBe("providerDown");
    expect(fromHttpStatus(400).kind).toBe("badRequest");
    expect(fromHttpStatus(422).kind).toBe("badRequest");
    expect(fromHttpStatus(404).kind).toBe("badRequest");
    expect(fromHttpStatus(404).message).toContain("does not have that endpoint");
  });

  test("an unrecognised status is classified, never thrown on", () => {
    // This runs while an error is already being handled. A throw here loses the
    // original failure and reports a TypeError from the error mapper instead.
    const oddities = [0, -1, 1, 100, 204, 302, 399, 600, 999, Number.NaN];
    for (const status of oddities) {
      const mapped = fromHttpStatus(status);
      expect(isIntegrationError(mapped)).toBe(true);
      expect(ALL_KINDS).toContain(mapped.kind);
      expect(mapped.message.endsWith(".")).toBe(true);
    }
  });

  test("a 2xx reaching the mapper is a data problem, not a transport one", () => {
    // The caller only calls this on a success status when it decided the body was
    // unusable, and retrying a request that succeeded would just re-read the nonsense.
    expect(fromHttpStatus(200).kind).toBe("dataIntegrity");
    expect(fromHttpStatus(200).retryable).toBe(false);
  });
});

describe("an error carries enough context to act on", () => {
  test("a permission failure names the capability the key lacked", () => {
    // Without this the trader is told to fix a key with no way to know which
    // permission, and the engine cannot skip just the one read.
    const error = permissionError("withdrawals", undefined, { providerId: "okx" });
    expect(error.capability).toBe("withdrawals");
    expect(error.message).toContain("withdrawals");
    expect(error.toLog()["capability"]).toBe("withdrawals");
    expect(error.toLog()["providerId"]).toBe("okx");
  });

  test("an unsupported capability names the provider and reads as expected, not broken", () => {
    const error = notSupported("fundingPayments", "MetaTrader 5");
    expect(error.capability).toBe("fundingPayments");
    expect(error.message).toContain("MetaTrader 5");
    expect(error.message).toContain("fundingPayments");
    expect(error.kind).toBe("notSupported");
  });

  test("the log line has the provider's own code, and the wire deliberately does not", () => {
    const error = authError(undefined, { providerId: "binance", providerCode: "-2015" });
    expect(error.toLog()["providerCode"]).toBe("-2015");
    expect(error.toLog()["providerId"]).toBe("binance");
    // A provider code means nothing to a trader, and the frozen wire contract is
    // exactly `{ error, kind, retryable }`.
    expect(Object.keys(error.toWire()).sort()).toEqual(["error", "kind", "retryable"]);
  });

  test("absent context is omitted from the log rather than logged as undefined", () => {
    // A log line full of `undefined` values is what makes structured logs unsearchable.
    const log = networkError().toLog();
    expect(Object.keys(log).sort()).toEqual(["kind", "message", "retryable"]);
  });

  test("a retry wait of zero is still reported, because zero is a decision", () => {
    // `retryAfterMs: 0` and "no wait was given" mean different things to the limiter,
    // so the omission above must be keyed on `undefined` and not on falsiness.
    expect(rateLimited(0).toLog()["retryAfterMs"]).toBe(0);
  });

  test("the underlying failure is kept for the stack and left out of both outputs", () => {
    const cause = new Error(`fetch failed for ${SIGNED_URL}`);
    const error = networkError(undefined, { cause });
    expect(error.cause).toBe(cause);
    expect(JSON.stringify(error.toWire())).not.toContain(HMAC);
    expect(JSON.stringify(error.toLog())).not.toContain(HMAC);
  });
});

describe("no error can carry a secret", () => {
  /** Every rendered form of one error, as one string, for a single assertion. */
  const rendered = (error: IntegrationError): string =>
    [error.message, JSON.stringify(error.toWire()), JSON.stringify(error.toLog())].join("\n");

  test("a provider message quoting our signed request back at us is redacted", () => {
    // Providers do this. Binance and OKX both echo the request in some error bodies,
    // and the signature in it is live until the timestamp window closes.
    const error = fromHttpStatus(403, { providerMessage: `denied for ${SIGNED_URL}` });
    expect(rendered(error)).not.toContain(HMAC);
    expect(error.message).toContain("<redacted>");
    // Redacted, not deleted: whether the signature was sent at all is the usual question.
    expect(error.message).toContain("signature=<redacted>");
  });

  test("no status branch renders a provider message without redacting it first", () => {
    // The regression this guards is a new branch in `fromHttpStatus` that interpolates
    // `providerMessage` and forgets the `redact` call, which is one line and invisible
    // in review.
    const statuses = [200, 302, 400, 401, 403, 404, 408, 418, 422, 429, 500, 504, 999];
    for (const status of statuses) {
      const error = fromHttpStatus(status, {
        providerMessage: `{"apiKey": "${HMAC}", "signature": "${HMAC}"} via ${SIGNED_URL}`,
        providerId: "bybit",
      });
      expect(rendered(error)).not.toContain(HMAC);
    }
  });

  test("a response body handed to the mapper never reaches any output", () => {
    // `body` exists so an adapter can pass what it parsed without having to sanitise
    // it. It is accepted and discarded; anything else and the whole body is one
    // `JSON.stringify` away from a log.
    const error = fromHttpStatus(401, {
      body: { apiKey: HMAC, secret: HMAC, msg: "Invalid API-key, IP, or permissions." },
    });
    expect(rendered(error)).not.toContain(HMAC);
  });

  test("an adapter-authored detail is redacted before it reaches a retained log", () => {
    // `badRequest` and `dataIntegrityError` take free text, so the log line is where
    // a fragment of a request that a future adapter pastes in gets caught.
    expect(badRequest(`we sent ${SIGNED_URL}.`).toLog()["message"]).not.toContain(HMAC);
    expect(dataIntegrityError(`token ${HMAC} was in the row.`).toLog()["message"]).not.toContain(
      HMAC,
    );
  });

  test("a credential passed as a message by mistake is still redacted in the log", () => {
    const error = new IntegrationError("auth", `key=${HMAC} was rejected.`, {
      providerId: "kraken",
    });
    expect(error.toLog()["message"]).not.toContain(HMAC);
  });
});

describe("redaction, on the strings that actually appear", () => {
  test("a named value is redacted in a query string and in JSON, and keeps its name", () => {
    expect(redact(`?apiKey=${HMAC}&symbol=BTCUSDT`)).toBe("?apiKey=<redacted>&symbol=BTCUSDT");
    expect(redact(`{"passphrase": "hunter2", "instId": "BTC-USDT"}`)).toBe(
      `{"passphrase": "<redacted>", "instId": "BTC-USDT"}`,
    );
    // Substring matching on the name, so every provider's spelling — `apiKey`,
    // `api_key`, `X-MBX-APIKEY`, `OK-ACCESS-PASSPHRASE` — is covered by one list.
    expect(redact("?api_key=abc&X-MBX-APIKEY=def")).toBe(
      "?api_key=<redacted>&X-MBX-APIKEY=<redacted>",
    );
    // Over-eager on purpose: a redacted field that did not need it costs a log line
    // some detail, and a missed one puts a live credential in a 90-day log.
    expect(redact("?OK-ACCESS-PASSPHRASE=abc&instType=SWAP")).toBe(
      "?OK-ACCESS-PASSPHRASE=<redacted>&instType=SWAP",
    );
  });

  test("an Authorization value quoted into a message is redacted without its name", () => {
    expect(redact("Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.payload.signature")).toBe(
      "Authorization: Bearer <redacted>",
    );
  });

  test("a bare high-entropy blob is redacted and a UUID survives", () => {
    // MetaApi account ids are UUIDs and are not secrets. A log that redacts the
    // account id cannot be used to trace that account's sync, which is most of what
    // the log is for.
    expect(redact(`stray ${HMAC} here`)).toBe("stray <redacted> here");
    expect(redact("account 123e4567-e89b-12d3-a456-426614174000 failed")).toBe(
      "account 123e4567-e89b-12d3-a456-426614174000 failed",
    );
    expect(redact("")).toBe("");
  });

  test("a secret-named field is redacted whatever its value's type", () => {
    // An all-digit account password parsed out of JSON arrives as a number, and a
    // string-only redactor would log it verbatim.
    const cleaned = redactDeep({
      password: 90210,
      nested: { apiSecret: HMAC, symbol: "BTCUSDT" },
      keys: [{ token: "abc" }],
      leverage: 10,
      empty: null,
    }) as Record<string, unknown>;
    expect(JSON.stringify(cleaned)).not.toContain(HMAC);
    expect(cleaned["password"]).toBe("<redacted>");
    expect(cleaned["leverage"]).toBe(10);
    expect(cleaned["empty"]).toBeNull();
    expect((cleaned["nested"] as Record<string, unknown>)["symbol"]).toBe("BTCUSDT");
  });

  test("a cyclic or absurdly deep value is truncated rather than recursed forever", () => {
    // A provider error object with a back-reference to its own request is a real
    // shape, and a stack overflow inside the logger loses the error being logged.
    const cyclic: Record<string, unknown> = { symbol: "BTCUSDT" };
    cyclic["self"] = cyclic;
    expect(JSON.stringify(redactDeep(cyclic))).toContain("<truncated>");
  });
});

describe("identifying an integration error", () => {
  test("an instance is recognised, and so is one that crossed a bundle boundary", () => {
    // Two copies of the module in one bundle make `instanceof` false for an error
    // that is one of ours, and the fallback is the reason `name` is set explicitly.
    expect(isIntegrationError(authError())).toBe(true);
    expect(isIntegrationError({ name: "IntegrationError", kind: "auth" })).toBe(true);
  });

  test("anything else is not, including a plain Error", () => {
    // A plain `Error` reaching the guard means an adapter threw without translating,
    // and the engine has to treat it as unclassified rather than trusting a `kind`.
    expect(isIntegrationError(new Error("boom"))).toBe(false);
    expect(isIntegrationError(new TypeError("undefined is not a function"))).toBe(false);
    expect(isIntegrationError(null)).toBe(false);
    expect(isIntegrationError(undefined)).toBe(false);
    expect(isIntegrationError("IntegrationError")).toBe(false);
    expect(isIntegrationError({ kind: "auth", retryable: true })).toBe(false);
  });
});
