/*
 * An ambient declaration for the one `npm:` specifier a test needs to reach.
 *
 * WHY THIS FILE EXISTS
 *
 * `tsconfig.tests.json` deliberately leaves `npm:` specifiers unmapped, and explains why:
 * Bun cannot resolve them, so a test that transitively pulls in `@supabase/supabase-js`
 * would fail inside the runner, and an unmapped specifier turns that runtime failure into
 * a type error at the import instead. That reasoning is sound for the code it was aimed
 * at — adapters and sync logic have no business touching a database client, and
 * persistence belongs behind the injected port in `repo/port.ts`.
 *
 * `repo/db.ts` is the one module the rule cannot cover, because it *is* the persistence
 * layer. It holds `SupabaseHandle.filter()` and `SupabaseHandle.guardTenancy()`, which are
 * the two functions that stop one trader's request reading or writing another trader's
 * rows once the service-role key has bypassed RLS. Those are the highest-consequence
 * lines in the repository, and leaving them as the only untested part of the tenancy
 * boundary means the cross-tenant tests would prove things about the in-memory double in
 * `tests/support/repo.ts` rather than about the code that ships. The double and production
 * do not in fact behave identically — see `tests/security/tenancy-boundary.test.ts` — so
 * that distinction is not academic.
 *
 * WHAT IT DOES AND DOES NOT PROMISE
 *
 * This declaration satisfies `tsc` only. At runtime Bun still cannot resolve the
 * specifier, so a test that imports `repo/db.ts` must also register the module with
 * `mock.module(...)` before importing it — `tenancy-boundary.test.ts` does. A test that
 * forgets fails loudly with "Cannot find module", which is a clear failure rather than a
 * silent pass, so nothing is masked by declaring the module here.
 *
 * The builder returned by `from()` is intentionally `any`. Modelling PostgREST's fluent
 * builder faithfully would mean restating a third-party API surface in this repository and
 * would couple these tests to a version of it; `db.ts` casts every result to its own
 * `Result<T>` anyway, so a more precise type here would buy nothing and would break on the
 * next supabase-js upgrade. The members named below are exactly the ones `db.ts` calls
 * (`from` and `rpc`), so an upgrade that removed either would still surface as a type
 * error in `db.ts` itself.
 */

declare module "npm:@supabase/supabase-js@2.112.3" {
  export interface SupabaseClient {
    // deno-lint-ignore no-explicit-any
    from(table: string): any;
    // deno-lint-ignore no-explicit-any
    rpc(name: string, args?: Record<string, unknown>): any;
    // Used by account-data/adapter.ts, whose tests run it against the real local stack.
    // deno-lint-ignore no-explicit-any
    storage: any;
    // deno-lint-ignore no-explicit-any
    auth: any;
  }

  export function createClient(
    url: string,
    key: string,
    options?: Record<string, unknown>,
  ): SupabaseClient;
}
