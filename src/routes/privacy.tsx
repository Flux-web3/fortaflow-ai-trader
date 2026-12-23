import { createFileRoute } from "@tanstack/react-router";
import {
  ACCOUNT_DATA_UI_ENABLED,
  BACKTEST_ATTEMPTS_ENABLED,
  PRODUCT_MEASUREMENT_ENABLED,
} from "@/lib/operations/flags";
import { LegalLayout, LegalList, Section } from "@/components/legal/LegalLayout";

/**
 * Privacy Policy.
 *
 * Written from the schema rather than from a template. Every category named in
 * section 2 corresponds to real tables in `supabase/migrations/` — nothing is listed
 * that the application does not store, and the two data flows that leave our
 * infrastructure (the AI provider, and the broker/exchange bridges) are named
 * because they are the parts a reader could not otherwise discover.
 *
 * It describes the build it ships in: passages about account deletion, export, run records
 * and product measurement follow the switches in src/lib/operations/flags.ts. Turning one on
 * changes this text, so the owner's legal review comes first (docs/operations).
 *
 * Where a real policy would want a fact this repository does not contain — a legal
 * entity, a postal address, a retention window in days, a hosting region — the gap is
 * marked in brackets instead of filled with a plausible-sounding number.
 */
export const Route = createFileRoute("/privacy")({
  head: () => ({
    meta: [
      { title: "Privacy Policy — FortaFlow" },
      {
        name: "description",
        content:
          "What data FortaFlow collects, why, who processes it, and how to delete it. No advertising and no third-party tracking — your strategy content is private to your account.",
      },
      { property: "og:title", content: "Privacy Policy — FortaFlow" },
    ],
  }),
  component: PrivacyPage,
});

function PrivacyPage() {
  return (
    <LegalLayout title="Privacy Policy" lastUpdated="23 December 2026">
      <Section heading="1. Scope, and the short version">
        <p>
          This policy covers the FortaFlow web application. It describes what the application
          actually stores, which is a narrower list than most policies of this kind describe.
        </p>
        <p>The short version, all of which is expanded below:</p>
        <LegalList>
          <li>
            {PRODUCT_MEASUREMENT_ENABLED || BACKTEST_ATTEMPTS_ENABLED
              ? "There is no advertising and no third-party tracking in FortaFlow. The operating records we keep ourselves are described in section 3."
              : "There is no analytics, no telemetry, no advertising and no third-party tracking in FortaFlow. Most products of this kind ship with at least one of those; this one genuinely has none."}
          </li>
          <li>
            Your strategies, backtests and journal entries are private to your account and are not
            sold, published or shared with other users.
          </li>
          <li>
            Two things do leave our infrastructure, both because you asked for a feature that
            requires it: what you give an AI feature goes to our AI provider, and connecting a
            broker or exchange account involves that broker or exchange.
          </li>
          <li>
            {ACCOUNT_DATA_UI_ENABLED
              ? "You can download your data and delete your account yourself, in Settings."
              : "There is not yet a self-service delete-my-account button. Section 8 explains that."}
          </li>
        </LegalList>
      </Section>

      <Section heading="2. What we collect">
        <p>
          <span className="font-semibold text-on-surface">Account and sign-in data.</span> Your
          email address, and a password if you signed up with one. If you signed in with Google, we
          receive your email address and the name on that Google account; we do not receive or store
          your Google password, and we do not store a profile photo. A display name and a two-letter
          set of initials are derived from that name, or from the part of your email before the @ if
          there is no name. We also record whether you have finished onboarding, and when your
          account was created and last updated.
        </p>
        <p>
          <span className="font-semibold text-on-surface">Your workspace preferences.</span> The
          markets and trading styles you selected during onboarding, your default risk percentage,
          your starting equity figure, and which connected account is currently active.
        </p>
        <p>
          <span className="font-semibold text-on-surface">Strategy content you create.</span>{" "}
          Strategy names and descriptions, the market, instruments, timeframe and sessions a
          strategy applies to, its entry conditions, exit conditions, actions, risk rules, tags and
          status — plus the version history of all of it, including your own summary of what changed
          between versions. It also includes unfinished drafts, the text of any Pine script or
          strategy document you import, and when you confirmed a version&rsquo;s rules.
        </p>
        <p>
          <span className="font-semibold text-on-surface">Backtests and simulated results.</span>{" "}
          The parameters of each run, and its output: performance metrics, equity curve, R-multiple
          distribution, session breakdown, diagnostics, per-trade simulated results, stress-test and
          robustness results, and a plain-language summary of the run. That summary is generated by
          FortaFlow's own code from the numbers of the run; it does not involve an AI provider.
        </p>
        <p>
          <span className="font-semibold text-on-surface">Journal entries.</span> This is the most
          sensitive category, because it is a record of real trades. It includes what you traded and
          when, entry and exit prices, position size, risk percentage, R-multiple, profit or loss,
          outcome, session, which of your own rules you followed, an adherence score, and any
          free-text notes and market-conditions comments you write. Adherence scores and rule
          violations derived from an entry are stored alongside it. Images you attach to an entry
          are kept in private file storage that only your account can read.
        </p>
        <p>
          <span className="font-semibold text-on-surface">Price files you import.</span> Files you
          load under Personal data, and the results of testing on them, stay in the browser you
          used. They are not uploaded to us, and anyone who can use that browser profile can read
          them.
        </p>
        <p>
          <span className="font-semibold text-on-surface">Alerts you configure.</span> The alert
          name, instrument, the conditions, the plain-English description you typed, and which
          channels you chose to be notified through.
        </p>
        <p>
          <span className="font-semibold text-on-surface">
            Connected broker and exchange accounts — only if you connect one.
          </span>{" "}
          For a MetaTrader, cTrader or exchange connection: the platform, a label you choose, the
          account number or login, the server name, whether it is a live or demo account, an account
          identifier issued by the bridging provider, connection status and any last error, and the
          balance, equity, leverage and currency read back from that account. Where a connection
          syncs your trade history, we store those trades — symbol, direction, volume, prices, open
          and close times, profit, commission, swap, net result, any comment on the trade, and the
          original payload the provider returned. Section 5 covers the credentials for these
          connections separately, because they are handled differently.
        </p>
        <p>
          <span className="font-semibold text-on-surface">Two functional cookies.</span> One
          remembers your light/dark theme choice; one remembers whether the sidebar is collapsed.
          Neither contains an identifier, neither is used to track you, and neither is shared with
          anyone. There are no advertising, analytics or third-party cookies to consent to, which is
          why you have not been shown a cookie banner.
        </p>
        <p>
          <span className="font-semibold text-on-surface">
            Technical data needed to serve the app.
          </span>{" "}
          Like any website, requests to FortaFlow and to the infrastructure it runs on carry an IP
          address and browser user-agent, and are handled in server and platform logs by our hosting
          and database providers. Our server functions also log whether a request succeeded, how
          long it took and a random request number, without your content. We do not build profiles
          from any of this.
        </p>
      </Section>

      <Section heading="3. What we do not collect">
        <p>
          We do not run {PRODUCT_MEASUREMENT_ENABLED ? "" : "analytics, product telemetry, "}
          session recording, heatmaps, error-tracking SDKs, advertising pixels or any third-party
          tracker. We do not buy data about you, and we do not sell, rent or share your data with
          advertisers or data brokers.
        </p>
        {BACKTEST_ATTEMPTS_ENABLED ? (
          <p>
            We do record each backtest attempt you start: its timeframe, how far it got, how many
            bars it loaded, how long it took and, if it failed, a fixed word for why. This is how we
            see that runs are failing. It does not include your rules, the instrument or the result.
          </p>
        ) : null}
        {PRODUCT_MEASUREMENT_ENABLED ? (
          <p>
            If you allow it in Settings, we also record that you completed a step, such as
            confirming rules or opening a result, and when. It is off until you turn it on, stays in
            our own database, and never includes your rules, instruments, prices, results or notes.
            Turning it off stops new records; it does not remove earlier ones, which go when their
            retention period ends or you delete your account.
          </p>
        ) : null}
        <p>
          We do not ask for your date of birth, phone number, address, government identification or
          payment card details, and none of those exist anywhere in the application.
        </p>
      </Section>

      <Section heading="4. How your data is used">
        <p>Everything in section 2 is used to operate the product you signed up for:</p>
        <LegalList>
          <li>To create your account, sign you in and keep your session going.</li>
          <li>
            To store, display and version the strategies, backtests, journal entries and alerts you
            create, and to compute the statistics, adherence scores and stress tests you asked for.
          </li>
          <li>
            To read a connected broker or exchange account and import its trade history, when you
            have connected one.
          </li>
          <li>To answer your questions when you use an AI feature — see section 6.</li>
          <li>
            To send transactional email: account confirmation codes and password resets. There is no
            marketing email.
          </li>
          <li>To keep the Service secure, and to investigate abuse or a fault when one occurs.</li>
        </LegalList>
        <p>
          We do not use your strategy content, journal entries or trading results to train machine
          learning models, and we do not use them to build a profile of you for any purpose other
          than showing you your own analysis.
        </p>
      </Section>

      <Section heading="5. Who processes it">
        <p>
          <span className="font-semibold text-on-surface">Supabase</span> provides authentication,
          the Postgres database and the server functions FortaFlow runs on. Supabase processes your
          data on our behalf as a processor and stores essentially everything described in section
          2.
        </p>
        <p>
          <span className="font-semibold text-on-surface">Google</span> is an optional sign-in
          provider. It is only involved if you choose "Continue with Google", in which case Google
          tells us your email address and account name and learns that you signed in to FortaFlow.
          Signing up with an email and password does not involve Google at all.
        </p>
        <p>
          <span className="font-semibold text-on-surface">Anthropic</span> processes AI requests —
          section 6.
        </p>
        <p>
          <span className="font-semibold text-on-surface">
            Broker, exchange and market-data providers.
          </span>{" "}
          Historical price data is retrieved from public market-data endpoints; those requests are
          for an instrument and a period and do not identify you. If you connect a trading account,
          the relevant bridging provider and your own broker or exchange are involved in that
          connection, and your relationship with your broker or exchange is governed by their terms
          and their privacy policy, not ours.
        </p>
        <p>
          <span className="font-semibold text-on-surface">Credentials for those connections</span>{" "}
          are handled deliberately, and not identically, so it is worth separating them.
        </p>
        <LegalList>
          <li>
            <span className="font-semibold text-on-surface">
              MetaTrader passwords are not stored.
            </span>{" "}
            The investor password you enter is forwarded to the bridging provider at the moment you
            connect and is never written to our database.
          </li>
          <li>
            <span className="font-semibold text-on-surface">Exchange API keys are encrypted.</span>{" "}
            Keys for exchange connections are sealed with AES-256-GCM using a key held outside the
            database, before the record is written. A copy of the database on its own therefore does
            not yield a usable key.
          </li>
          <li>
            <span className="font-semibold text-on-surface">
              cTrader authorisation tokens are stored unencrypted at the application layer,
            </span>{" "}
            protected instead by database access control: the table holding them has row-level
            security enabled with no policy permitting any browser session to read it, so only a
            server-side function using a key that never reaches your browser can reach those rows.
            They are encrypted in transit and by the database platform at rest, but not sealed by us
            the way exchange keys are. Bringing them onto the same footing is a known piece of
            outstanding work, and we would rather say so here than describe the two as equivalent.
          </li>
        </LegalList>
        <p>
          <span className="font-semibold text-on-surface">
            [Hosting regions and a full sub-processor list to be published.]
          </span>{" "}
          We have named every third party the application actually contacts, but we have not yet
          published the regions each one stores data in, or a formal sub-processor register with the
          contractual detail a data protection officer would want. That is a gap we are naming
          rather than papering over.
        </p>
      </Section>

      <Section heading="6. AI features, and what they send">
        <p>
          FortaFlow's AI features are powered by{" "}
          <span className="font-semibold text-on-surface">Anthropic</span>'s Claude models. There
          are three, and they are the only places where content you have written is sent to a third
          party, so it is worth being precise about what goes with each.
        </p>
        <p>When you ask the coach a question, we send Anthropic:</p>
        <LegalList>
          <li>The question you typed, and the earlier turns of that conversation.</li>
          <li>
            A summary of your workspace assembled to answer it: your strategy names and versions,
            the market, instruments, timeframe and sessions they cover, your entry, exit and risk
            rules, and performance figures aggregated from your backtests and journal, including net
            profit or loss and, if you set a starting balance, your account equity.
          </li>
        </LegalList>
        <p>
          In other words, your strategy rules and your trading performance figures do reach
          Anthropic when you use the coach. Your free-text journal notes are not part of what is
          sent.
        </p>
        <p>
          When you ask FortaFlow to read a chart, we send the image and any note you typed with it.
          Crop out account numbers, names and anything else you do not want to send.
        </p>
        <p>
          When you ask FortaFlow to interpret a strategy you described, we send that description,
          your answers to its questions and any observations read from a chart. If you leave the AI
          out, the description is read by our own code and is not sent.
        </p>
        <p>
          Nothing is sent unless you use an AI feature. The plain-language summary attached to a
          backtest is not an AI feature — it is generated locally by FortaFlow's own code and no
          request leaves our infrastructure to produce it. Anthropic's handling of API requests is
          governed by its own terms and privacy policy.
        </p>
      </Section>

      <Section heading="7. Keeping it private and secure">
        <p>
          Every table holding your data is protected at the database level by row-level security
          policies that match rows against the signed-in user's own identifier. This is enforced by
          the database itself rather than by application code remembering to filter, which means a
          bug in a query cannot return another user's rows. Credential tables go further and have no
          browser-readable policy at all.
        </p>
        <p>
          Traffic is served over HTTPS. Passwords are never stored by us in a readable form —
          authentication is handled by Supabase, which stores a hash. Sign-in with Google means we
          never see a password at all.
        </p>
        <p>
          Your session is kept in your browser's local storage, so signing out or clearing your
          browser data removes it from that device.
        </p>
        <p>
          Stated honestly: FortaFlow is early software built by a small team. We hold no security
          certifications, we have not completed a SOC 2 or ISO 27001 audit, and we have not had a
          third-party penetration test. No system is perfectly secure. Use a password you do not use
          anywhere else, and if you connect a broker or exchange account, prefer read-only API
          permissions wherever that provider offers them.
        </p>
      </Section>

      <Section heading="8. Retention and deletion">
        <p>
          We keep your data for as long as your account exists. There is no automatic expiry job
          quietly deleting old journal entries or backtests — nothing is removed on a timer, and
          your history stays until it is deleted on request or with your account.
        </p>
        <p>You can delete the following yourself, from within the app:</p>
        <LegalList>
          <li>
            A connected broker or exchange account. Disconnecting deletes the connection, its stored
            credentials and every trade imported through it, and the app tells you so before you
            confirm. We cannot switch off access at a cTrader broker or an exchange: revoke the
            authorisation or delete the API key there too.
          </li>
          <li>
            A strategy, which also deletes its versions, backtests and their simulated trades; an
            unfinished strategy draft; and an image attached to a journal entry.
          </li>
        </LegalList>
        <p>
          That is currently the whole list, and we would rather be straight about it than imply
          otherwise. There is no delete control yet for individual backtests or journal entries.
        </p>
        {ACCOUNT_DATA_UI_ENABLED ? (
          <p>
            <span className="font-semibold text-on-surface">You can delete your account</span> in
            Settings. That removes everything listed in section 2 that belongs to it, including
            uploaded images and stored credentials, and then checks that nothing is left. We keep a
            record that a deletion took place, holding a one-way code instead of your name or email,
            so that a restored backup can have the same deletion applied again. Data kept in another
            browser stays there until you clear it.
          </p>
        ) : (
          <>
            <p>
              <span className="font-semibold text-on-surface">
                There is not yet a self-service "delete my account" button.
              </span>{" "}
              Until there is, ask us at{" "}
              <span className="font-semibold text-on-surface">[contact email to be added]</span> and
              we will delete the account and everything listed in section 2 that belongs to it.
              Uploaded images are deleted as a separate step, because removing the account alone
              does not remove them.
            </p>
          </>
        )}
        <p>
          <span className="font-semibold text-on-surface">
            [Specific retention windows to be published.]
          </span>{" "}
          Backups held by our infrastructure providers, and their server logs, follow those
          providers' own retention schedules, which we have not yet documented here in days. We
          would rather say so than invent a number.
        </p>
      </Section>

      <Section heading="9. Your data is yours to take out">
        <p>
          {ACCOUNT_DATA_UI_ENABLED
            ? "You can download a copy of the data held against your account in Settings, as JSON and CSV files with your uploaded images. You can also ask us for a copy, or for a correction or deletion, using the contact address below."
            : "You can ask us for a copy of the data held against your account, or for it to be corrected or deleted, using the contact address below. There is no automated export button yet; a request is handled by a person, which is slower but works today."}
        </p>
        <p>
          Depending on where you live you may have additional statutory rights over your personal
          data — for example under the UK or EU GDPR, or under California law. We will honour
          requests of that kind. We have not appointed a data protection officer or an EU or UK
          representative, and we are not going to list one here that does not exist:{" "}
          <span className="font-semibold text-on-surface">
            [legal entity, registered address and any statutory representative to be added]
          </span>
          .
        </p>
      </Section>

      <Section heading="10. Children">
        <p>
          FortaFlow is not intended for anyone under 18, and it is not designed for or directed at
          children. We do not knowingly collect data from anyone under 18. If you believe a minor
          has created an account, contact us and we will delete it.
        </p>
      </Section>

      <Section heading="11. Changes to this policy">
        <p>
          This policy will be updated as the product changes — particularly when the sub-processor
          and retention detail above is filled in, and if a new third-party service is ever added.
          The version on this page is always the current one, and the date at the top of it tells
          you when it last changed.
        </p>
        <p>
          For a change that materially affects how your data is handled, we will make a reasonable
          effort to tell you in the app or by email rather than relying on you re-reading this page.
        </p>
      </Section>

      <Section heading="12. Contact">
        <p>
          Questions about this policy, or a request about your data:{" "}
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
