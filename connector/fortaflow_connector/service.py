"""The loop. It decides when to act, and nothing else decides for it.

WHY A TERMINAL-OFFLINE SYNC IS NOT A FAILURE
The trader closes MetaTrader, or their PC sleeps. The terminal goes away and
comes back on its own schedule. So this loop treats an absent terminal as a
*state to report*, not an error to escalate: it keeps heartbeating with
``terminalOnline: false``, and the web app renders "MT Terminal Offline" -- which
is a different message from "Offline", and the difference is the whole point.
A trader whose VPS died and a trader who closed MT5 need different instructions,
and only the connector can tell those two apart.

THE ONE FATAL CONDITION
A 401 means this device's token has been revoked, and it is the only failure that
stops the loop. Retrying it would hammer the endpoint forever with a credential
that will never work again. Everything else -- network down, server 500, terminal
missing, account mismatch -- is either retried with backoff or reported and
skipped.

BACKOFF, AND WHY IT IS JITTERED
Exponential with a cap, plus jitter. The jitter is not politeness: FortaFlow's
own outage is the event most likely to knock every connector offline at once, and
un-jittered backoff would then bring the whole fleet back in lockstep, at the
same second, repeatedly, for as long as the recovery takes.

WHAT DECIDES CADENCE
This file and :mod:`config`. The interval is never read from a response -- see
the invariant at the top of ``client.py``. A loop that took its cadence from the
server would be taking instructions from the server.
"""

from __future__ import annotations

import logging
import random
import time
import uuid
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone

from .adapters import (
    AccountMismatch,
    PlatformAdapter,
    TerminalUnavailable,
    load_adapter,
)
from .client import ConnectorClient, ConnectorError, DeviceRevoked
from .config import DeviceRegistration, Settings

LOGGER = logging.getLogger(__name__)

#: Backoff bounds, in seconds. The cap matters more than the base: a trader whose
#: internet is out for an hour should retry every few minutes, not every hour.
BACKOFF_BASE_SECONDS = 5.0
BACKOFF_CAP_SECONDS = 300.0


def backoff_delay(failures: int, *, rng: random.Random | None = None) -> float:
    """Exponential, capped, then jittered across the full interval.

    Full jitter rather than a small +/- band, because the goal is to *spread* a
    synchronised fleet, and a narrow band around a shared value stays
    synchronised.
    """
    picker = rng or random
    ceiling = min(BACKOFF_CAP_SECONDS, BACKOFF_BASE_SECONDS * (2 ** max(failures - 1, 0)))
    return picker.uniform(BACKOFF_BASE_SECONDS, max(ceiling, BACKOFF_BASE_SECONDS))


@dataclass
class SyncOutcome:
    """What one pass did, for logging and for ``--once``'s exit code."""

    heartbeat_ok: bool = False
    terminal_online: bool = False
    synced: bool = False
    run_id: str | None = None
    positions: int = 0
    orders: int = 0
    deals: int = 0
    detail: str = ""


class ConnectorService:
    """One paired device, syncing one MetaTrader account, until told to stop."""

    def __init__(
        self,
        settings: Settings,
        registration: DeviceRegistration,
        client: ConnectorClient,
        *,
        adapter: PlatformAdapter | None = None,
        sleeper=time.sleep,
        clock=lambda: datetime.now(timezone.utc),
        rng: random.Random | None = None,
    ) -> None:
        self.settings = settings
        self.registration = registration
        self.client = client
        # Injected in tests; resolved lazily in production so that importing this
        # module never imports the terminal bindings.
        self._adapter = adapter
        self._sleep = sleeper
        self._now = clock
        self._rng = rng or random.Random()
        self._failures = 0

    @property
    def adapter(self) -> PlatformAdapter:
        if self._adapter is None:
            self._adapter = load_adapter(self.settings.platform)
        return self._adapter

    def run_forever(self) -> int:
        """Sync until revoked or interrupted. Returns a process exit code."""
        LOGGER.info(
            "connector started: platform=%s every %ss, heartbeat every %ss, %s",
            self.settings.platform,
            self.settings.sync_seconds,
            self.settings.heartbeat_seconds,
            self.settings.api_url,
        )
        try:
            while True:
                try:
                    self.run_once()
                    self._failures = 0
                    self._sleep(self.settings.sync_seconds)
                except DeviceRevoked as exc:
                    LOGGER.error("%s", exc.message)
                    return 2
                except ConnectorError as exc:
                    if not exc.retryable:
                        LOGGER.error("stopping: %s", exc)
                        return 1
                    self._failures += 1
                    delay = backoff_delay(self._failures, rng=self._rng)
                    LOGGER.warning(
                        "%s -- retrying in %.0fs (attempt %d)", exc, delay, self._failures
                    )
                    self._sleep(delay)
        except KeyboardInterrupt:
            LOGGER.info("stopped by the user; your trading is unaffected")
            return 0
        finally:
            self._detach_quietly()

    def run_once(self) -> SyncOutcome:
        """Heartbeat, then sync if the terminal is available.

        Order is deliberate. The heartbeat goes first so that a terminal problem
        is still *reported* -- if syncing came first, a trader with MT5 closed
        would look identical to a trader whose PC is off.
        """
        outcome = SyncOutcome()
        identity = None
        try:
            identity = self.adapter.attach()
            outcome.terminal_online = bool(identity.online)
        except TerminalUnavailable as exc:
            outcome.detail = str(exc)
            LOGGER.info("MetaTrader is not available right now: %s", exc)

        outcome.heartbeat_ok = self.client.heartbeat(
            self.registration.device_token,
            terminal_online=outcome.terminal_online,
            terminal={
                "build": getattr(identity, "build", None),
                "name": getattr(identity, "name", None),
                "company": getattr(identity, "company", None),
            }
            if identity
            else {},
            mt={
                "login": getattr(identity, "login", None),
                "server": getattr(identity, "server", None),
            }
            if identity
            else {},
        )
        if not outcome.terminal_online:
            return outcome

        try:
            self.adapter.verify(
                self.registration.expected_login, self.registration.expected_server
            )
        except AccountMismatch as exc:
            # Not retried and not fatal to the process: retrying cannot fix it,
            # and the trader may simply be logged into their other account. The
            # heartbeat above already reported the login FortaFlow can show them.
            outcome.detail = str(exc)
            LOGGER.error("not syncing: %s", exc)
            self._detach_quietly()
            return outcome

        return self._sync(outcome)

    def _sync(self, outcome: SyncOutcome) -> SyncOutcome:
        window_to = self._now()
        window_from = window_to - timedelta(days=self.settings.history_days)
        batch = self.adapter.read(window_from, window_to)
        for note in batch.notes:
            LOGGER.warning("data note: %s", note)

        # Generated here, not server-side: the run id has to exist before the
        # first request so that a retry after a timeout is recognisably the same
        # run rather than a second one.
        run_id = str(uuid.uuid4())
        receipt = self.client.ingest(
            self.registration.device_token,
            run_id=run_id,
            window_from=window_from.isoformat().replace("+00:00", "Z"),
            window_to=window_to.isoformat().replace("+00:00", "Z"),
            final=True,
            account=batch.account,
            positions=batch.positions,
            orders=batch.orders,
            deals=batch.deals,
        )
        outcome.synced = True
        # The locally minted id, not `receipt.run_id`. The run id is this process's own
        # correlation handle -- it is what a trader's support ticket quotes and what
        # ties the chunks of one run together in `provider_sync_jobs.payload` -- so a
        # value coming back over the wire must not be able to rename it. `client.py`
        # already discards the server's echo; this is the assignment that would have
        # let it through, and the two together mean no response field reaches connector
        # state by any path.
        outcome.run_id = run_id
        outcome.positions = len(batch.positions)
        outcome.orders = len(batch.orders)
        outcome.deals = len(batch.deals)
        LOGGER.info(
            "synced %d position(s), %d order(s), %d deal(s) [run %s]",
            outcome.positions,
            outcome.orders,
            outcome.deals,
            outcome.run_id,
        )
        return outcome

    def _detach_quietly(self) -> None:
        """Release the terminal without letting cleanup mask a real failure."""
        if self._adapter is None:
            return
        try:
            self._adapter.detach()
        except Exception as exc:  # noqa: BLE001 -- cleanup must not raise
            LOGGER.debug("detach failed harmlessly: %s", exc)
