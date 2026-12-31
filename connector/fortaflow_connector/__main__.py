"""``python -m fortaflow_connector`` -- the three commands a trader ever runs.

``pair`` once, ``run`` thereafter, ``unpair`` to leave. The commands and flags here are the ones
``connector/README.md`` documents; they are a published interface to somebody
following printed instructions in a Command Prompt, so renaming one is a
breaking change even though nothing imports it.

TWO THINGS THIS FILE IS CAREFUL ABOUT
1. The pairing code and the device token never reach the log, at any level. The
   code arrives on the command line, is passed straight to the client and is not
   echoed; the token is returned by ``pair``, handed to the store, and its
   containing dataclass redacts itself in ``repr``. Nothing here formats either
   one into a message.
2. Errors are addressed to a trader, not to us. Someone reading this is looking
   at a black window because their dashboard is stale -- so failures say what to
   do next, and stack traces are kept for ``--log-level debug``.
"""

from __future__ import annotations

import argparse
import logging
import sys

from . import __version__
from .adapters import SUPPORTED_PLATFORMS
from .client import ConnectorClient, ConnectorError, DeviceRevoked, PairingFailed
from .config import DeviceRegistration, load_settings, state_path
from .pairing import (
    PairingStoreError,
    delete_registration,
    load_registration,
    save_registration,
)
from .service import ConnectorService

LOGGER = logging.getLogger("fortaflow_connector")

EXIT_OK = 0
EXIT_ERROR = 1
EXIT_REVOKED = 2


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="python -m fortaflow_connector",
        description=(
            "Sync your MetaTrader account to FortaFlow. Read-only: this program "
            "cannot place, modify or close a trade, and never asks for your "
            "MetaTrader password."
        ),
    )
    parser.add_argument("--version", action="version", version=f"%(prog)s {__version__}")
    parser.add_argument(
        "--api-url",
        default=None,
        help="FortaFlow address. Defaults to the correct one; only change it if support asks.",
    )
    parser.add_argument(
        "--log-level",
        default="info",
        choices=("debug", "info", "warning", "error"),
        help="How much detail to print. Use 'debug' only while support is helping you.",
    )
    sub = parser.add_subparsers(dest="command", required=True)

    pair = sub.add_parser("pair", help="Link this computer to your FortaFlow account (once).")
    pair.add_argument(
        "--code",
        required=True,
        help="The one-time pairing code from Settings > Connections in the web app.",
    )
    pair.add_argument(
        "--label",
        default=None,
        help="A name for this computer in the web app. Defaults to the computer's name.",
    )
    pair.add_argument(
        "--platform",
        default="mt5",
        choices=SUPPORTED_PLATFORMS,
        help="Which terminal this computer runs.",
    )
    pair.add_argument(
        "--force",
        action="store_true",
        help="Replace an existing pairing on this computer.",
    )

    run = sub.add_parser("run", help="Sync continuously. Leave the window open.")
    run.add_argument(
        "--once",
        action="store_true",
        help="Do one heartbeat and one sync, then exit. Useful for checking pairing.",
    )

    sub.add_parser("unpair", help="Remove this computer's pairing and tell FortaFlow.")
    return parser


def main(argv: list[str] | None = None) -> int:
    args = build_parser().parse_args(argv)
    logging.basicConfig(
        level=getattr(logging, args.log_level.upper()),
        format="%(asctime)s %(levelname)-7s %(message)s",
        datefmt="%H:%M:%S",
    )
    settings = load_settings(api_url=args.api_url)
    client = ConnectorClient(settings.api_url, connector_version=__version__)
    if args.command == "pair":
        return _pair(args, settings, client)
    if args.command == "unpair":
        return _unpair(client)
    return _run(args, settings, client)


def _pair(args, settings, client: ConnectorClient) -> int:
    path = state_path()
    if path.exists() and not args.force:
        # Refusing beats overwriting: the stored token is this computer's only
        # copy, and replacing it silently would revoke a working pairing on a
        # mistyped command.
        print(
            f"This computer is already paired ({path}).\n"
            "If you meant to pair it again with a new code, add --force.",
            file=sys.stderr,
        )
        return EXIT_ERROR
    label = args.label or settings.device_label
    try:
        result = client.pair(args.code, label=label, platform=args.platform)
        registration = DeviceRegistration(
            device_token=result.device_token,
            connection_id=result.connection_id,
            expected_login=result.expected_login,
            expected_server=result.expected_server,
        )
        saved = save_registration(registration)
    except PairingFailed as exc:
        print(
            f"Pairing failed: {exc.message}\n"
            "Pairing codes are single-use and expire quickly. Generate a fresh "
            "code in Settings > Connections and try again.",
            file=sys.stderr,
        )
        return EXIT_ERROR
    except ConnectorError as exc:
        print(f"Pairing failed: {exc}", file=sys.stderr)
        return EXIT_ERROR
    except PairingStoreError as exc:
        print(f"Paired, but the token could not be saved: {exc}", file=sys.stderr)
        return EXIT_ERROR
    account = (
        f"account {result.expected_login}" if result.expected_login else "your account"
    )
    print(
        f"Paired this computer to {account}.\n"
        f"Saved to {saved}\n\n"
        "Now start syncing with:\n"
        "  python -m fortaflow_connector run"
    )
    return EXIT_OK


def _unpair(client: ConnectorClient) -> int:
    """Delete the local token first, then report it.

    In that order so FortaFlow is never told a pairing is gone while the file is still
    there. The token survives in memory for the one call that needs it.
    """
    retire = (
        "Open the connection's page in FortaFlow and click Retire next to this "
        "computer, unless you have already disconnected it there."
    )
    unreadable = False
    registration = None
    try:
        registration = load_registration()
    except PairingStoreError:
        unreadable = True
    try:
        deleted = delete_registration()
    except PairingStoreError as exc:
        print(f"This computer is still paired: {exc}", file=sys.stderr)
        return EXIT_ERROR
    if not deleted:
        print("This computer is not paired, so there is nothing to remove.")
        return EXIT_OK
    if unreadable or registration is None:
        print(
            "Removed the pairing from this computer. The file was damaged, so FortaFlow "
            f"could not be told.\n{retire}",
            file=sys.stderr,
        )
        return EXIT_ERROR
    try:
        client.unpair(registration.device_token)
    except DeviceRevoked:
        # FortaFlow has no record of this pairing any more. Nothing is left on either side.
        pass
    except ConnectorError as exc:
        print(
            "Removed the pairing from this computer, but FortaFlow could not be told: "
            f"{exc}\n{retire}",
            file=sys.stderr,
        )
        return EXIT_ERROR
    print(
        "This computer is no longer paired, and FortaFlow accepts nothing more from it.\n"
        "If the connector is still running in another window, close that window."
    )
    return EXIT_OK


def _run(args, settings, client: ConnectorClient) -> int:
    try:
        registration = load_registration()
    except PairingStoreError as exc:
        print(f"{exc}", file=sys.stderr)
        return EXIT_ERROR
    service = ConnectorService(settings, registration, client)
    if not args.once:
        return service.run_forever()
    try:
        outcome = service.run_once()
    except DeviceRevoked as exc:
        print(exc.message, file=sys.stderr)
        return EXIT_REVOKED
    except ConnectorError as exc:
        print(f"{exc}", file=sys.stderr)
        return EXIT_ERROR
    finally:
        service._detach_quietly()
    if not outcome.terminal_online:
        # Exit non-zero: --once exists to answer "did this work", and a run that
        # reached FortaFlow but read nothing did not answer it yes.
        print(
            "Reached FortaFlow, but MetaTrader is not available. Open MetaTrader "
            "5 and log in, then try again.",
            file=sys.stderr,
        )
        return EXIT_ERROR
    if not outcome.synced:
        print(outcome.detail or "Nothing was synced.", file=sys.stderr)
        return EXIT_ERROR
    print(
        f"Synced {outcome.positions} position(s), {outcome.orders} order(s), "
        f"{outcome.deals} deal(s)."
    )
    return EXIT_OK


if __name__ == "__main__":
    raise SystemExit(main())
