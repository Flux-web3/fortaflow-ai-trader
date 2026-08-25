"""The platform seam. MT5 is one implementation of it, not the core.

FortaFlow supports more than one MetaTrader generation, and the decision on
record is that platform-specific code sits *underneath* a shared interface --
"do not make MT5-specific code the core of FortaFlow".

So the connector's loop (``service.py``), its transport (``client.py``) and its
configuration know nothing about MetaTrader. They know about this file. MT5 is
``adapters/mt5.py``, reading through the read-only allowlist wrapper. MT4 will
arrive as a sibling: a read-only MQL4 Expert Advisor writing the same wire shape,
because the ``MetaTrader5`` Python package has no MT4 support at all. That
adapter is not implemented here and must not be stubbed out as if it were --
an unimplemented platform should fail to register, not fail at 3am.

What an adapter owes the caller
-------------------------------
Mechanical translation and nothing else: ``snake_case`` -> ``camelCase`` field
names, integer enums widened to MetaQuotes names, epoch times to ISO-8601 UTC,
tickets to strings. No normalisation, no derived values, no schema opinions --
those live server-side, on purpose.

What an adapter must never do
-----------------------------
Write anything. An adapter reaches the terminal only through
``fortaflow_connector.mt5_readonly`` (or, for MT4, through a file the EA wrote),
and ``connector/tests/test_readonly.py`` fails the build if it reaches further.
"""

from __future__ import annotations

from abc import ABC, abstractmethod
from dataclasses import dataclass, field
from datetime import datetime
from typing import Any


class AdapterError(RuntimeError):
    """Base class for adapter failures the service loop knows how to report."""


class TerminalUnavailable(AdapterError):
    """The platform terminal is not running, or refused to attach.

    Expected and routine: the trader closed MT5, or their PC woke from sleep
    before the terminal restarted. The service reports ``terminalOnline: false``
    on its next heartbeat and keeps heartbeating. It is not a fatal condition.
    """


class AccountMismatch(AdapterError):
    """The attached terminal is not the account this device was paired to.

    Fatal for the sync, deliberately. The connector refuses rather than syncing
    whatever it found: the alternative to failing is matching everything, which
    hands one trader another trader's account data. Never downgrade this to a
    warning.
    """


@dataclass(frozen=True)
class TerminalIdentity:
    """What the connector can say about the terminal it attached to.

    ``login`` is the MT account number, read from ``account_info().login``. It is
    an identifier, not a secret, and it is the value compared against the
    ``expectedLogin`` returned at pairing.
    """

    online: bool
    build: int | None = None
    name: str | None = None
    company: str | None = None
    login: int | None = None
    server: str | None = None


@dataclass(frozen=True)
class SyncBatch:
    """One window of read data, already in wire shape.

    ``account`` is a single object; the three collections are lists of objects.
    Keys are ``camelCase`` and enum fields hold MetaQuotes names, because that is
    what the server's existing mappers consume.
    """

    account: dict[str, Any]
    positions: list[dict[str, Any]] = field(default_factory=list)
    orders: list[dict[str, Any]] = field(default_factory=list)
    deals: list[dict[str, Any]] = field(default_factory=list)
    #: Non-fatal data-availability notes, e.g. an enum integer with no known
    #: name. Surfaced in logs so a gap is visible rather than silent.
    notes: list[str] = field(default_factory=list)


class PlatformAdapter(ABC):
    """One trading platform, read-only."""

    #: Wire value for the ``platform`` field. Must match what the server accepts.
    platform: str = ""

    @abstractmethod
    def attach(self) -> TerminalIdentity:
        """Connect to the local terminal and identify it.

        Raises :class:`TerminalUnavailable` if the terminal is not running.
        Implementations must not supply credentials -- see the credential model
        in ``README.md``.
        """

    @abstractmethod
    def verify(self, expected_login: int | None, expected_server: str | None) -> None:
        """Fail closed unless the attached account is the paired one.

        Raises :class:`AccountMismatch`. Implementations must treat an
        unreadable account as a mismatch, not as a pass.
        """

    @abstractmethod
    def read(self, window_from: datetime, window_to: datetime) -> SyncBatch:
        """Read account, positions, orders and history deals for a window."""

    @abstractmethod
    def detach(self) -> None:
        """Release the terminal connection. Must be safe to call twice."""
