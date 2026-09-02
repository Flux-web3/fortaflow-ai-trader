/**
 * Turning a broker provider's refusal into a sentence a trader can act on.
 *
 * WHY THIS EXISTS
 * A trader connecting a RoboForex MT5 account was shown this, verbatim, in a toast:
 *
 *   ".dat file for server RoboForex-DemoPro not found, please check the server name
 *    or use a provisioning profile instead. Suggested server names: RoboForex-Pro,
 *    RoboForex-ECN."
 *
 * Three separate faults made that happen, and only the third is about wording.
 *
 * 1. `RoboForex-DemoPro` is a MetaTrader *4* server. RoboForex publishes exactly two
 *    MT5 servers — `RoboForex-Pro` and `RoboForex-ECN` — and an MT4 account cannot be
 *    authorised against either of them. So the refusal was correct: the form was asked
 *    to connect an MT4 server as MT5. Nothing in this file tries to make that succeed.
 *
 * 2. The provider names near-miss servers because it fuzzy-searches its registry when a
 *    name misses. Those names are real, and they are the only server suggestions in the
 *    system that come from data rather than from us — but they are *lexically* similar,
 *    not equivalent. Substituting one for the other silently would point a trader's
 *    credentials at a different trading server, so this file never does it. It offers
 *    them, labelled, and leaves the choice where it belongs.
 *
 * 3. The vendor's sentence reached the trader untouched. It names an internal file
 *    format, an internal provisioning concept, and nothing the trader owns or can see.
 *    That is what this file fixes.
 *
 * A SECOND FAILURE, FROM THE SAME FORM
 * Connecting `RoboForex-ECN` — a server the provider does hold — got past all of the above
 * and was refused with this instead:
 *
 *   "To allow high reliability please top up your account. (e0b37…)"
 *
 * That is the provider's billing, quoting our own account id back at us. Forwarded
 * verbatim it tells a trader on a *demo* account to go and top something up: the wrong
 * account, the wrong action, and a real cost if they act on it. `providerLimitReached`
 * exists for that, and it is the one class here that deliberately withholds the
 * provider's own sentence rather than passing it through.
 *
 * WHY CLASSIFY IN THE CLIENT
 * The `broker` Edge Function already has a translation table for the documented failure
 * codes, and it is dead: it keys on the error body's `id`, which carries a numeric class
 * id, while the machine code lives in `details.code`. Every entry in it is unreachable,
 * which is why a raw sentence arrives here at all. Repairing that needs a function
 * deploy; classifying here needs one Vercel build. So this reads the sentence it is
 * actually given, and keeps working unchanged if and when the function starts sending a
 * structured code instead — the two are deliberately not coupled.
 *
 * SECURITY
 * Nothing here logs. A server name is not a credential and is echoed back so the trader
 * can compare it against their terminal, but provider text is scrubbed of ids before it
 * is shown or stored on the error, and `providerMessage` is for telemetry rather than
 * for rendering. No password, investor password or pairing secret ever reaches this
 * function: the only strings it sees are the response body and the server name.
 */

/**
 * Why a connection attempt failed, in the terms a trader would use.
 *
 * These are deliberately about what the trader has to *do*, not about which layer threw.
 * Two of them — `stillStarting` and `platformUnsupported` — are not failures of this
 * kind at all; they are here because both already reach the caller as a thrown error and
 * classification must not swallow them.
 */
export type BrokerFailureKind =
  /** The name is not in the provider's server registry, and it offered no near misses. */
  | "serverUnsupported"
  /** Nothing usable was typed, or the provider rejected the name's shape outright. */
  | "serverNameInvalid"
  /**
   * The server is not provisioned, but the provider named servers it *does* hold for
   * this broker. The actionable case: usually a wrong variant, or the wrong MT version.
   */
  | "provisioningProfileMissing"
  /** The broker rejected the account number and password. */
  | "authRejected"
  /** The broker was reached but will not let this account connect. */
  | "accountConnectionFailed"
  /** Our own service or its provider secret is unavailable. Not the trader's problem. */
  | "connectorUnavailable"
  /**
   * The provider refused on billing or capacity grounds — a limit on *our* account.
   *
   * Its own class because the provider phrases this as "please top up your account", and
   * that sentence reaching a trader tells them to go and pay for something. Nothing about
   * their account, password, server or balance is involved.
   */
  | "providerLimitReached"
  /** The platform is not offered yet. MT4 today — see `connectablePlatforms`. */
  | "platformUnsupported"
  /** Not a failure: the provider is still working the broker's settings out. Retry. */
  | "stillStarting"
  | "unknown";

/**
 * The platforms this can phrase a message about.
 *
 * Spelled out rather than imported as `BrokerPlatform`, and the reason is the test
 * config: `tsconfig.tests.json` declares no `paths` aliases on purpose, so a `@/…`
 * import in a module a test reaches is an unresolvable-module error there. This module
 * is pure and worth testing directly, so it stays import-free. The union is identical
 * to `BrokerPlatform`; if that ever gains a member, `platformLabels` in brokerService.ts
 * is the thing that will fail to compile, which is the right place to find out.
 */
type PlatformName = "mt4" | "mt5" | "ctrader";

/** What the classifier knows about the attempt, to phrase the answer around it. */
export interface BrokerFailureContext {
  /** The platform the form submitted, for naming the right terminal in the message. */
  platform?: PlatformName;
  /** The server exactly as the trader typed it. Preferred over anything parsed out. */
  server?: string;
}

export interface BrokerFailure {
  kind: BrokerFailureKind;
  /** True when pressing Connect again is the correct next step. */
  retryable: boolean;
  /** The server the attempt was about, or null when there was nothing usable. */
  server: string | null;
  /**
   * Servers the provider itself named for this broker. Empty unless it sent some.
   *
   * Never treat these as interchangeable with `server` — see the note at the top of the
   * file. They exist to be shown, not to be substituted.
   */
  suggestedServers: readonly string[];
  /** The finished, trader-facing text. This is what gets rendered. */
  message: string;
  /** The provider's own sentence, id-scrubbed. For telemetry — do not render it. */
  providerMessage: string;
}

const platformNames: Record<PlatformName, string> = {
  mt4: "MetaTrader 4",
  mt5: "MetaTrader 5",
  ctrader: "cTrader",
};

/**
 * A plausible MT server name: no spaces, and starting with something alphanumeric.
 *
 * Used as a filter rather than as validation. The suggestion list is parsed out of prose,
 * so this is what stops a fragment of that prose being presented to a trader as a server
 * they could type. Dots are allowed because some brokers use them.
 */
const serverNamePattern = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/**
 * Strips identifiers that mean nothing outside our own logs.
 *
 * The provider quotes account ids back in some messages, and a trader reading
 * "(3b89e0f2-…)" learns only that something internal leaked. Transaction ids are bare
 * 32-character hex and get the same treatment.
 *
 * Exported because a connection attempt is not the only way provider text reaches a
 * screen. A *sync* failure is stored on the connection row and rendered from there, and
 * that path never passes through this file — which is how a card on /accounts came to
 * display "It seems like the account 5d53f294-24da-4618-bd53-2c9b9142f7cd is not
 * connected to broker yet … (f691bd5df8384874a7367d9364e26cbd)", both ids intact. So
 * `toBrokerConnection` applies this at the point the row becomes a domain object, which
 * covers every present and future render site rather than the two that existed. The raw
 * text stays in the database column for whoever is debugging it.
 */
export function scrubProviderIds(text: string): string {
  return text
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, "")
    .replace(/\b[0-9a-f]{32}\b/gi, "")
    .replace(/\(\s*[0-9a-f]{4,}\s*(?:\.{3}|…)\s*\)/gi, "")
    .replace(/\(\s*\)/g, "")
    .replace(/[ \t]{2,}/g, " ")
    .trim();
}

/**
 * The server names the provider suggested, if any.
 *
 * Deliberately tolerant about where the list ends: server names may contain dots, so
 * stopping at the first full stop would truncate them. It reads to the end of the string
 * instead and lets `serverNamePattern` discard anything that is not a name.
 */
function parseSuggestedServers(raw: string): string[] {
  const match = /suggested server names?\s*:\s*(.+)$/is.exec(raw);
  if (!match) return [];

  const seen = new Set<string>();
  return match[1]!
    .split(/[,;]/)
    .map((part) => part.trim().replace(/\.$/, "").trim())
    .filter((part) => {
      if (!serverNamePattern.test(part) || seen.has(part)) return false;
      seen.add(part);
      return true;
    });
}

/** The server the provider says it could not find, when it names one. */
function parseFailedServer(raw: string): string | null {
  const match = /\.dat file for server\s+(\S+?)\s+not found/i.exec(raw);
  return match ? match[1]! : null;
}

function includesAny(haystack: string, needles: readonly string[]): boolean {
  return needles.some((needle) => haystack.includes(needle));
}

/**
 * Which kind of failure a provider sentence describes.
 *
 * Matched on text because text is what arrives — see "WHY CLASSIFY IN THE CLIENT" above.
 * Every signal below is either a string observed in production or one of the messages
 * this codebase itself throws, so the table can be checked against something real. The
 * order matters: the narrowest signal has to win.
 */
function classifyKind(raw: string, hasSuggestions: boolean): BrokerFailureKind {
  const text = raw.toLowerCase();

  // Ours, thrown before any request is spent. Both already read well.
  if (text.includes("cannot be connected yet")) return "platformUnsupported";

  // Waiting, not failing — checked first because it is the commonest outcome of a first
  // connection and the least like an error. "still being detected" is MetaApi's
  // provisioning 202; the other three are the broker function's readiness gate reporting
  // which stage the account has reached. A first MT5 connection spends one to three
  // minutes in here, and every one of these means "ask again shortly".
  if (
    includesAny(text, [
      "still being detected",
      "still connecting to your broker",
      "still starting up",
      "is being started again",
    ])
  ) {
    return "stillStarting";
  }

  if (
    includesAny(text, [
      "needs supabase configured",
      "could not reach the broker service",
      "edge function returned a non-2xx status code",
      "something went wrong on our side",
      "did not return an id",
    ]) ||
    /\bmissing\b.*\b(secret|token|environment)\b/.test(text)
  ) {
    return "connectorUnavailable";
  }

  // Billing, on our side. Observed in production against a valid MT5 server, so the
  // account had already resolved: "To allow high reliability please top up your account."
  // Kept narrow deliberately — this must never catch a broker complaining about the
  // trader's own balance, which is a different sentence and a different problem.
  if (includesAny(text, ["top up your account", "to allow high reliability"])) {
    return "providerLimitReached";
  }

  // The registry miss. `.dat` and the provisioning hint are the provider's own wording;
  // E_SRV_NOT_FOUND is the documented code for the same condition.
  if (
    includesAny(text, [".dat file for server", "provisioning profile", "e_srv_not_found"]) ||
    text.includes("server name was not recognised")
  ) {
    return hasSuggestions ? "provisioningProfileMissing" : "serverUnsupported";
  }

  if (includesAny(text, ["e_auth", "rejected that login", "invalid account", "invalid login"])) {
    return "authRejected";
  }

  if (
    includesAny(text, [
      "e_server_timezone",
      "err_otp_required",
      "e_password_change_required",
      "e_trading_account_disabled",
      "two-factor",
      "password change",
      "disabled",
      "timezone",
      // The readiness gate's two terminal outcomes. DEPLOY_FAILED and its siblings are
      // states MetaApi will not leave on its own, so unlike the waits above these are
      // genuinely finished — and the account being gone from the provider is the same
      // thing from the trader's side: reconnect, and if that fails the credentials are
      // being refused.
      "could not start a terminal",
      "no longer registered",
    ])
  ) {
    return "accountConnectionFailed";
  }

  return "unknown";
}

/** Joins the blocks of a message, dropping the ones that had nothing to say. */
function paragraphs(...blocks: (string | null)[]): string {
  return blocks.filter((block): block is string => Boolean(block)).join("\n\n");
}

const checkAgainstTerminal = (terminal: string) =>
  `Check the name against ${terminal} itself — File → Login to Trade Account shows it exactly, including the part after the dash.`;

/**
 * Reads a failed connection attempt and says what the trader should see.
 *
 * @param raw the message that came back, provider text included.
 * @param context what was attempted. `context.server` wins over anything parsed out of
 *   `raw`, because it is what the trader typed and what they will be comparing against.
 */
export function describeBrokerFailure(
  raw: string,
  context: BrokerFailureContext = {},
): BrokerFailure {
  const providerMessage = scrubProviderIds(raw);
  const suggestedServers = parseSuggestedServers(raw);
  const kind = classifyKind(raw, suggestedServers.length > 0);

  const typed = context.server?.trim();
  const server = typed || parseFailedServer(raw) || null;
  const terminal = platformNames[context.platform ?? "mt5"];
  const serverLine = server ? `Server: ${server}` : null;

  // Only offered, never applied. The provider found these by fuzzy-searching its own
  // registry, so they are real server names for this broker — and that is all they are.
  const suggestionBlock =
    suggestedServers.length > 0
      ? [
          `Server names FortaFlow recognises for this broker:`,
          ...suggestedServers.map((name) => `• ${name}`),
        ].join("\n")
      : null;

  switch (kind) {
    // Already phrased for a trader by the thrower. Rewriting them would lose detail.
    case "platformUnsupported":
    case "stillStarting":
      return {
        kind,
        retryable: kind === "stillStarting",
        server,
        suggestedServers,
        message: providerMessage,
        providerMessage,
      };

    case "provisioningProfileMissing":
      return {
        kind,
        retryable: false,
        server,
        suggestedServers,
        providerMessage,
        message: paragraphs(
          `We couldn't connect to this ${terminal} server`,
          serverLine,
          `FortaFlow could not find that server in its ${terminal} server list, so there is no provisioning profile to connect through.`,
          checkAgainstTerminal(terminal),
          suggestionBlock,
          `Only use one of these if ${terminal} shows that exact name for your account. A MetaTrader 4 account cannot connect to a MetaTrader 5 server, and an MT4 server name will not be accepted here.`,
          `If the name you entered is the one your terminal shows and it is not listed, this broker's server is not supported yet.`,
        ),
      };

    case "serverUnsupported":
      return {
        kind,
        retryable: false,
        server,
        suggestedServers,
        providerMessage,
        message: paragraphs(
          `We couldn't connect to this ${terminal} server`,
          serverLine,
          `FortaFlow could not find that server in its ${terminal} server list, and it has no close matches for this broker.`,
          checkAgainstTerminal(terminal),
          `If the name is correct, this broker's server is not supported yet.`,
        ),
      };

    case "serverNameInvalid":
      return {
        kind,
        retryable: false,
        server,
        suggestedServers,
        providerMessage,
        message: paragraphs(
          `That server name doesn't look right`,
          serverLine,
          checkAgainstTerminal(terminal),
        ),
      };

    case "authRejected":
      return {
        kind,
        retryable: false,
        server,
        suggestedServers,
        providerMessage,
        message: paragraphs(
          `The broker rejected this login`,
          serverLine,
          `Check the account number and password. If you are using the investor (read-only) password, note that changing the master password clears it.`,
          `The server name itself was accepted, so this is about the account rather than the server.`,
        ),
      };

    case "accountConnectionFailed":
      return {
        kind,
        retryable: false,
        server,
        suggestedServers,
        providerMessage,
        // The provider's sentence is kept here: for this class it usually carries the one
        // thing the trader needs (2FA on, password expired, account disabled), and
        // dropping it would hide the reason rather than explain it.
        message: paragraphs(
          `FortaFlow reached the broker but couldn't connect this account`,
          serverLine,
          providerMessage,
          `Sign into ${terminal} once with these details to check the account is active, then try again.`,
        ),
      };

    case "connectorUnavailable":
      return {
        kind,
        retryable: true,
        server,
        suggestedServers,
        providerMessage,
        message: paragraphs(
          `FortaFlow couldn't reach the broker service`,
          `This one is on our side. Nothing about your account was changed — try again in a moment.`,
        ),
      };

    case "providerLimitReached": {
      /*
       * The one class of failure that now has to answer in two different ways, because
       * MetaTrader 5 has somewhere else to go and MetaTrader 4 does not.
       *
       * The wording below used to end the conversation for both: "FortaFlow can't connect
       * MetaTrader 5 accounts right now … this one is ours to fix." That was true while the
       * provider was the only road to MT5. It stopped being true when the native connector
       * shipped, and it is worse than merely stale — it tells a trader to sit and wait for
       * us when the thing they want is already on the page they are looking at. MT4 still
       * has no second road, so its three paragraphs are unchanged.
       */
      const viaConnector = (context.platform ?? "mt5") === "mt5";
      return {
        kind,
        retryable: false,
        server,
        suggestedServers,
        providerMessage,
        // The provider's sentence is withheld rather than appended, which is the one place
        // in this file that drops information on purpose. It reads "please top up your
        // account", and the account it means is FortaFlow's. Passing it through sends a
        // trader off to pay for something that would not help. It stays on
        // `providerMessage` for telemetry, where whoever has to top the balance up is.
        message: viaConnector
          ? paragraphs(
              `This account was connected the old way, and ${terminal} has a better one now`,
              `The service FortaFlow used to reach ${terminal} has hit a limit on FortaFlow's own account. Your account number, password and server are all fine — there is nothing for you to pay, top up or change, and nothing about your trading account was altered.`,
              `${terminal} now connects through a small connector you install on the Windows computer your terminal already runs on, which does not use that service at all. Disconnect this account, then choose "Set up ${terminal}" to connect it again.`,
            )
          : paragraphs(
              `FortaFlow can't connect ${terminal} accounts right now`,
              `The service FortaFlow uses to reach ${terminal} has hit a limit on FortaFlow's own account. Your account number, password and server are all fine — there is nothing for you to pay, top up or change.`,
              `This one is ours to fix, and nothing about your trading account was altered.`,
            ),
      };
    }

    default:
      return {
        kind: "unknown",
        retryable: false,
        server,
        suggestedServers,
        providerMessage,
        message: paragraphs(
          `We couldn't connect this ${terminal} account`,
          serverLine,
          providerMessage,
        ),
      };
  }
}

/**
 * Kinds whose provider sentence must not reach a trader even after id-scrubbing.
 *
 * A set rather than an inline equality check, because what puts a kind in here is not that
 * its sentence leaks an identifier — `scrubProviderIds` handles those, and handles them for
 * every kind. It is that the sentence carries an *instruction aimed at someone else*.
 * Anything `describeBrokerFailure` declines to repeat for that reason has to be declined
 * here too; otherwise the two boundaries hold different opinions about the same sentence,
 * and the one on screen is whichever of them the text happened to travel through.
 */
const withheldProviderWording: ReadonlySet<BrokerFailureKind> = new Set(["providerLimitReached"]);

/**
 * One trader-safe line for a failure the Edge Function already stored on the row.
 *
 * WHY THIS IS NOT JUST `describeBrokerFailure(raw).message`
 * That writes for a toast or a full-page failure: a headline, a server line and a
 * suggestion list, joined by blank lines. This feeds a single `<p>` inside a connection
 * card, where blank lines collapse and three paragraphs land as one run-on sentence. The
 * shape here has to be one line — so the provider's own wording, scrubbed, is the right
 * answer nearly always, because it is the only part that says what actually went wrong.
 *
 * WHY IT IS NOT `scrubProviderIds` EITHER, WHICH IS WHAT IT REPLACED
 * Scrubbing removes identifiers. It does not remove instructions, and one provider sentence
 * is an instruction pointed at the wrong person: MetaApi answers a refusal on FortaFlow's
 * own unpaid balance with "please top up your account". Scrubbed, that sentence is
 * perfectly id-free and still tells a trader whose account number, password and server are
 * all fine to go and pay for something that would not help them — and it reached a card
 * that way, under a NEEDS ATTENTION pill, where it reads as a bill. `describeBrokerFailure`
 * had already decided to withhold it (see the comment on the `providerLimitReached`
 * branch). The stored path simply never asked, because it knew about ids and not about
 * wording.
 *
 * Empty in, empty out, deliberately. The card decides whether to draw its warning box at
 * all on this string being falsy, so a connection with nothing wrong must not acquire a
 * sentence on the way through here.
 */
export function summariseStoredFailure(raw: string, platform?: PlatformName): string {
  const scrubbed = scrubProviderIds(raw);
  if (!scrubbed) return "";

  // Classified from `raw` and not from `scrubbed`, so this and `describeBrokerFailure` are
  // reading byte-identical input and cannot reach different verdicts about one sentence.
  const kind = classifyKind(raw, parseSuggestedServers(raw).length > 0);
  if (!withheldProviderWording.has(kind)) return scrubbed;

  // Deliberately says what is true and what to do about it, in that order — and for MT5 the
  // second half changed. While the provider was the only road to MT5 the honest advice was
  // that the trader's next action is *nothing*; now there is a real one, and a line that
  // still says "nothing you can do" is the difference between a card that dead-ends and a
  // card that recovers. MT4 and cTrader have no connector to be pointed at, so they keep the
  // original sentence, which is still exactly true for them.
  const terminal = platformNames[platform ?? "mt5"];
  if ((platform ?? "mt5") === "mt5") {
    return (
      `This account was connected through a service that has hit a limit on FortaFlow's own ` +
      `account, not yours — there is nothing for you to pay, top up or change, and nothing ` +
      `about your trading account was altered. ${terminal} now connects through a connector ` +
      `you install instead: disconnect this account and set it up again.`
    );
  }
  return (
    `FortaFlow can't reach ${terminal} right now. This is a limit on ` +
    `FortaFlow's own account, not yours — there is nothing for you to pay, top up or ` +
    `change, and nothing about your trading account was altered.`
  );
}

/**
 * A failed connection attempt, carrying why alongside the sentence to show.
 *
 * `message` is trader-facing and already complete, so a caller that only does
 * `toast.error(error.message)` gets the full explanation. `kind` is there for callers
 * that want to render the classes differently — an inline field error for a bad server
 * name, a retry button for `stillStarting`, and so on.
 */
export class BrokerConnectError extends Error {
  readonly kind: BrokerFailureKind;
  readonly retryable: boolean;
  readonly server: string | null;
  readonly suggestedServers: readonly string[];
  /** The provider's own sentence, id-scrubbed. For telemetry — do not render it. */
  readonly providerMessage: string;

  constructor(failure: BrokerFailure) {
    super(failure.message);
    this.name = "BrokerConnectError";
    this.kind = failure.kind;
    this.retryable = failure.retryable;
    this.server = failure.server;
    this.suggestedServers = failure.suggestedServers;
    this.providerMessage = failure.providerMessage;
  }
}

/** Wraps whatever a connect attempt threw as a classified, trader-facing error. */
export function asBrokerConnectError(
  error: unknown,
  context: BrokerFailureContext = {},
): BrokerConnectError {
  if (error instanceof BrokerConnectError) return error;
  const raw = error instanceof Error && error.message ? error.message : String(error ?? "");
  return new BrokerConnectError(describeBrokerFailure(raw, context));
}
