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
 * that the application does not store, and every company that receives data is named,
 * because a reader could not otherwise discover them. `tests/privacy/privacy-notice.test.ts`
 * ties the parts that can be checked to the code: change the code, change this page.
 *
 * It describes the build it ships in: passages about account deletion, export, run records
 * and product measurement follow the switches in src/lib/operations/flags.ts. Turning one on
 * changes this text, so the owner's legal review comes first (docs/operations).
 *
 * Where a real policy would want a fact this repository does not contain — a legal
 * entity, a postal address, a retention window in days — the gap is marked in brackets
 * instead of filled with a plausible-sounding answer. Publishing this text is the owner's
 * and counsel's decision.
 */
export const Route = createFileRoute("/privacy")({
  head: () => ({
    meta: [
      { title: "Privacy Policy — FortaFlow" },
      {
        name: "description",
        content:
          "What data FortaFlow collects, why, who processes it, and what you can delete. No advertising and no third-party tracking — your strategy content is private to your account.",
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
            FortaFlow runs on two hosting companies, Vercel and Supabase. Beyond them, your data
            goes to another company only when you use a feature that needs it: an AI feature,
            signing in with Google, or connecting a cTrader or exchange account. Section 5 names
            each one.
          </li>
          <li>
            {ACCOUNT_DATA_UI_ENABLED
              ? "You can download your data and delete your account yourself, in Settings."
              : "You cannot yet delete your whole account or export your data in the app, and we have not yet published an address to ask at. Sections 8 and 9 explain that."}
          </li>
        </LegalList>
      </Section>

      <Section heading="2. What we collect">
        <p>
          <span className="font-semibold text-on-surface">Account and sign-in data.</span> Your
          email address, and a password if you signed up with one. If you signed in with Google, we
          receive and store your email address, the name on that Google account, its Google account
          number and a link to its profile photo. We do not use the photo, and we never receive your
          Google password. A display name and a two-letter set of initials are derived from that
          name, or from the part of your email before the @ if there is no name. We also record
          whether you have finished onboarding, when your account was created and last updated, and
          the IP address and browser of each sign-in session.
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
          between versions, the description you typed to create it, and when you confirmed a
          version&rsquo;s rules. Unfinished drafts you save are stored too. If you import a Pine
          script, it is read in your browser: we store a fingerprint of it and the conversion
          report, which can name parts of it, but not the script itself.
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
          violations derived from an entry are stored alongside it. Trades you import from a file
          become journal entries in the same way.
        </p>
        <p>
          <span className="font-semibold text-on-surface">Price files you import.</span> Files you
          load under Personal data, and the results of testing on them, stay in the browser you
          used. They are not uploaded to us.
        </p>
        <p>
          <span className="font-semibold text-on-surface">Alerts you configure.</span> The alert
          name, instrument, the conditions and the plain-English description you typed.
        </p>
        <p>
          <span className="font-semibold text-on-surface">
            Connected broker and exchange accounts — only if you connect one.
          </span>{" "}
          For a MetaTrader 5, cTrader or exchange connection: the platform, a label, the account
          number or login, the server or broker name, whether it is a live or demo account,
          connection status and any last error, and the balances, equity, leverage and currency read
          from that account. We also store the orders, trades, open positions and deposits or
          withdrawals the connection reads, with prices, times, volumes, profit, commission, swap
          and any comment on the trade, and in some cases the original record the provider returned.
          Section 5 covers how each connection works and how its credentials are handled.
        </p>
        <p>
          <span className="font-semibold text-on-surface">Three functional cookies.</span> One
          remembers your light/dark theme choice, one whether the sidebar is collapsed, and one
          whether you view strategies as a list or a grid. None contains an identifier, none is used
          to track you, and none is shared with anyone. There are no advertising, analytics or
          third-party cookies to consent to, which is why you have not been shown a cookie banner.
        </p>
        <p>
          <span className="font-semibold text-on-surface">Other data kept in your browser.</span>{" "}
          Your sign-in session, a strategy you have started but not saved, and the price files and
          results described above. Anyone who can use that browser profile can read them.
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
          <li>To answer you when you use an AI feature — see section 6.</li>
          <li>To email you a confirmation code when you sign up. There is no marketing email.</li>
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
          <span className="font-semibold text-on-surface">Supabase</span> provides sign-in, the
          database and the server functions FortaFlow runs on, and stores essentially everything
          described in section 2. The database is in Ireland. Sign-up confirmation emails are sent
          through it.
        </p>
        <p>
          <span className="font-semibold text-on-surface">Vercel</span> hosts the website. It
          handles every page request, including your IP address, on servers in the United States and
          at locations nearer to you.
        </p>
        <p>
          <span className="font-semibold text-on-surface">Google</span> is an optional sign-in
          provider. It is only involved if you choose "Continue with Google", in which case Google
          sends us the account details listed in section 2 and learns that you signed in to
          FortaFlow. Signing up with an email and password does not involve Google at all.
        </p>
        <p>
          <span className="font-semibold text-on-surface">Anthropic</span> processes AI requests —
          section 6.
        </p>
        <p>
          <span className="font-semibold text-on-surface">Yahoo Finance and Binance</span> supply
          historical prices. Our server asks them for an instrument and a period. Nothing in the
          request identifies you, and your browser does not contact them.
        </p>
        <p>
          <span className="font-semibold text-on-surface">
            Brokers and exchanges — only if you connect one.
          </span>{" "}
          Your relationship with them is governed by their terms and privacy policies, not ours.
        </p>
        <LegalList>
          <li>
            <span className="font-semibold text-on-surface">MetaTrader 5.</span> You install the
            FortaFlow Connector on your own Windows computer. It reads the MetaTrader terminal you
            are already signed in to and sends us the account details and trades listed in section
            2, plus the terminal&rsquo;s name and version. FortaFlow does not ask for your
            MetaTrader password and has no way to send the connector a trading instruction.
            MetaTrader 4 cannot be connected.
          </li>
          <li>
            <span className="font-semibold text-on-surface">cTrader.</span> You sign in on
            cTrader&rsquo;s own site, run by Spotware, and allow view-only access. We never see your
            cTrader password. Our server then reads your account from Spotware.
          </li>
          <li>
            <span className="font-semibold text-on-surface">
              Binance, Bybit, Coinbase, Kraken and OKX.
            </span>{" "}
            You give us an API key, and our server uses it to read your account from that exchange.
          </li>
        </LegalList>
        <p>
          <span className="font-semibold text-on-surface">Credentials for those connections</span>{" "}
          are handled deliberately, and not identically, so it is worth separating them.
        </p>
        <LegalList>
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
            the way exchange keys are. We would rather say so here than describe the two as
            equivalent.
          </li>
        </LegalList>
        <p>
          <span className="font-semibold text-on-surface">
            [Formal sub-processor list, contract details and international-transfer terms to be
            published.]
          </span>{" "}
          These are the companies the application contacts. We have not confirmed here which company
          Supabase uses to deliver email, or published the contractual detail a data protection
          officer would want.
        </p>
      </Section>

      <Section heading="6. AI features, and what they send">
        <p>
          FortaFlow has three AI features, all powered by{" "}
          <span className="font-semibold text-on-surface">Anthropic</span>'s Claude models. Each
          sends something you have written or uploaded, so it is worth being precise about what goes
          with it. Our server makes the request, without your name, email address or account
          identifier.
        </p>
        <p>
          <span className="font-semibold text-on-surface">The AI coach.</span> When you ask a
          question, we send:
        </p>
        <LegalList>
          <li>The question you typed, and recent earlier turns of that conversation.</li>
          <li>
            A summary of your workspace assembled to answer it: your strategy names and versions,
            the market, instruments, timeframe and sessions they cover, your entry, exit and risk
            rules, and performance figures aggregated from your backtests and journal. Those include
            net profit or loss, how often each rule was broken and, if you set a starting balance,
            your account equity.
          </li>
        </LegalList>
        <p>
          Your free-text journal notes and individual journal trades are not part of what is sent.
        </p>
        <p>
          <span className="font-semibold text-on-surface">Reading a chart.</span> We send the image
          and any note you typed with it. This includes images you attach when you describe a
          strategy. Crop out account numbers, names and anything else you do not want to send.
        </p>
        <p>
          <span className="font-semibold text-on-surface">Reading a strategy description.</span>{" "}
          When you describe a strategy in your own words and ask FortaFlow to read it, we send the
          description and what was read from any chart you attached. To create a strategy without
          sending anything to Anthropic, build it visually or import a Pine script.
        </p>
        <p>
          Nothing is sent until you use one of these features. The plain-language summary attached
          to a backtest is not an AI feature — it is generated by FortaFlow's own code. Anthropic's
          handling of API requests is governed by its own terms and privacy policy.
        </p>
      </Section>

      <Section heading="7. Keeping it private and secure">
        <p>
          Every table holding your data is protected at the database level by row-level security
          policies that match rows against the signed-in user's own identifier. The database itself
          enforces this for everything your browser reads. Some of our server functions use a
          privileged key that bypasses those policies, and they check which account a request
          belongs to themselves. Credential tables have no browser-readable policy at all.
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
          We keep your data for as long as your account exists. Nothing in your strategies,
          backtests or journal is removed on a timer.
        </p>
        <p>You can delete the following yourself, from within the app:</p>
        <LegalList>
          <li>
            A strategy, with its versions, its backtests and their simulated trades. Journal entries
            that used it are kept.
          </li>
          <li>A strategy draft you saved.</li>
          <li>
            A cTrader connection. Disconnecting deletes the connection, its stored tokens and every
            trade imported through it.
          </li>
          <li>
            An exchange or MetaTrader 5 connection. Disconnecting deletes the stored key, or
            withdraws the access of every paired computer, and stops anything new being stored. The
            imported history is kept unless you choose to delete that too. Journal entries are kept
            either way. We keep the name of each computer you paired, and when its access ended,
            until you delete the history.
          </li>
        </LegalList>
        <p>
          Disconnecting does not switch off access at the other end. Remove FortaFlow&rsquo;s access
          in your cTrader account, or delete the API key at the exchange, as well.
        </p>
        <p>
          That is currently the whole list. There is no delete control yet for individual backtests,
          journal entries or alerts.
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
          <p>
            <span className="font-semibold text-on-surface">
              There is not yet a way to delete your whole account in the app.
            </span>{" "}
            A deletion request needs a contact address, and we have not published one yet:{" "}
            <span className="font-semibold text-on-surface">[contact email to be added]</span>.
          </p>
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
            ? "You can download a copy of the data held against your account in Settings, as JSON and CSV files with any uploaded images."
            : "There is no export button in the app yet. A request for a copy of your data, or to correct or delete it, needs the contact address in section 12, which is not published yet."}{" "}
          You can edit your own strategies, journal entries and preferences in the app.
        </p>
        <p>
          Depending on where you live you may have additional statutory rights over your personal
          data — for example under the UK or EU GDPR, or under California law. We have not appointed
          a data protection officer or an EU or UK representative, and we are not going to list one
          here that does not exist:{" "}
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
          has created an account, please tell us at the address in section 12 once it is published.
        </p>
      </Section>

      <Section heading="11. Changes to this policy">
        <p>
          This policy will be updated as the product changes — particularly when the missing details
          above are filled in, and if a new third-party service is ever added. The version on this
          page is always the current one, and the date at the top of it tells you when it last
          changed.
        </p>
        <p>
          The app does not yet notify you when this policy changes, so check that date if it matters
          to you.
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
