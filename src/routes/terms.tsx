import { createFileRoute } from "@tanstack/react-router";
import { LegalLayout, LegalList, Section } from "@/components/legal/LegalLayout";

/**
 * Terms of Service.
 *
 * Written from what the application does rather than from a template, which is why
 * the longest section is the one saying what FortaFlow is *not*. A product that
 * shows equity curves and R-multiples next to the word "strategy" invites exactly
 * one misreading — that it is a broker, or that a good backtest is a forecast — and
 * both are addressed near the top rather than buried in a liability clause.
 *
 * Two things here are honest placeholders rather than omissions: the governing law
 * and the contact address. Both depend on a legal entity that does not exist in this
 * repository, and inventing a jurisdiction is worse than admitting there is not one
 * stated yet.
 */
export const Route = createFileRoute("/terms")({
  head: () => ({
    meta: [
      { title: "Terms of Service — FortaFlow" },
      {
        name: "description",
        content:
          "The terms governing use of FortaFlow, a research, backtesting and journaling tool for Crypto and Forex strategy analysis. FortaFlow does not execute trades or provide financial advice.",
      },
      { property: "og:title", content: "Terms of Service — FortaFlow" },
    ],
  }),
  component: TermsPage,
});

function TermsPage() {
  return (
    <LegalLayout title="Terms of Service" lastUpdated="23 December 2026">
      <Section heading="1. Agreement to these terms">
        <p>
          These terms govern your use of FortaFlow (the "Service"). By creating an account or using
          the Service you agree to them. If you do not agree, do not use the Service.
        </p>
        <p>
          FortaFlow is under active development. These terms will change as the product does, and
          the "Last updated" date above is the authoritative record of when they last did.
        </p>
      </Section>

      <Section heading="2. What FortaFlow is">
        <p>
          FortaFlow is a research, backtesting and journaling tool for analysing Crypto and Forex
          trading strategies. It lets you express a strategy as structured rules, run that strategy
          against historical market data to see how it would have behaved, record your own trades in
          a journal, and review statistics about both.
        </p>
        <p>The Service is an analysis and record-keeping environment. That is its entire scope.</p>
      </Section>

      <Section heading="3. What FortaFlow is not">
        <p>
          This section is the most important one in this document. FortaFlow is deliberately not any
          of the following, and nothing in the Service should be read as if it were:
        </p>
        <LegalList>
          <li>
            <span className="font-semibold text-on-surface">Not a broker or an exchange.</span> We
            do not hold, custody, transfer or transmit your money or your assets, and we are not
            registered or licensed as a broker, dealer, exchange or money transmitter.
          </li>
          <li>
            <span className="font-semibold text-on-surface">
              It does not place or execute trades.
            </span>{" "}
            Nothing you do in FortaFlow reaches a live market. Where the Service can connect to a
            broker or exchange account, that connection exists to read your account and trade
            history for analysis and journaling — not to trade on your behalf.
          </li>
          <li>
            <span className="font-semibold text-on-surface">
              Not financial, investment or tax advice.
            </span>{" "}
            No output of the Service — no backtest, statistic, score, alert or AI-generated
            suggestion — is a recommendation to buy, sell or hold anything. We are not your
            financial adviser, broker or fiduciary, and no advisory relationship is created by your
            use of the Service.
          </li>
          <li>
            <span className="font-semibold text-on-surface">Not a signal service.</span> Alerts you
            configure are notifications about conditions you defined yourself. They are not our
            opinion about a market.
          </li>
        </LegalList>
        <p>
          Trading Crypto and Forex involves substantial risk, including the risk of losing more than
          you originally put in where leverage is involved. Every decision you make with your own
          money is yours alone. If you need advice, speak to a licensed professional in your
          jurisdiction.
        </p>
      </Section>

      <Section heading="4. Backtests are simulations, not predictions">
        <p>
          A backtest applies your rules to market data that has already happened. It describes one
          possible past. It does not forecast, imply or guarantee anything about the future, and a
          strategy that performed well in a backtest can and does lose money in live markets.
        </p>
        <p>Simulated results carry limitations that are inherent and cannot be engineered away:</p>
        <LegalList>
          <li>
            They are calculated with the benefit of hindsight over a period that is already known.
          </li>
          <li>
            They model execution — fills, spread, slippage, commission, funding and swap costs,
            latency and liquidity — rather than experiencing it. Real execution is worse than
            modelled execution more often than it is better.
          </li>
          <li>
            They depend on the accuracy and completeness of historical data supplied by third-party
            market data sources, which we do not warrant.
          </li>
          <li>
            Repeatedly adjusting a strategy until its backtest improves fits the strategy to that
            specific history. The resulting numbers describe the fitting, not an edge.
          </li>
          <li>
            A simulation is not exposed to the psychological pressure of holding a real losing
            position, which is a material part of whether a strategy actually gets followed.
          </li>
        </LegalList>
        <p className="font-semibold text-on-surface">
          Past performance — real or simulated — does not indicate future results.
        </p>
      </Section>

      <Section heading="5. Accounts">
        <p>
          You need an account to use the Service. You must be at least 18 years old, provide an
          accurate email address, and keep your credentials secure. You are responsible for
          everything that happens under your account, so tell us promptly if you believe it has been
          accessed by someone else.
        </p>
        <p>
          One account is for one person. Do not share your login, and do not create an account on
          behalf of someone else without their authority.
        </p>
      </Section>

      <Section heading="6. Acceptable use">
        <p>You agree not to:</p>
        <LegalList>
          <li>
            Use the Service to break the law, or in a jurisdiction where using it would be unlawful.
          </li>
          <li>
            Present output of the Service to other people as financial advice, as a signal service,
            or as a promise of returns.
          </li>
          <li>
            Attempt to access another user's account or data, or to circumvent the access controls
            that keep accounts separate.
          </li>
          <li>
            Probe, scrape, overload, reverse engineer or disrupt the Service or the infrastructure
            it runs on, or use automated means to place unreasonable load on it.
          </li>
          <li>
            Upload malicious code, or content you do not have the right to upload, into strategies,
            journal entries or any other field.
          </li>
          <li>
            Resell, sublicense or redistribute the Service, or use it to build a directly competing
            product.
          </li>
        </LegalList>
      </Section>

      <Section heading="7. Your content stays yours">
        <p>
          The strategies you write, the rules and conditions you define, your journal entries, your
          notes and the results generated from them are yours. We claim no ownership of them.
        </p>
        <p>
          You grant us only the permission needed to run the Service for you: to store your content,
          process it to produce backtests, statistics and AI responses you have asked for, and
          display it back to you. That permission ends when you delete the content or your account.
        </p>
        <p>
          Your strategy content is private to your account. We do not sell it, and we do not publish
          it or share it with other users. The Privacy Policy names the companies that handle your
          data. Content you submit goes to our AI provider only when you use an AI feature; the AI
          coach also sends a summary of your strategies and results in order to answer.
        </p>
        <p>
          The Service itself — the software, its interface, the FortaFlow name and mark — remains
          ours.
        </p>
      </Section>

      <Section heading="8. Availability, and that this is early software">
        <p>
          The Service is provided on an "as is" and "as available" basis, without warranties of any
          kind, express or implied, including any implied warranty of merchantability, fitness for a
          particular purpose, accuracy, or non-infringement.
        </p>
        <p>
          FortaFlow is in early development. Features will change, be redesigned, or be removed.
          Calculations may be corrected. There may be downtime, bugs, and periods where a feature
          does not work. We do not promise any level of uptime, and we do not guarantee that market
          data, backtest results, statistics or AI output are accurate, complete or free of error.
        </p>
        <p>
          The Service depends on third parties — hosting and database infrastructure, market data
          sources, AI providers and, if you connect one, your own broker or exchange. Interruptions
          or errors originating with them will affect the Service, and are outside our control.
        </p>
      </Section>

      <Section heading="9. Limitation of liability">
        <p>
          To the maximum extent permitted by law, FortaFlow and the people who build it are not
          liable for any trading losses, lost profits, lost opportunity, lost data, or any indirect,
          incidental, special, consequential or punitive damages arising out of your use of — or
          inability to use — the Service.
        </p>
        <p>
          This applies in particular to decisions you make in a real market on the basis of anything
          the Service showed you, including backtest results, adherence scores, alerts, statistics
          and AI-generated responses. You accept that the Service is one input into your own
          judgement and not a substitute for it.
        </p>
        <p>
          Nothing here excludes liability that cannot lawfully be excluded. Some jurisdictions do
          not allow certain exclusions, so parts of this section may not apply to you.
        </p>
      </Section>

      <Section heading="10. Suspension and termination">
        <p>
          You can stop using the Service at any time. The Privacy Policy explains what you can
          delete yourself and what cannot be deleted in the app yet.
        </p>
        <p>
          We may suspend or terminate an account that breaches these terms, that is being used
          unlawfully, or that puts the Service or other users at risk. Where it is practical and
          appropriate to do so, we will tell you why.
        </p>
        <p>
          Sections that by their nature should survive termination — content ownership, disclaimers,
          limitation of liability — do.
        </p>
      </Section>

      <Section heading="11. Governing law">
        <p>
          <span className="font-semibold text-on-surface">
            [Governing jurisdiction to be confirmed.]
          </span>{" "}
          FortaFlow has not yet published the legal entity that operates the Service or the
          jurisdiction whose law governs these terms, so none is claimed here. Naming one before it
          is settled would be a guess, and a guess in this particular section is worse than the gap.
          This will be completed when it is decided, and the date at the top of the page will change
          when it is.
        </p>
      </Section>

      <Section heading="12. Changes to these terms">
        <p>
          These terms will be updated as the Service develops. The version on this page is always
          the current one, and the date at the top tells you when it last changed. For a change that
          materially reduces your rights we will make a reasonable effort to tell you in the app or
          by email rather than relying on you re-reading this page.
        </p>
        <p>Continuing to use the Service after a change means you accept the updated terms.</p>
      </Section>

      <Section heading="13. Contact">
        <p>
          Questions about these terms:{" "}
          <span className="font-semibold text-on-surface">[contact email to be added]</span>.
        </p>
        <p>
          That placeholder is deliberate rather than an oversight. There is no published contact
          address for FortaFlow yet, and printing an invented one would leave you writing to nobody.
        </p>
      </Section>
    </LegalLayout>
  );
}
