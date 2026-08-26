import { Section, SectionHeading, IllustrativeChip } from "./_shared";
import { MARKET_SPARKS } from "./demo-data";
import { Sparkline } from "@/components/charts";
import type { EquityPoint } from "@/lib/types";

/**
 * The two asset classes, named instrument by instrument.
 *
 * Deliberately unquantified: no pair counts, no "all markets", no exchange logos.
 * The only honest statement available today is which instruments are here, so that
 * is the only statement made. The sparklines are shaped sample series and carry an
 * illustrative marker in every group header plus a caption underneath — a visitor
 * must not be able to read them as live prices or as a track record.
 */

type Instrument = {
  /** Shown in mono, because tickers are data. */
  ticker: string;
  name: string;
  series: EquityPoint[];
  /** Direction of the sample series — drives the mint/red semantic in Sparkline. */
  positive: boolean;
};

type Group = {
  id: string;
  heading: string;
  blurb: string;
  instruments: ReadonlyArray<Instrument>;
};

const GROUPS: ReadonlyArray<Group> = [
  {
    id: "markets-crypto",
    heading: "Crypto",
    blurb: "Spot pairs, tested with the same conditions and read with the same metrics.",
    instruments: [
      { ticker: "BTC", name: "Bitcoin", series: MARKET_SPARKS.btc, positive: true },
      { ticker: "ETH", name: "Ethereum", series: MARKET_SPARKS.eth, positive: true },
      { ticker: "SOL", name: "Solana", series: MARKET_SPARKS.sol, positive: false },
    ],
  },
  {
    id: "markets-forex",
    heading: "Forex",
    blurb: "Major pairs, with session structure that the crypto rules do not have to model.",
    instruments: [
      { ticker: "EUR/USD", name: "Euro / US Dollar", series: MARKET_SPARKS.eurusd, positive: true },
      {
        ticker: "GBP/USD",
        name: "British Pound / US Dollar",
        series: MARKET_SPARKS.gbpusd,
        positive: false,
      },
      {
        ticker: "USD/JPY",
        name: "US Dollar / Japanese Yen",
        series: MARKET_SPARKS.usdjpy,
        positive: true,
      },
    ],
  },
];

export function Markets({ tone }: { tone?: "base" | "alt" | undefined }) {
  return (
    // `id="markets"` resolves the footer's "Markets" link.
    <Section id="markets" labelledBy="markets-title" {...(tone ? { tone } : {})}>
      <SectionHeading
        id="markets-title"
        eyebrow="Where it applies"
        title="Crypto and Forex"
        lead="Research and test strategies across both asset classes in one place, using the same structured rules and reading the same metrics — so a comparison between them is a comparison, not a translation. The instrument list is expanding as the data pipeline grows."
      />

      <div className="mt-12 grid gap-6 md:grid-cols-2">
        {GROUPS.map(({ id, heading, blurb, instruments }) => (
          <div
            key={id}
            className="rounded-xl border border-outline-variant bg-surface-container p-5 md:p-6"
          >
            <div className="flex items-start justify-between gap-3">
              <div className="min-w-0">
                {/* A card title, so it is set as one: `label-caps` is 11px, bold, all
                    caps and letter-spaced — a micro-label for the line above a figure,
                    not a heading for a panel of ten instruments. */}
                <h3 className="font-display text-base font-semibold text-on-surface">{heading}</h3>
                <p className="mt-2 text-sm leading-relaxed text-on-surface-variant">{blurb}</p>
              </div>
              {/* Mandatory: the series below are shaped samples, not prices. */}
              <IllustrativeChip className="shrink-0" />
            </div>

            <ul className="mt-4 divide-y divide-outline-variant border-t border-outline-variant">
              {instruments.map(({ ticker, name, series, positive }) => (
                <li key={ticker} className="flex items-center justify-between gap-4 py-3">
                  <div className="min-w-0">
                    <p className="data-mono text-sm text-on-surface">{ticker}</p>
                    <p className="mt-0.5 truncate text-xs text-on-surface-variant">{name}</p>
                  </div>
                  {/* Bounded width: Sparkline is a ResponsiveContainer and would
                      otherwise have no measurable parent to fill. */}
                  <div aria-hidden className="w-24 shrink-0 sm:w-28">
                    <Sparkline data={series} positive={positive} />
                  </div>
                </li>
              ))}
            </ul>
          </div>
        ))}
      </div>

      <p className="mt-8 max-w-2xl text-sm leading-relaxed text-on-surface-variant">
        Sparklines above are illustrative sample series, not live market data. FortaFlow is a
        research and testing platform — it is not a broker and places no trades.
      </p>
    </Section>
  );
}
