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
 * `credentials` is a plain record here rather than the `SecretRecord` that
 * `core/crypto.ts` hands the real adapter, because an adapter test should not have
 * to encrypt anything to run. What that costs is that the runtime redaction guard
 * is not exercised by adapter tests; it is covered directly in
 * `tests/functions/integrations/core/crypto.test.ts` instead.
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
