r"""Local settings, and the one secret this program keeps.

TWO KINDS OF STATE, SEPARATED ON PURPOSE
:class:`Settings` is endpoint and cadence. It is not secret: it can be logged,
printed, or pasted into a support ticket. :class:`DeviceRegistration` holds the
device token -- a long-lived bearer credential for one trader's account -- and is
none of those things. They are separate types so that "safe to log" is a property
of the type rather than a habit of whoever wrote the last log line.

CADENCE IS DECIDED HERE, NOT BY THE SERVER
Every interval below comes from this file or the trader's own command line. The
server is never asked how often to sync and could not answer if it were -- see
the invariant at the top of ``client.py``.

THE CREDENTIAL THAT DOES NOT EXIST
There is no MT5 login, master password or investor password in this module, and
no setting that could carry one. The connector calls ``initialize()`` with no
arguments and attaches to the terminal session the trader authenticated
themselves (see ``mt5_readonly.py``), so there is no password to store, encrypt
or transmit. The trader's master password must never reach FortaFlow's servers.
Do not add a field for it: no code path has anywhere to send it, and inventing
storage for a secret nobody needs is exactly how that stops being true.

WHERE THE TOKEN LIVES, AND WHY NOT HERE
``%LOCALAPPDATA%\FortaFlow\connector\device.json`` -- per-user, and outside the
source tree. Never beside the code: a token in the working tree is a token in
somebody's next ``git add -A``, and traders copy program folders around.

HOW IT AVOIDS BEING LOGGED
:class:`DeviceRegistration` overrides ``__repr__`` and ``__str__`` to redact the
token, so ``logging.info("%s", registration)``, an f-string, or a ``%r`` in a
traceback frame render the placeholder instead of the credential. No error raised
in this module includes the token value, and the parsed JSON body is never passed
to a logger. Keep both true when editing.
"""

from __future__ import annotations

import json
import logging
import os
import subprocess
import sys
from dataclasses import dataclass
from pathlib import Path

LOGGER = logging.getLogger(__name__)

#: FortaFlow's public API origin. Public by design -- the same URL the web app
#: ships to browsers. Overridable so a trader can be pointed at a test project.
DEFAULT_API_URL = "https://mviixxdgkwjbkqnsozkr.supabase.co"

DEFAULT_SYNC_SECONDS = 60
DEFAULT_HEARTBEAT_SECONDS = 60
DEFAULT_HISTORY_DAYS = 30

#: What stands in for the token anywhere it would otherwise be rendered.
REDACTED = "***redacted***"

STATE_FILENAME = "device.json"


class ConfigError(RuntimeError):
    """Configuration is missing or unusable. Messages name paths, never secrets."""


@dataclass(frozen=True)
class Settings:
    """Non-secret runtime settings. Safe to log in full."""

    api_url: str = DEFAULT_API_URL
    sync_seconds: int = DEFAULT_SYNC_SECONDS
    heartbeat_seconds: int = DEFAULT_HEARTBEAT_SECONDS
    history_days: int = DEFAULT_HISTORY_DAYS
    platform: str = "mt5"
    device_label: str = ""


@dataclass(frozen=True, repr=False)
class DeviceRegistration:
    """The device token and what pairing said it is allowed to sync.

    ``expected_login`` / ``expected_server`` are identifiers, not secrets, and are
    what the adapter's ``verify()`` fails closed against.
    """

    device_token: str
    connection_id: str
    expected_login: int | None = None
    expected_server: str | None = None

    def __repr__(self) -> str:
        return (
            f"DeviceRegistration(device_token={REDACTED!r}, "
            f"connection_id={self.connection_id!r}, "
            f"expected_login={self.expected_login!r}, "
            f"expected_server={self.expected_server!r})"
        )

    __str__ = __repr__


def config_dir(env: dict[str, str] | None = None) -> Path:
    """The per-user directory holding ``device.json``.

    ``FORTAFLOW_CONFIG_DIR`` overrides it, which is how the tests stay off a real
    Windows profile.
    """
    source = os.environ if env is None else env
    override = source.get("FORTAFLOW_CONFIG_DIR")
    if override:
        return Path(override)
    local_appdata = source.get("LOCALAPPDATA")
    if local_appdata:
        return Path(local_appdata) / "FortaFlow" / "connector"
    return Path.home() / ".fortaflow" / "connector"


def state_path(env: dict[str, str] | None = None) -> Path:
    return config_dir(env) / STATE_FILENAME


def load_settings(
    env: dict[str, str] | None = None,
    *,
    api_url: str | None = None,
    device_label: str | None = None,
) -> Settings:
    """Settings from explicit arguments, then environment, then defaults."""
    source = os.environ if env is None else env
    resolved = api_url or source.get("FORTAFLOW_API_URL") or DEFAULT_API_URL
    label = device_label or source.get("COMPUTERNAME") or "windows-pc"
    return Settings(
        api_url=resolved.rstrip("/"),
        sync_seconds=_positive_int(source.get("FORTAFLOW_SYNC_SECONDS"), DEFAULT_SYNC_SECONDS),
        heartbeat_seconds=_positive_int(
            source.get("FORTAFLOW_HEARTBEAT_SECONDS"), DEFAULT_HEARTBEAT_SECONDS
        ),
        history_days=_positive_int(source.get("FORTAFLOW_HISTORY_DAYS"), DEFAULT_HISTORY_DAYS),
        device_label=label,
    )


def _positive_int(raw: str | None, fallback: int) -> int:
    """A positive int, or the fallback. A junk interval must not stop a sync."""
    try:
        value = int(str(raw))
    except (TypeError, ValueError):
        return fallback
    return value if value > 0 else fallback
