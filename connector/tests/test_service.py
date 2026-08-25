"""The loop's decisions: what it reports, what it retries, and what stops it.

Why this test exists
--------------------
Every rule in ``service.py`` is a product decision that looks like plumbing, and
three of them are invisible until a trader is affected:

* **Heartbeat before sync.** A trader who closed MetaTrader must not look like a
  trader whose PC is off. The web app renders "MT Terminal Offline" for the first
  and "Offline" for the second, and only the connector can tell them apart -- but
  only if it reports before it tries to read. Reorder those two calls and the
  distinction silently disappears for exactly the traders who need it.
* **An account mismatch is reported and skipped.** Not retried (retrying cannot
  fix it) and not fatal (the trader may simply be signed into their other
  account).
* **A 401 is the only fatal condition.** Everything else backs off.

The exit codes are part of the contract too: whatever supervises the connector
reads them, so 2 (revoked), 1 (non-retryable) and 0 (the user stopped it) are
asserted here rather than left to a reader of the source.

Both collaborators are faked, and both write to one shared journal -- ordering
between the client and the adapter is the thing under test, so it has to be
observable in one list. No terminal, no socket, no clock.
"""

from __future__ import annotations

import logging
import random
import unittest
import uuid
from datetime import datetime, timedelta, timezone
from typing import Any

from fortaflow_connector.adapters.base import (
    AccountMismatch,
    PlatformAdapter,
    SyncBatch,
    TerminalIdentity,
    TerminalUnavailable,
)
from fortaflow_connector.client import ApiError, DeviceRevoked, IngestReceipt
from fortaflow_connector.config import DeviceRegistration, Settings
from fortaflow_connector.service import (
    BACKOFF_BASE_SECONDS,
    BACKOFF_CAP_SECONDS,
    ConnectorService,
    backoff_delay,
)

#: A fixed instant, so a window assertion is arithmetic rather than a race.
NOW = datetime(2025, 6, 1, 12, 0, 0, tzinfo=timezone.utc)

IDENTITY = TerminalIdentity(
    online=True,
    build=4620,
    name="MetaTrader 5",
    company="IC Markets Ltd",
    login=51234567,
    server="ICMarketsSC-Demo",
)

BATCH = SyncBatch(
    account={"login": 51234567, "platform": "mt5"},
    positions=[{"ticket": "1"}],
    orders=[{"ticket": "2"}, {"ticket": "3"}],
    deals=[{"ticket": "4"}],
    notes=["a data note that must not stop the sync"],
)


class FakeAdapter(PlatformAdapter):
    """A terminal that does whatever the test told it to, and says what it did."""

    platform = "mt5"

    def __init__(
        self,
        journal: list[str],
        *,
        identity: TerminalIdentity = IDENTITY,
        batch: SyncBatch = BATCH,
        attach_error: Exception | None = None,
        verify_error: Exception | None = None,
        read_error: Exception | None = None,
    ) -> None:
        self.journal = journal
        self.identity = identity
        self.batch = batch
        self.attach_error = attach_error
        self.verify_error = verify_error
        self.read_error = read_error
        self.verified: list[tuple[Any, Any]] = []
        self.windows: list[tuple[datetime, datetime]] = []
        self.detaches = 0

    def attach(self) -> TerminalIdentity:
        self.journal.append("attach")
        if self.attach_error is not None:
            raise self.attach_error
        return self.identity

    def verify(self, expected_login: int | None, expected_server: str | None) -> None:
        self.journal.append("verify")
        self.verified.append((expected_login, expected_server))
        if self.verify_error is not None:
            raise self.verify_error

    def read(self, window_from: datetime, window_to: datetime) -> SyncBatch:
        self.journal.append("read")
        self.windows.append((window_from, window_to))
        if self.read_error is not None:
            raise self.read_error
        return self.batch

    def detach(self) -> None:
        self.journal.append("detach")
        self.detaches += 1


class FakeClient:
    """The transport, minus the transport. Records exactly what it was told."""

    def __init__(
        self,
        journal: list[str],
        *,
        heartbeat_result: bool = True,
        heartbeat_error: Exception | None = None,
        ingest_error: Exception | None = None,
        server_run_id: str | None = None,
    ) -> None:
        self.journal = journal
        self.heartbeat_result = heartbeat_result
        self.heartbeat_error = heartbeat_error
        self.ingest_error = ingest_error
        self.server_run_id = server_run_id
        self.heartbeats: list[dict[str, Any]] = []
        self.ingests: list[dict[str, Any]] = []

    def heartbeat(
        self,
        device_token: str,
        *,
        terminal_online: bool,
        terminal: dict[str, Any] | None = None,
        mt: dict[str, Any] | None = None,
    ) -> bool:
        self.journal.append("heartbeat")
        self.heartbeats.append(
            {
                "device_token": device_token,
                "terminal_online": terminal_online,
                "terminal": terminal,
                "mt": mt,
            }
        )
        if self.heartbeat_error is not None:
            raise self.heartbeat_error
        return self.heartbeat_result

    def ingest(self, device_token: str, **fields: Any) -> IngestReceipt:
        self.journal.append("ingest")
        self.ingests.append({"device_token": device_token, **fields})
        if self.ingest_error is not None:
            raise self.ingest_error
        return IngestReceipt(run_id=self.server_run_id or fields["run_id"], accepted={})


class ServiceCase(unittest.TestCase):
    def setUp(self) -> None:
        # The loop logs a warning per data note and per retry. That is correct
        # behaviour and unreadable test output, so it is muted rather than removed.
        logging.disable(logging.CRITICAL)
        self.addCleanup(logging.disable, logging.NOTSET)
        self.journal: list[str] = []
        self.settings = Settings(sync_seconds=60, heartbeat_seconds=60, history_days=30)
        self.registration = DeviceRegistration(
            device_token="dt-secret-token",
            connection_id="conn-1",
            expected_login=51234567,
            expected_server="ICMarketsSC-Demo",
        )

    def build(
        self,
        *,
        adapter: FakeAdapter | None = None,
        client: FakeClient | None = None,
        sleeper: Any = None,
        settings: Settings | None = None,
    ) -> ConnectorService:
        self.adapter = adapter or FakeAdapter(self.journal)
        self.client = client or FakeClient(self.journal)
        self.slept: list[float] = []
        return ConnectorService(
            settings or self.settings,
            self.registration,
            self.client,
            adapter=self.adapter,
            sleeper=sleeper or self.slept.append,
            clock=lambda: NOW,
            rng=random.Random(1234),
        )

    def stop_after(self, sleeps: int, error: type[BaseException] = KeyboardInterrupt) -> Any:
        """A sleeper that lets the loop turn ``sleeps`` times, then breaks it."""
        self.slept = []

        def sleeper(delay: float) -> None:
            self.slept.append(delay)
            if len(self.slept) >= sleeps:
                raise error()

        return sleeper


class OrderOfOperationsTest(ServiceCase):
    def test_the_heartbeat_goes_out_before_any_reading(self) -> None:
        # Product requirement. If reading came first, a trader with MT5 closed
        # would be indistinguishable from a trader whose machine is off.
        service = self.build()
        service.run_once()
        self.assertLess(self.journal.index("heartbeat"), self.journal.index("read"))

    def test_a_healthy_pass_attaches_heartbeats_verifies_reads_then_ingests(self) -> None:
        service = self.build()
        service.run_once()
        self.assertEqual(["attach", "heartbeat", "verify", "read", "ingest"], self.journal)

    def test_a_healthy_pass_reports_what_it_synced(self) -> None:
        service = self.build()
        outcome = service.run_once()
        self.assertTrue(outcome.synced)
        self.assertTrue(outcome.heartbeat_ok)
        self.assertEqual((1, 2, 1), (outcome.positions, outcome.orders, outcome.deals))

    def test_the_heartbeat_carries_the_device_token(self) -> None:
        service = self.build()
        service.run_once()
        self.assertEqual("dt-secret-token", self.client.heartbeats[0]["device_token"])

    def test_data_notes_do_not_stop_a_sync(self) -> None:
        service = self.build()
        self.assertTrue(service.run_once().synced)


class TerminalOfflineTest(ServiceCase):
    """"MT Terminal Offline" is not "Offline", and this is where that is decided.

    Product requirement, all four assertions. A pass with no terminal must still
    reach FortaFlow, must say the terminal specifically is down, and must not
    pretend to have synced anything.
    """

    def offline(self) -> Any:
        adapter = FakeAdapter(
            self.journal, attach_error=TerminalUnavailable("MetaTrader is not running")
        )
        return self.build(adapter=adapter)

    def test_a_terminal_offline_pass_still_heartbeats(self) -> None:
        self.offline().run_once()
        self.assertIn("heartbeat", self.journal)

    def test_it_heartbeats_with_terminal_online_false(self) -> None:
        self.offline().run_once()
        self.assertIs(False, self.client.heartbeats[0]["terminal_online"])

    def test_it_returns_without_reading_or_ingesting(self) -> None:
        outcome = self.offline().run_once()
        self.assertNotIn("read", self.journal)
        self.assertNotIn("ingest", self.journal)
        self.assertFalse(outcome.synced)

    def test_it_does_not_raise(self) -> None:
        # An absent terminal is a state to report, not an error to escalate.
        outcome = self.offline().run_once()
        self.assertTrue(outcome.heartbeat_ok)
        self.assertFalse(outcome.terminal_online)

    def test_it_explains_which_state_it_is_in(self) -> None:
        outcome = self.offline().run_once()
        self.assertIn("MetaTrader is not running", outcome.detail)

    def test_an_offline_pass_sends_no_terminal_identity_it_does_not_have(self) -> None:
        self.offline().run_once()
        self.assertEqual({}, self.client.heartbeats[0]["mt"])


class AccountMismatchTest(ServiceCase):
    """Reported, skipped, and neither retried nor fatal."""

    def mismatched(self, sleeper: Any = None) -> Any:
        adapter = FakeAdapter(
            self.journal, verify_error=AccountMismatch("paired to 51234567, terminal is 999")
        )
        return self.build(adapter=adapter, sleeper=sleeper)

    def test_a_mismatch_does_not_raise_out_of_the_pass(self) -> None:
        outcome = self.mismatched().run_once()
        self.assertFalse(outcome.synced)

    def test_a_mismatch_reads_nothing(self) -> None:
        # The refusal is the feature: syncing whatever was found would hand one
        # trader another trader's data.
        self.mismatched().run_once()
        self.assertNotIn("read", self.journal)
        self.assertNotIn("ingest", self.journal)

    def test_a_mismatch_is_still_heartbeated(self) -> None:
        self.mismatched().run_once()
        self.assertEqual(1, len(self.client.heartbeats))

    def test_a_mismatch_is_reported_in_the_outcome(self) -> None:
        outcome = self.mismatched().run_once()
        self.assertIn("51234567", outcome.detail)

    def test_a_mismatch_releases_the_terminal(self) -> None:
        self.mismatched().run_once()
        self.assertIn("detach", self.journal)

    def test_a_mismatch_is_not_fatal_and_is_not_backed_off(self) -> None:
        # The loop keeps its normal cadence: a mismatch is not a failure to retry,
        # so the next pass is one sync interval away, not a backoff away.
        service = self.mismatched(sleeper=self.stop_after(2))
        self.assertEqual(0, service.run_forever())
        self.assertEqual([60.0, 60.0], [float(delay) for delay in self.slept])

    def test_verify_is_given_the_paired_identity(self) -> None:
        service = self.build()
        service.run_once()
        self.assertEqual([(51234567, "ICMarketsSC-Demo")], self.adapter.verified)


class ExitCodeTest(ServiceCase):
    def test_a_revoked_device_exits_two(self) -> None:
        client = FakeClient(
            self.journal, heartbeat_error=DeviceRevoked(401, "this device was removed")
        )
        service = self.build(client=client)
        self.assertEqual(2, service.run_forever())

    def test_a_revoked_device_is_never_retried(self) -> None:
        client = FakeClient(
            self.journal, heartbeat_error=DeviceRevoked(401, "this device was removed")
        )
        service = self.build(client=client)
        service.run_forever()
        self.assertEqual([], self.slept)
        self.assertEqual(1, len(self.client.heartbeats))

    def test_a_non_retryable_api_error_exits_one(self) -> None:
        client = FakeClient(self.journal, heartbeat_error=ApiError(400, "malformed payload"))
        service = self.build(client=client)
        self.assertEqual(1, service.run_forever())

    def test_a_keyboard_interrupt_exits_zero(self) -> None:
        # The trader closing the window is a normal way to stop, not a crash.
        client = FakeClient(self.journal, heartbeat_error=KeyboardInterrupt())
        service = self.build(client=client)
        self.assertEqual(0, service.run_forever())

    def test_stopping_releases_the_terminal(self) -> None:
        client = FakeClient(self.journal, heartbeat_error=KeyboardInterrupt())
        service = self.build(client=client)
        service.run_forever()
        self.assertIn("detach", self.journal)

    def test_a_retryable_error_backs_off_and_tries_again(self) -> None:
        client = FakeClient(self.journal, heartbeat_error=ApiError(503, "upstream is down"))
        service = self.build(client=client, sleeper=self.stop_after(3))
        self.assertEqual(0, service.run_forever())
        self.assertEqual(3, len(self.client.heartbeats))

    def test_a_retryable_error_sleeps_a_backoff_not_the_sync_interval(self) -> None:
        client = FakeClient(self.journal, heartbeat_error=ApiError(500, "boom"))
        service = self.build(client=client, sleeper=self.stop_after(2))
        service.run_forever()
        for delay in self.slept:
            self.assertLessEqual(BACKOFF_BASE_SECONDS, delay)
            self.assertLessEqual(delay, BACKOFF_CAP_SECONDS)


class BackoffTest(unittest.TestCase):
    """Exponential, capped, jittered. The jitter is a fleet-safety requirement.

    FortaFlow's own outage is the event most likely to knock every connector
    offline at once, so un-jittered backoff would bring the whole fleet back in
    lockstep, at the same second, repeatedly. Do not replace ``uniform`` with a
    fixed delay to make a test simpler.
    """

    def ceiling(self, failures: int) -> float:
        return min(BACKOFF_CAP_SECONDS, BACKOFF_BASE_SECONDS * (2 ** max(failures - 1, 0)))

    def test_every_delay_sits_inside_its_own_ceiling(self) -> None:
        rng = random.Random(7)
        for failures in range(1, 20):
            with self.subTest(failures=failures):
                delay = backoff_delay(failures, rng=rng)
                self.assertGreaterEqual(delay, BACKOFF_BASE_SECONDS)
                self.assertLessEqual(delay, self.ceiling(failures))

    def test_the_ceiling_never_decreases(self) -> None:
        ceilings = [self.ceiling(failures) for failures in range(1, 20)]
        self.assertEqual(ceilings, sorted(ceilings))

    def test_the_ceiling_stops_growing_at_the_cap(self) -> None:
        rng = random.Random(7)
        for failures in (12, 40, 400):
            with self.subTest(failures=failures):
                self.assertLessEqual(backoff_delay(failures, rng=rng), BACKOFF_CAP_SECONDS)

    def test_two_failure_counts_land_in_their_own_ranges(self) -> None:
        rng = random.Random(99)
        early = backoff_delay(2, rng=rng)
        late = backoff_delay(9, rng=rng)
        self.assertLessEqual(early, self.ceiling(2))
        self.assertGreaterEqual(late, BACKOFF_BASE_SECONDS)
        self.assertLessEqual(late, self.ceiling(9))

    def test_the_same_failure_count_does_not_produce_the_same_delay(self) -> None:
        rng = random.Random(2024)
        draws = {backoff_delay(6, rng=rng) for _ in range(20)}
        self.assertGreater(len(draws), 1, "backoff must be jittered across the fleet")

    def test_a_zeroth_failure_still_waits_at_least_the_base(self) -> None:
        self.assertEqual(BACKOFF_BASE_SECONDS, backoff_delay(0, rng=random.Random(1)))


class RunIdTest(ServiceCase):
    def test_the_run_id_is_generated_before_the_request(self) -> None:
        # It has to exist client-side so that a retry after a timeout is
        # recognisably the same run rather than a second one.
        service = self.build()
        service.run_once()
        sent = self.client.ingests[0]["run_id"]
        self.assertEqual(4, uuid.UUID(sent).version)

    def test_the_run_id_is_the_same_one_the_pass_reports(self) -> None:
        service = self.build()
        outcome = service.run_once()
        self.assertEqual(self.client.ingests[0]["run_id"], outcome.run_id)

    def test_each_pass_gets_its_own_run_id(self) -> None:
        service = self.build()
        service.run_once()
        service.run_once()
        first, second = (ingest["run_id"] for ingest in self.client.ingests)
        self.assertNotEqual(first, second)

    def test_a_server_supplied_run_id_does_not_replace_the_local_one(self) -> None:
        # The run id is the connector's own correlation handle: it is what a support
        # ticket quotes and what ties one run's chunks together in
        # `provider_sync_jobs.payload`. A server that echoes a different id must not be
        # able to rename it. `__init__.py:6-8` states the connector acts on nothing in
        # a response, and a response value displacing a client-owned identifier is the
        # smallest possible version of exactly that -- harmless here, and the reason
        # there is no precedent for reading response fields into state at all.
        client = FakeClient(self.journal, server_run_id="server-decided-run-id")
        service = self.build(client=client)
        outcome = service.run_once()
        self.assertEqual(self.client.ingests[0]["run_id"], outcome.run_id)


class WindowTest(ServiceCase):
    def test_the_read_window_is_history_days_wide(self) -> None:
        service = self.build()
        service.run_once()
        window_from, window_to = self.adapter.windows[0]
        self.assertEqual(timedelta(days=30), window_to - window_from)

    def test_the_window_ends_now(self) -> None:
        service = self.build()
        service.run_once()
        self.assertEqual(NOW, self.adapter.windows[0][1])

    def test_a_configured_history_length_is_honoured(self) -> None:
        service = self.build(settings=Settings(history_days=7))
        service.run_once()
        window_from, window_to = self.adapter.windows[0]
        self.assertEqual(timedelta(days=7), window_to - window_from)

    def test_the_window_reaches_the_server_as_iso_utc(self) -> None:
        service = self.build()
        service.run_once()
        self.assertEqual("2025-06-01T12:00:00Z", self.client.ingests[0]["window_to"])


class CadenceTest(ServiceCase):
    def test_the_interval_comes_from_settings_not_from_a_response(self) -> None:
        # A loop that took its cadence from a response would be taking
        # instructions from the server. See the invariant in client.py.
        service = self.build(settings=Settings(sync_seconds=42), sleeper=self.stop_after(1))
        service.run_forever()
        self.assertEqual([42], self.slept)

    def test_a_successful_pass_clears_the_failure_count(self) -> None:
        service = self.build(sleeper=self.stop_after(1))
        service.run_forever()
        self.assertEqual([60], self.slept)


if __name__ == "__main__":
    unittest.main()
