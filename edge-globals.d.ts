/**
 * The slice of Deno's runtime that `supabase/functions/` actually uses.
 *
 * Edge Functions run on Deno, not Node, so `Deno` is a real global there and a
 * missing name here. Declaring it lets the TypeScript already in this repo check
 * those files (see `tsconfig.edge.json`) without installing a second toolchain —
 * `deno check` would be the authority, but it is a separate 40 MB runtime and
 * nothing else in this project needs one.
 *
 * Deliberately not the whole of `Deno`. A partial declaration that covers what is
 * used fails loudly when a new API is reached for, which is the useful direction
 * to fail in: the alternative is `declare const Deno: any`, which type-checks
 * every typo.
 *
 * Only `tsconfig.edge.json` includes this file. The app's own tsconfig does not,
 * so `Deno` stays undeclared in `src/` — where it would be a genuine mistake.
 */

declare namespace Deno {
  /** Reads a secret set with `supabase secrets set`. Undefined when unset. */
  export const env: {
    get(key: string): string | undefined;
  };

  /**
   * Registers the function's request handler. The real signature accepts options
   * and returns a server; nothing here uses either.
   */
  export function serve(handler: (request: Request) => Response | Promise<Response>): void;
}
