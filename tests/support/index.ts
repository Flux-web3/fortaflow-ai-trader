/**
 * Everything a test needs, in one import.
 *
 *     import { fakeTransport, fakeClock, fakeLimiter, fakeLogger } from "../../support/index.ts";
 *
 * One barrel rather than five import lines per test, and one place to change when
 * the architect's real `AdapterContext` lands and a double's shape has to follow
 * it. The doubles are structurally typed against the contracts in the team brief
 * rather than against imports from `integrations/core/`, so this module compiles
 * and runs before any of that code exists — which is the only reason the adapter
 * agents are not blocked on the architect finishing.
 *
 * IMPORT PATHS ARE RELATIVE, DELIBERATELY
 * There is no path alias for `tests/`. `bun test` resolves `paths` from the root
 * `tsconfig.json`, not from `tsconfig.tests.json`, so an alias declared for the
 * type-checker would type-check and then fail at runtime with "Cannot find
 * module" — verified, not assumed. Ordinary relative paths behave identically in
 * both, so that is what every test uses:
 *
 *     import { netPnl } from "../../../supabase/functions/broker/shared.ts";
 *
 * The `.ts` extension is required: Deno mandates it on the source side, and
 * `allowImportingTsExtensions` in `tsconfig.tests.json` accepts it here.
 */

export {
  type ClockLike,
  drainMicrotasks,
  FakeClock,
  fakeClock,
  type FakeClockOptions,
} from "./clock.ts";

export {
  fakeFetch,
  type FakeFetch,
  fakeTransport,
  type FakeTransport,
  type HttpRequest,
  type HttpResponse,
  RecordedRequest,
  type RecordedFetch,
  type RequestMatcher,
} from "./transport.ts";

export {
  type Acquisition,
  assertNoSecretsIn,
  assertNoSecretsLogged,
  FakeLimiter,
  fakeLimiter,
  type FakeLimiterOptions,
  FakeLogger,
  fakeLogger,
  type LimiterLike,
  type LogEntry,
  type LoggerLike,
  type LogLevel,
  safeStringify,
} from "./observability.ts";

export {
  InMemoryRepo,
  inMemoryRepo,
  type Row,
  ScopedRepo,
  seedTwoTenants,
  ServiceRepo,
  type UpsertResult,
  type Where,
} from "./repo.ts";

export { fixture, fixtureField, fixtureText } from "./fixtures.ts";

import { FakeClock, fakeClock, type FakeClockOptions } from "./clock.ts";
import { FakeLimiter, FakeLogger, fakeLimiter, fakeLogger } from "./observability.ts";
import { fakeTransport, type FakeTransport } from "./transport.ts";

/**
 * All four doubles, wired together, which is what an adapter test almost always
 * wants.
 *
 * The limiter is given the clock so its acquisitions are timestamped in the same
 * virtual time as the transport's retries — without that, a test asserting "it
 * waited before the second call" has two unrelated notions of when.
 *
 * `credentials` is a plain record, and that is not a simplification of what
 * production hands an adapter. `AdapterContext.credentials` is typed `Credentials`,
 * which `core/adapter.ts:126` defines as `Record<string, string>`, and the sealed
 * path arrives at the same shape — `openCredential` in `core/crypto.ts` returns
 * `CredentialFields`, a `Readonly<Record<string, string>>`. An adapter therefore
 * cannot tell a decrypted credential from this one, which is what lets an adapter
 * test run without a keyring.
 *
 * What it does cost is that no adapter test travels through the encryption itself:
 * `sealCredential`, `openCredential` and the key material they refuse are not
 * reached from here. The path that does reach them is
 * `tests/actions/connect-connector.test.ts`, which connects MetaTrader through the
 * real `storeCredential` and asserts the stored ciphertext is not the plaintext it
 * was given.
 *
 * (This paragraph previously named a `SecretRecord` type and a
 * `tests/functions/integrations/core/crypto.test.ts` file as the mitigation.
 * Neither has ever existed in this repository — which is the failure mode a comment
 * naming a test has, and the reason the pointer above is to a file that does.)
 */
export interface TestContext {
  transport: FakeTransport;
  clock: FakeClock;
  limiter: FakeLimiter;
  log: FakeLogger;
  credentials: Record<string, string>;
}

export function testContext(
  options: {
    credentials?: Record<string, string>;
    clock?: FakeClockOptions;
  } = {},
): TestContext {
  const clock = fakeClock(options.clock);
  return {
    transport: fakeTransport(),
    clock,
    limiter: fakeLimiter({ clock }),
    log: fakeLogger(),
    credentials: options.credentials ?? {},
  };
}
