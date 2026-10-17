/**
 * The two pure figures behind the provider tables: how a price is printed, and what a
 * fill's net result actually is.
 *
 * WHY THESE LIVE IN A `.ts` OF THEIR OWN RATHER THAN IN THE COMPONENTS THAT USE THEM
 * Three reasons, in ascending order of importance.
 *
 * They are shared. `PositionsTable` and `ExecutionsTable` sit side by side on the account
 * screen, and a second private copy of `instrumentAmount` is how the same EURUSD fill comes
 * to read `1.08542` in one of them and `1.0854` in the other — a difference a trader would
 * try to explain rather than dismiss.
 *
 * They are testable, and only from here. `tsconfig.tests.json` has no `paths` aliases on
 * purpose, so a test that reached into a `.tsx` would drag every `@/…` import in that file
 * through a config that cannot resolve them — and would need `--jsx`, which that config also
 * does not set. This module imports nothing at all, which is what makes it reachable from
 * `tests/providers/tables.test.ts` by relative path with no cost to the type gate.
 *
 * And they are the two places a table can be wrong while looking completely convincing. A
 * net that is off by twice the commission still renders as a tidy green number; a price
 * truncated to four decimals still lines up neatly in its column. Neither failure announces
 * itself, so both are pinned by tests.
 */

/**
 * What a `null` renders as, in every provider table.
 *
 * `src/lib/types/providers.ts` makes every money field `number | null` because null means
 * "the provider did not report this", which is a different fact from zero and has to survive
 * all the way to the screen. A position with no stop loss and a position whose stop sits at
 * zero are different trades, and a `?? 0` would print them identically — with the second
 * one, the trade that has no protection at all, reading as the safer of the two.
 */
export const NOT_REPORTED = "—";

/**
 * A price or a volume: a figure denominated in the *instrument*, not in the account.
 *
 * `currency` from `src/lib/format.ts` is the wrong tool for these and would be wrong twice
 * over. EURUSD at 1.08542 is a rate, so stamping the account's `$` on it invents a unit, and
 * rounding it to the two decimals a currency format uses prints `1.09` — a price no broker
 * quoted, and one that can no longer be compared against the stop loss two columns along.
 *
 * The digit range is wide rather than bucketed by magnitude because this one function serves
 * five-digit FX (1.08542), three-digit metals (2,650.45), an index (18,000.5) and a
 * fractional crypto volume (0.00012345), and must truncate none of them. `maximum: 8` caps
 * the float artefacts that turn an ordinary sum into 1.0854200000000001; `minimum: 2` keeps a
 * whole-number price from reading as a bare integer beside its decimal neighbours.
 * `toLocaleString` drops trailing zeros past the minimum, so nothing here pads a two-decimal
 * quote out to eight and claims precision the broker never sent.
 *
 * WHY THERE IS A SECOND BRANCH FOR VERY SMALL NUMBERS
 * Because the eight-decimal cap has a floor, and below it a real figure becomes a fake zero.
 * `price` and `quantity` are `numeric(38, 18)` (`supabase/migrations/0008_integrations.sql`),
 * and `provider_instrument_kind` includes `spot` and `perp`, so a sub-cent token is a shape
 * this column is expected to hold. Rounded to eight decimals anything under 5e-9 formats as
 * `0.00` — character for character what a true zero formats as. That is the one outcome this
 * module exists to prevent: a quantity the trader holds, or a price they paid, rendering as
 * nothing at all and being indistinguishable from nothing at all.
 *
 * So values below the threshold switch to significant digits instead of decimal places, which
 * keeps them legible at any magnitude, and the six-digit cap keeps the float artefacts the
 * `maximum: 8` was guarding against from coming back as a long tail. Everything at or above it
 * — every FX, metals and index price, and every lot size — formats exactly as it did before,
 * so this branch adds precision where there was none and changes nothing else. A true zero
 * keeps `0.00`: it is excluded from the branch explicitly rather than by magnitude, because it
 * is the one small number for which `0.00` is the whole truth.
 *
 * WHY THE THRESHOLD IS 1e-8 AND NOT THE 5e-9 COLLAPSE POINT
 * 5e-9 is where the eight-decimal rounding actually tips, which makes it look like the natural
 * place to switch. It is the one value that must not be the boundary. A literal like `5e-9` is
 * not exactly representable as a double, so at exactly the boundary whether the figure rounds
 * up to `0.00000001` or down to `0.00` depends on which side of true 5e-9 its binary expansion
 * happens to land — the rendering would be decided by a rounding artefact rather than by this
 * function. Putting the branch an octave above the collapse point means every value that
 * reaches the decimal formatter is at least twice the tipping point and so cannot land on it,
 * and the values in between — 5e-9 up to 1e-8 — are printed in full by the significant-digits
 * branch instead of being rounded to a single digit. No input is left with an ambiguous
 * rendering, which is the property the tests pin.
 *
 * This is deliberately a different scale from `assetAmount` in
 * `src/components/integrations/AccountDataPanel.tsx`, which is the same idea applied to
 * balances: that one caps at four decimals above 1.0, which is right for a balance and
 * silently eats the last digit of every five-digit broker's price.
 */
export function instrumentAmount(value: number | null): string {
  if (value === null) return NOT_REPORTED;
  const magnitude = Math.abs(value);
  if (magnitude !== 0 && magnitude < 1e-8) {
    return value.toLocaleString("en-US", { maximumSignificantDigits: 6 });
  }
  return value.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 8 });
}

/**
 * The trader's actual result for one fill: the provider's profit figure plus its costs.
 *
 * WHY IT ADDS RATHER THAN SUBTRACTS
 * `ProviderExecution` passes costs through exactly as MetaTrader signs them, which books a
 * commission as a NEGATIVE number. Nothing in the ingest path takes an absolute value and
 * nothing negates, so `realisedPnl + fee` is the net and `realisedPnl - fee` would add the
 * cost back on — turning a $7 loss into a $5 profit on every fill of a scalping account, in
 * the flattering direction. `fee` is the summed total (commission + swap + the broker's own
 * fee), so this stays correct on rows written before migration 0014 split the components out.
 *
 * WHY A NULL P&L STAYS NULL
 * `realisedPnl` is nullable and `fee` is not, so a `?? 0` here would return exactly the
 * negated cost: a row whose profit the provider never reported would present as a small,
 * confident, entirely invented loss, in red, indistinguishable from a real one.
 *
 * The parameter is spelled structurally rather than as `Pick<ProviderExecution, …>` so this
 * module can import nothing — see the header. The tie to the real type is not lost, it is
 * just enforced at the call site instead: `ExecutionsTable` passes a whole `ProviderExecution`
 * here, so renaming either field or widening `fee` to nullable fails to compile there.
 */
export function netResult(execution: { realisedPnl: number | null; fee: number }): number | null {
  if (execution.realisedPnl === null) return null;
  return execution.realisedPnl + execution.fee;
}
