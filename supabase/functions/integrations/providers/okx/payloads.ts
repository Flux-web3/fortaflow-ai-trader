/**
 * The private V5 response rows this adapter reads, with every field name taken from
 * OKX's documentation rather than from a client library or a blog post.
 *
 * EVERYTHING IS A STRING. `fillSz: "0.00192834"`, `fee: "-0.00000192834"`,
 * `ts: "1597026383085"`, `pos: "-1"`. V5 has no JSON numbers in these payloads at
 * all, and that is a feature: a decimal string survives a round trip that
 * `JSON.parse` into a double does not. `raw` carries these strings verbatim onto
 * every row so that a trader disputing a figure is shown the provider's own bytes.
 *
 * A NOTE ON THE NORMALISED MODEL'S TYPES. `core/types.ts` declares `quantity`,
 * `price`, `fee` and the balance fields as `number`, so the mappers in this directory
 * must convert. The conversion is confined to `mappers.ts`, is applied only at the
 * final assignment into a normalised row, and never happens before arithmetic — there
 * is no arithmetic on money in this adapter at all. The unparsed strings remain
 * reachable through `raw` for anything that needs exact decimals.
 *
 * Every interface here is `readonly`-free and every field optional, because that is
 * the truth about the wire: OKX returns `""` for a field that does not apply to the
 * instrument type rather than omitting it, and adds new fields without notice. An
 * index signature preserves the ones we have not heard of. Under
 * `noUncheckedIndexedAccess` and `exactOptionalPropertyTypes` this forces every read
 * site to handle absence, which is exactly the discipline a payload from a third party
 * deserves.
 */

/* ------------------------------------------------------------------ */
/* Account                                                             */
/* ------------------------------------------------------------------ */

/**
 * `GET /api/v5/account/config` — one row, always.
 *
 * `uid` is the stable account identity and the only field here that must never
 * change: it is half of the upsert key on `provider_accounts`, so a different value
 * for the same OKX account would create a duplicate account and split the trader's
 * history in two.
 *
 * `posMode` is load-bearing rather than informational — see `mappers.ts`. It decides
 * whether `pos` on a position row is signed.
 */
export interface OkxAccountConfig {
  /** Account ID of the key's own account, main or sub. */
  uid?: string;
  /** Main account ID. `uid === mainUid` means this key belongs to the main account. */
  mainUid?: string;
  /** `1` Spot, `2` Futures, `3` Multi-currency margin, `4` Portfolio margin. */
  acctLv?: string;
  /** `long_short_mode` or `net_mode`. Applies to FUTURES/SWAP. */
  posMode?: string;
  /** The key's permissions as a comma-separated string: `read_only`, `trade`, `withdraw`. */
  perm?: string;
  /** The key's own label, as the trader named it at OKX. */
  label?: string;
  /** The IP allowlist set on the key, comma-separated. Empty when unrestricted. */
  ip?: string;
  kycLv?: string;
  level?: string;
  [key: string]: unknown;
}
