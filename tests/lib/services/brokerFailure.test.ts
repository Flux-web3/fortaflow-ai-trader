/**
 * `describeBrokerFailure` — what a trader is told when a broker refuses a connection.
 *
 * WHY THIS NEEDS TESTS
 * A trader connecting a RoboForex MT5 account was shown this, in a toast, verbatim:
 *
 *   ".dat file for server RoboForex-DemoPro not found, please check the server name or
 *    use a provisioning profile instead. Suggested server names: RoboForex-Pro,
 *    RoboForex-ECN."
 *
 * That string is the fixture most of this file is built on, character for character,
 * because a classifier tested only against invented messages proves nothing about the
 * one failure that actually happened.
 *
 * Two of the assertions below matter more than the rest, and both are assertions of an
 * *absence* — the fragile direction, where a well-meaning future change breaks nothing
 * that is phrased as "this works".
 *
 *  - `RoboForex-DemoPro` must survive as the trader's server. It is a MetaTrader 4
 *    server; RoboForex publishes exactly two MT5 servers, and MT4 credentials cannot be
 *    authorised against either. The suggestions are near-miss strings from a fuzzy
 *    search, so treating them as substitutes would point a trader's credentials at a
 *    different trading server. Anything that starts "helpfully" rewriting the server
 *    should fail here.
 *
 *  - The provider's own vocabulary must not reach a trader. `.dat`, "provisioning
 *    profile" and internal ids describe our plumbing, not anything the trader owns.
 *
 * The rest guards the classes apart from each other: telling someone to re-check a
 * server name when the server was fine and the password was wrong sends them to fix the
 * one thing that was not broken.
 */
import { describe, expect, test } from "bun:test";

import {
  asBrokerConnectError,
  BrokerConnectError,
  describeBrokerFailure,
  scrubProviderIds,
  summariseStoredFailure,
  type BrokerFailureKind,
} from "../../../src/lib/services/brokerFailure.ts";

/** The exact message production returned. Do not tidy it up. */
const ROBOFOREX_PRODUCTION_ERROR =
  ".dat file for server RoboForex-DemoPro not found, please check the server name or use a provisioning profile instead. Suggested server names: RoboForex-Pro, RoboForex-ECN.";

const mt5 = { platform: "mt5" as const };

describe("the RoboForex-DemoPro failure, as it actually happened", () => {
  const failure = describeBrokerFailure(ROBOFOREX_PRODUCTION_ERROR, {
    ...mt5,
    server: "RoboForex-DemoPro",
  });

  test("is recognised as a server the provider holds no profile for", () => {
    expect(failure.kind).toBe("provisioningProfileMissing");
    expect(failure.retryable).toBe(false);
  });

  test("keeps the trader's server name as the source value", () => {
    // The whole point. Not RoboForex-Pro, not RoboForex-ECN.
    expect(failure.server).toBe("RoboForex-DemoPro");
  });

  test("reads the suggestions the provider sent, and only those", () => {
    expect(failure.suggestedServers).toEqual(["RoboForex-Pro", "RoboForex-ECN"]);
  });

  test("offers the suggestions without substituting one", () => {
    expect(failure.message).toContain("RoboForex-DemoPro");
    expect(failure.message).toContain("• RoboForex-Pro");
    expect(failure.message).toContain("• RoboForex-ECN");
    // The MT4/MT5 warning is what makes the list safe to show at all.
    expect(failure.message).toContain("MetaTrader 4 account cannot connect");
  });

  test("says nothing about our plumbing", () => {
    const shown = failure.message.toLowerCase();
    expect(shown).not.toContain(".dat");
    expect(shown).not.toContain("provisioning profile instead");
    expect(shown).not.toContain("metaapi");
  });

  test("tells the trader where to read the real name", () => {
    expect(failure.message).toContain("File → Login to Trade Account");
  });
});

describe("telling the failure classes apart", () => {
  test("an unknown server with no near misses is reported as unsupported", () => {
    const failure = describeBrokerFailure(
      ".dat file for server Nonexistent-Server99 not found, please check the server name or use a provisioning profile instead.",
      { ...mt5, server: "Nonexistent-Server99" },
    );

    expect(failure.kind).toBe("serverUnsupported");
    expect(failure.suggestedServers).toEqual([]);
    expect(failure.message).toContain("not supported yet");
    expect(failure.message).not.toContain("•");
  });

  test("a rejected login does not blame the server name", () => {
    const failure = describeBrokerFailure("E_AUTH: the broker rejected that login and password.", {
      ...mt5,
      server: "ICMarketsSC-Live12",
    });

    expect(failure.kind).toBe("authRejected");
    // A supported server, correctly typed, must not be cast as the problem.
    expect(failure.message).toContain("The server name itself was accepted");
    expect(failure.message).not.toContain("not supported yet");
  });

  test("a malformed server name is its own class", () => {
    const failure = describeBrokerFailure("E_SRV_NOT_FOUND: that server name was not recognised.", {
      ...mt5,
      server: "??",
    });

    // No suggestions came back, so this is the unsupported branch rather than a
    // provisioning miss — the distinction the trader acts on is the same either way.
    expect(failure.kind).toBe("serverUnsupported");
    expect(failure.message).toContain("Server: ??");
  });

  test("an account the broker will not admit keeps the provider's reason", () => {
    const failure = describeBrokerFailure(
      "ERR_OTP_REQUIRED: this account has two-factor authentication switched on.",
      { ...mt5, server: "RoboForex-Pro" },
    );

    expect(failure.kind).toBe("accountConnectionFailed");
    // Suppressing this would hide the one thing the trader has to go and change.
    expect(failure.message).toContain("two-factor authentication");
  });

  test("our own service being unreachable is not presented as the trader's fault", () => {
    const failure = describeBrokerFailure(
      "Connecting a trading account needs Supabase configured.",
      {
        ...mt5,
        server: "RoboForex-Pro",
      },
    );

    expect(failure.kind).toBe("connectorUnavailable");
    expect(failure.retryable).toBe(true);
    expect(failure.message).toContain("on our side");
    expect(failure.message).not.toContain("Server:");
  });
});

describe("the RoboForex-ECN failure, the second one production hit", () => {
  // A server the provider *does* hold, on a demo account. Server resolution succeeded;
  // the provider then refused on its own billing and quoted our account id back.
  const raw =
    "To allow high reliability please top up your account. (e0b37b7d97074c0bb682363fc169a842)";
  const failure = describeBrokerFailure(raw, { ...mt5, server: "RoboForex-ECN" });

  test("is recognised as a limit on our account, not the trader's", () => {
    expect(failure.kind).toBe("providerLimitReached");
    expect(failure.retryable).toBe(false);
  });

  test("never tells the trader to top anything up", () => {
    // The whole reason this class exists. Acting on the provider's sentence would cost
    // a trader money and fix nothing.
    expect(failure.message).not.toContain("please top up");
    expect(failure.message).not.toContain("high reliability");
    expect(failure.message).toContain("nothing for you to pay");
  });

  test("does not implicate the account, password or server", () => {
    expect(failure.message).toContain("are all fine");
    expect(failure.message).not.toContain("Server:");
  });

  test("keeps the provider's sentence for telemetry, id stripped", () => {
    expect(failure.providerMessage).toBe("To allow high reliability please top up your account.");
    expect(failure.message).not.toContain("e0b37b7d");
  });

  test("does not swallow a broker complaining about the trader's own balance", () => {
    const brokerSide = describeBrokerFailure("Your trading account has insufficient funds.", mt5);
    expect(brokerSide.kind).not.toBe("providerLimitReached");
  });

  test("sends an MT5 trader to the connector instead of telling them to wait", () => {
    // The regression this protects against is a stale reassurance, which is the kind that
    // survives review because every word of it is kind. "This one is ours to fix" was true
    // while the provider was the only road to MT5; once the connector shipped it became an
    // instruction to sit still in front of a working alternative.
    expect(failure.message).toContain("connector");
    expect(failure.message).toContain("Disconnect this account");
    expect(failure.message).not.toContain("ours to fix");
  });

  test("still tells an MT4 trader to wait, because MT4 has nowhere else to go", () => {
    // The other half of the same property: the connector is MT5-only, so offering it to an
    // MT4 trader would be a dead end dressed up as a fix.
    const mt4 = describeBrokerFailure(raw, { platform: "mt4", server: "RoboForex-ECN" });

    expect(mt4.message).toContain("ours to fix");
    expect(mt4.message).not.toContain("connector");
    expect(mt4.message).toContain("nothing for you to pay");
  });
});

describe("the messages the broker function itself sends", () => {
  /*
   * These are the `explained` table in supabase/functions/broker/metaapi.ts, copied
   * verbatim. Every one of them was unreachable until that function stopped reading the
   * machine code from the error body's `id` — an integer class id — instead of `details`,
   * so deploying that correction changes which sentences arrive here for the first time.
   *
   * They are asserted because a message landing in the wrong class sends a trader to fix
   * the thing that was not broken: "check the server name" for a password the broker
   * refused, or "this server is not supported" for a timezone the provider could not
   * detect. The timezone entry used to say "provisioning profile", which this classifier
   * matches before it looks for a timezone, and that is exactly how it went wrong.
   *
   * E_SRV_NOT_FOUND is absent from the table on purpose: its raw sentence carries the
   * provider's suggested server list, so the function passes it through for the parser
   * above to read rather than replacing it.
   */
  const translated: readonly (readonly [string, string, BrokerFailureKind])[] = [
    [
      "E_AUTH",
      "The broker rejected that login and password. If you are using your investor (read-only) password, check it has not been reset — changing the master password clears it.",
      "authRejected",
    ],
    [
      "E_SERVER_TIMEZONE",
      "This broker's server timezone could not be determined, so the connection could not be completed.",
      "accountConnectionFailed",
    ],
    [
      "ERR_OTP_REQUIRED",
      "This account has two-factor authentication switched on, which a connection like this cannot answer. A separate investor password without 2FA is the usual way round it.",
      "accountConnectionFailed",
    ],
    [
      "E_PASSWORD_CHANGE_REQUIRED",
      "The broker is demanding a password change before it will allow a login. Sign in with MetaTrader once, set a new password, then reconnect.",
      "accountConnectionFailed",
    ],
    [
      "E_TRADING_ACCOUNT_DISABLED",
      "The broker reports this account as disabled, so there is nothing to connect to.",
      "accountConnectionFailed",
    ],
  ];

  for (const [code, message, expected] of translated) {
    test(`${code} lands in ${expected}`, () => {
      const failure = describeBrokerFailure(message, { ...mt5, server: "RoboForex-Pro" });
      expect(failure.kind).toBe(expected);
      // None of these are about the server, so none may cast it as the problem.
      expect(failure.message).not.toContain("not supported yet");
    });
  }

  test("none of them put our provider's name or vocabulary in front of a trader", () => {
    for (const [, message] of translated) {
      const shown = describeBrokerFailure(message, mt5).message.toLowerCase();
      expect(shown).not.toContain("metaapi");
      expect(shown).not.toContain("provisioning profile");
    }
  });
});

describe("behaviour that already worked and must keep working", () => {
  test("a brand new MT5 account still reads as still-starting, and still retryable", () => {
    const existing =
      "Your broker's settings are still being detected. This takes about a minute the first time anyone connects to this server — press Connect again shortly.";
    const failure = describeBrokerFailure(existing, { ...mt5, server: "RoboForex-Pro" });

    expect(failure.kind).toBe("stillStarting");
    expect(failure.retryable).toBe(true);
    // Verbatim. This message is already correct and is the normal first outcome.
    expect(failure.message).toBe(existing);
  });

  test("the MT4 refusal is passed through unchanged", () => {
    const existing =
      "MetaTrader 4 accounts cannot be connected yet. MetaTrader 5 is supported today.";
    const failure = describeBrokerFailure(existing, {
      platform: "mt4",
      server: "RoboForex-DemoPro",
    });

    expect(failure.kind).toBe("platformUnsupported");
    expect(failure.retryable).toBe(false);
    expect(failure.message).toBe(existing);
  });
});

describe("what never reaches a trader", () => {
  test("account uuids are scrubbed", () => {
    const failure = describeBrokerFailure(
      "Account 3b89e0f2-1c4d-4a7b-9e21-8f5a6c3d2b10 is disabled by the broker.",
      mt5,
    );

    expect(failure.message).not.toContain("3b89e0f2");
    expect(failure.providerMessage).not.toContain("3b89e0f2");
    expect(failure.providerMessage).toBe("Account is disabled by the broker.");
  });

  test("truncated ids in parentheses are scrubbed", () => {
    const failure = describeBrokerFailure("Could not read account (3b89e...).", mt5);
    expect(failure.message).not.toContain("3b89e");
  });

  test("transaction ids are scrubbed", () => {
    const failure = describeBrokerFailure(
      "Request 0123456789abcdef0123456789abcdef failed at the provider.",
      mt5,
    );
    expect(failure.message).not.toContain("0123456789abcdef");
  });

  /**
   * The scrubber is tested directly as well as through the classifier, because the leak
   * that reached production did not come through the classifier at all. A *sync* failure
   * is written to `broker_connections.last_error` and drawn from the row, so
   * `describeBrokerFailure` never sees it; `toBrokerConnection` calls this function
   * instead. Both ids below are the ones a card on /accounts actually displayed.
   *
   * The clause between them is paraphrased — what is pinned here is that neither id
   * survives and that removing them leaves a readable sentence, not the provider's
   * wording, which is theirs to change.
   */
  const productionLeak =
    "It seems like the account 5d53f294-24da-4618-bd53-2c9b9142f7cd is not connected to broker yet, please retry in a few minutes. (f691bd5df8384874a7367d9364e26cbd)";

  test("the ids production leaked do not survive the scrubber", () => {
    const cleaned = scrubProviderIds(productionLeak);

    expect(cleaned).not.toContain("5d53f294");
    expect(cleaned).not.toContain("f691bd5d");
  });

  test("removing an id does not leave a hole where it was", () => {
    const cleaned = scrubProviderIds(productionLeak);

    // A gap-toothed sentence reads as a bug of its own, so the seams are pinned too: no
    // double space where the uuid was, and no bare "()" where the transaction id was.
    expect(cleaned).toBe(
      "It seems like the account is not connected to broker yet, please retry in a few minutes.",
    );
  });

  test("text with nothing to hide is returned as it came", () => {
    const clean = "The broker rejected the password for account 67208100.";
    expect(scrubProviderIds(clean)).toBe(clean);
  });
});

describe("parsing the provider's suggestion list", () => {
  test("prose is not offered as a server name", () => {
    const failure = describeBrokerFailure(
      ".dat file for server Foo-Bar not found. Suggested server names: none available at this time.",
      mt5,
    );

    expect(failure.suggestedServers).toEqual([]);
    expect(failure.kind).toBe("serverUnsupported");
  });

  test("server names containing dots survive", () => {
    const failure = describeBrokerFailure(
      ".dat file for server Foo-Bar not found. Suggested server names: Broker.Live.01, Broker.Demo.01.",
      mt5,
    );

    expect(failure.suggestedServers).toEqual(["Broker.Live.01", "Broker.Demo.01"]);
  });

  test("duplicates are collapsed", () => {
    const failure = describeBrokerFailure(
      ".dat file for server Foo-Bar not found. Suggested server names: A-One, A-One, B-Two.",
      mt5,
    );

    expect(failure.suggestedServers).toEqual(["A-One", "B-Two"]);
  });

  test("the failed server is read out of the message when the form did not supply it", () => {
    const failure = describeBrokerFailure(ROBOFOREX_PRODUCTION_ERROR, mt5);
    expect(failure.server).toBe("RoboForex-DemoPro");
  });

  test("no server anywhere means no server line", () => {
    const failure = describeBrokerFailure("Something unexpected happened.", mt5);
    expect(failure.server).toBeNull();
    expect(failure.message).not.toContain("Server:");
  });
});

describe("BrokerConnectError", () => {
  test("carries the classification alongside the sentence to show", () => {
    const error = asBrokerConnectError(new Error(ROBOFOREX_PRODUCTION_ERROR), {
      ...mt5,
      server: "RoboForex-DemoPro",
    });

    expect(error).toBeInstanceOf(BrokerConnectError);
    expect(error).toBeInstanceOf(Error);
    expect(error.name).toBe("BrokerConnectError");
    expect(error.kind).toBe("provisioningProfileMissing");
    expect(error.server).toBe("RoboForex-DemoPro");
    expect(error.suggestedServers).toEqual(["RoboForex-Pro", "RoboForex-ECN"]);
    // `toast.error(error.message)` alone has to be enough.
    expect(error.message).toContain("• RoboForex-Pro");
  });

  test("does not reclassify something already classified", () => {
    const first = asBrokerConnectError(new Error(ROBOFOREX_PRODUCTION_ERROR), {
      ...mt5,
      server: "RoboForex-DemoPro",
    });
    expect(asBrokerConnectError(first)).toBe(first);
  });

  test("survives a thrown non-Error", () => {
    const error = asBrokerConnectError("something fell over", mt5);
    expect(error.kind).toBe("unknown");
    expect(error.message).toContain("something fell over");
  });
});

describe("summariseStoredFailure — the third production billing message", () => {
  /*
   * The one on the card, and a worse refusal than the two above: not "to allow high
   * reliability" — which is why `reliability` was set to "regular" in the first place — but
   * a refusal to deploy the account at all.
   *
   *   "To allow trading account deployment please top up your account.
   *    (914b9db11bba4d31bb6d2ca134c20ef0)"
   *
   * `describeBrokerFailure` had classified sentences like this correctly since it was
   * written. It was never asked. A *stored* failure reached the screen through the row
   * mapper, which knew to strip the id and did — the card showed no uuid — and then printed
   * "please top up your account" under a NEEDS ATTENTION pill, on a demo account whose
   * number, password and server were all fine.
   */
  const raw =
    "To allow trading account deployment please top up your account. (914b9db11bba4d31bb6d2ca134c20ef0)";

  test("does not tell the trader to top up their own account", () => {
    const line = summariseStoredFailure(raw, "mt5");

    expect(line).not.toContain("top up your account");
    expect(line).toContain("not yours");
    expect(line).toContain("nothing for you to pay");
  });

  test("strips the transaction id, which is bare undashed hex", () => {
    // The id in this one is 32 hex characters with no dashes, so the uuid pattern alone
    // would have missed it. It is the id that was on the toast.
    expect(summariseStoredFailure(raw, "mt5")).not.toContain("914b9db1");
  });

  test("is one line, because the card renders it in a <p> with no whitespace-pre-line", () => {
    // The reason this is not `describeBrokerFailure(...).message`. That is three paragraphs
    // joined by blank lines, and on this surface they collapse into a run-on sentence.
    expect(summariseStoredFailure(raw, "mt5")).not.toContain("\n");
  });

  test("names the terminal the connection is actually for", () => {
    expect(summariseStoredFailure(raw, "mt4")).toContain("MetaTrader 4");
    expect(summariseStoredFailure(raw, "ctrader")).toContain("cTrader");
    // A row with no platform to hand still has to read as a sentence.
    expect(summariseStoredFailure(raw)).toContain("MetaTrader 5");
  });

  test("offers the connector on the card too, and only for MT5", () => {
    // The card is the surface the trader is actually looking at when this fires — the one
    // that showed a NEEDS ATTENTION pill and no way forward — so the recovery has to be on
    // this line and not only in the fuller message behind it.
    expect(summariseStoredFailure(raw, "mt5")).toContain("disconnect this account");
    expect(summariseStoredFailure(raw, "mt4")).not.toContain("connector");
    expect(summariseStoredFailure(raw, "ctrader")).not.toContain("connector");
  });

  test("agrees with describeBrokerFailure about the same sentence", () => {
    // The property that keeps the two boundaries from drifting: one classifier, one
    // verdict, whichever path the text arrived on.
    expect(describeBrokerFailure(raw, mt5).kind).toBe("providerLimitReached");
  });

  test("also covers the earlier high-reliability wording", () => {
    const earlier = summariseStoredFailure(
      "To allow high reliability please top up your account. (e0b37b7d97074c0bb682363fc169a842)",
      "mt5",
    );
    expect(earlier).not.toContain("please top up");
    expect(earlier).not.toContain("high reliability");
  });
});

describe("summariseStoredFailure — everything it must leave alone", () => {
  test("an empty column stays empty", () => {
    // Load-bearing. The card draws its warning box on this string being falsy, so a
    // healthy connection acquiring a sentence here would grow a warning out of nothing.
    expect(summariseStoredFailure("", "mt5")).toBe("");
    expect(summariseStoredFailure("   ", "mt5")).toBe("");
  });

  test("keeps the provider's wording for every other class", () => {
    // The default, and it has to be: the provider's sentence is the only part that says
    // what actually went wrong. `providerLimitReached` is the exception, not the rule.
    const line = summariseStoredFailure("The broker rejected that login and password.", "mt5");
    expect(line).toBe("The broker rejected that login and password.");
  });

  test("still strips ids from a class whose wording it keeps", () => {
    const line = summariseStoredFailure(
      "It seems like the account 5d53f294-24da-4618-bd53-2c9b9142f7cd is not connected to broker yet, please retry. (f691bd5df8384874a7367d9364e26cbd)",
      "mt5",
    );

    expect(line).toBe("It seems like the account is not connected to broker yet, please retry.");
  });

  test("does not mistake a broker complaining about the trader's own balance", () => {
    // The narrowness that makes this safe. "Insufficient funds" is the trader's problem
    // and replacing it with "nothing for you to pay" would be a lie.
    const line = summariseStoredFailure("Your trading account has insufficient funds.", "mt5");
    expect(line).toBe("Your trading account has insufficient funds.");
  });
});
