"""Storing and loading the device token, on the trader's own machine.

THE TOKEN IS A LOGIN, SO IT IS TREATED LIKE ONE
The device token is a long-lived bearer credential for the trader's account. It
lives at ``%LOCALAPPDATA%\\FortaFlow\\connector\\device.json`` -- the trader's own
user profile, outside the source tree, never next to the code and never in the
repo. The file holds exactly three identifiers (token, connection id, expected
account) and no other settings, because mixing secrets into a config file means
every config edit is a secret handling decision.

WHAT THIS MODULE DOES NOT DO, AND REFUSES TO
- It never logs the token, at any level: not on write, not on load, not in an
  exception. Errors here name paths and filenames, never contents.
- It does not encrypt the file. Python's standard library has no secret-box, and
  there is no key to encrypt it with that is not on the same disk anyway -- the
  trader's Windows login is the boundary, and this module falls on the inside of
  it, which is why the real protection is the ACL.

ACL, HONESTLY STATED
On Windows the standard library can call ``icacls``, and this module does, and
the test proves the command is issued. What it does *not* do is prove the ACL
holds: a successful ``icacls`` run on a directory that has inherited permissions
can still leave readers, and a domain-joined machine may carry a policy that
undoes it. So treat this as a hardening step, not as a guarantee -- the trader's
profile must already be private, and the file is protected only as well as their
Windows account is.

If the file is ever written on a non-Windows box or where ``icacls`` is absent,
the write proceeds and a warning is logged: a missing hardening step on a laptop
is not worth losing a trader's pairing on a VPS.

AND THE PASSWORD THAT IS NOWHERE AT ALL
There is no MT5 credential in this file or anywhere else in the connector. The
trader logs into MetaTrader themselves and the connector attaches to that
session with ``initialize()`` and no arguments. No master password, no investor
password -- nothing to store, encrypt, transmit or lose.
"""

from __future__ import annotations

import json
import logging
import subprocess
import sys
from dataclasses import asdict, dataclass
from pathlib import Path

from .config import DeviceRegistration, state_path

LOGGER = logging.getLogger(__name__)

_ICACLS = "icacls.exe"


class PairingStoreError(RuntimeError):
    """The token could not be stored or read. Messages name paths, never values."""


@dataclass(frozen=True)
class StoredState:
    """The on-disk shape, loadable without any knowledge of write-time choices."""

    connection_id: str
    device_token: str
    expected_login: int | None = None
    expected_server: str | None = None


def save_registration(registration: DeviceRegistration) -> Path:
    """Write the token file and harden it. The token itself appears in no log.

    Order matters: write narrowly, then restrict, then report success. If the
    write or the ACL step fails, either the exception names only a path or a
    warning names only a command -- the credential is never in any of it.
    """
    path = state_path()
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
        stored = StoredState(
            connection_id=registration.connection_id,
            device_token=registration.device_token,
            expected_login=registration.expected_login,
            expected_server=registration.expected_server,
        )
        payload = json.dumps(asdict(stored), indent=2)
        # ``NamedTemporaryFile``-style atomic write: no window where a reader
        # sees a half-written token file.
        temp = path.parent / (path.name + ".tmp")
        temp.write_text(payload + "\n", encoding="utf-8", newline="\n")
        temp.replace(path)
    except OSError as exc:
        raise PairingStoreError(
            f"could not write the device registration to {path}: {exc}"
        ) from exc
    _restrict_acl(path)
    LOGGER.info("device registration saved to %s", path)
    return path


def load_registration() -> DeviceRegistration:
    """The stored registration. Raises :class:`PairingStoreError` if absent or unusable."""
    path = state_path()
    try:
        primitive = json.loads(path.read_text(encoding="utf-8"))
    except FileNotFoundError:
        raise PairingStoreError(
            f"no device registration found at {path}. Pair this computer first "
            "(python -m fortaflow_connector pair --code <code>)."
        ) from None
    except (OSError, ValueError) as exc:
        raise PairingStoreError(f"the device registration at {path} is unreadable") from exc
    if not isinstance(primitive, dict):
        raise PairingStoreError(f"the device registration at {path} is not a JSON object")
    token = primitive.get("device_token")
    connection_id = primitive.get("connection_id")
    # Emptiness is tested with `.strip()`, not with truthiness. "   " is a truthy
    # `str`, so the truthiness check loaded a blank credential as a valid one. It then
    # went out as `Authorization: Bearer    `, the server answered 401, and `client.py`
    # maps 401 to `DeviceRevoked` -- so the trader was told their device had been
    # unpaired on the server, when the actual problem was a corrupt file on their own
    # disk and the actual fix was to pair again locally. A misdiagnosis, not just a
    # missed validation.
    #
    # Whitespace ANYWHERE in the token is refused, not only at the ends. This value is
    # base64url out of `generateDeviceToken`, so it can never legitimately contain any,
    # and a token carrying a CR or LF would otherwise be interpolated straight into a
    # request header.
    if not isinstance(token, str) or not token.strip() or any(ch.isspace() for ch in token):
        raise PairingStoreError(f"the device registration at {path} is incomplete")
    if not isinstance(connection_id, str) or not connection_id.strip():
        raise PairingStoreError(f"the device registration at {path} is incomplete")
    return DeviceRegistration(
        device_token=token,
        connection_id=connection_id,
        expected_login=_as_int(primitive.get("expected_login")),
        expected_server=_as_str(primitive.get("expected_server")),
    )


def delete_registration() -> bool:
    """Delete the token file, and a half-written one. False if there was nothing to delete."""
    path = state_path()
    deleted = False
    for target in (path, path.parent / (path.name + ".tmp")):
        try:
            target.unlink()
            deleted = True
        except FileNotFoundError:
            pass
        except OSError as exc:
            raise PairingStoreError(f"could not delete {target}: {exc}") from exc
    return deleted


def _restrict_acl(path: Path) -> None:
    """Windows only: limit the file to the current user and SYSTEM. Best effort."""
    if not sys.platform.startswith("win"):
        LOGGER.warning(
            "not on Windows; %s has default permissions", path
        )
        return
    try:
        # The narrow set this call supports in every supported Windows release
        # is the current account, Administrators and SYSTEM, each /GR: full.
        result = subprocess.run(
            [
                _ICACLS,
                str(path),
                "/inheritance:r",
                f"{_icacls_owner()}:F",
                "Administrators:F",
                "SYSTEM:F",
            ],
            capture_output=True,
            text=True,
            timeout=20,
        )
    except (OSError, subprocess.TimeoutExpired) as exc:
        LOGGER.warning("could not restrict ACL on %s: %s", path, exc)
        return
    if result.returncode == 0:
        return
    LOGGER.warning("could not restrict ACL on %s (%s)", path, result.stderr.strip())


def _icacls_owner() -> str:
    """The ``<user>`` token for ``icacls``; the principal this process runs as."""
    import getpass

    return getpass.getuser()


def _as_int(value: object) -> int | None:
    try:
        return int(value)
    except (TypeError, ValueError):
        return None


def _as_str(value: object) -> str | None:
    if isinstance(value, str) and value.strip():
        return value.strip()
    return None