"""The transport: its status-to-exception rules, and what never leaks out of it.

Why this test exists
--------------------
Two invariants live in ``client.py``, and both are the kind that erode quietly.

**No inbound command channel.** The connector only ever POSTs, and it acts on
nothing in a response body. The cadence comes from ``config.py`` and the trader's
own machine. The test that matters here is the negative one: a server that sends
``syncIntervalSeconds`` must change nothing, and no field named in a response can
reach a decision. That property cannot be tested by reading the happy path, so it
is asserted structurally -- against ``KNOWN_RESPONSE_FIELDS`` -- as well as
behaviourally. If someone adds "just one small remote-config field", the
structural test fails, which is the point.

**The device token and the pairing code are never rendered.** Not in an exception
message, not in a ``repr``, not in the headers handed to a logger. So the secret
tests below stringify the exception and search it for the literal secret rather
than trusting that the code path looks careful. The pairing code travels in a
request *body* and the token in a header, and neither is ever logged -- so an
exception built from either would be the leak.

No socket is opened. ``ConnectorClient`` takes an injected transport, and the one
test that exercises the real stdlib transport patches ``urlopen`` and restores it.
"""

from __future__ import annotations

import dataclasses
import email.message
import io
import json
import logging
import unittest
import urllib.error
import urllib.request
from typing import Any

from fortaflow_connector.client import (
    ENDPOINT_PATH,
    KNOWN_RESPONSE_FIELDS,
    ApiError,
    ConnectorClient,
    ConnectorError,
    DeviceRevoked,
    IngestReceipt,
    PairingFailed,
    TransportFailure,
    redacted_headers,
    urllib_transport,
)
from fortaflow_connector.config import REDACTED

API_URL = "https://project.supabase.co"

#: The two secrets. Distinctive strings, so a search for them cannot pass by luck.
TOKEN = "dt-9f3c-THIS-IS-THE-DEVICE-TOKEN"
CODE = "PAIR-CODE-THIS-IS-THE-SECRET"


class RecordingTransport:
    """A transport that answers from a script and remembers what it was handed."""

    def __init__(self, *answers: Any) -> None:
        self.answers = list(answers) or [(200, b"{}")]
        self.calls: list[dict[str, Any]] = []

    def __call__(
        self, url: str, body: bytes, headers: dict[str, str], timeout: float
    ) -> tuple[int, bytes]:
        self.calls.append({"url": url, "body": body, "headers": headers, "timeout": timeout})
        answer = self.answers[min(len(self.calls) - 1, len(self.answers) - 1)]
        if isinstance(answer, BaseException):
            raise answer
        return answer

    @property
    def headers(self) -> dict[str, str]:
        return self.calls[0]["headers"]

    @property
    def sent(self) -> dict[str, Any]:
        return json.loads(self.calls[0]["body"].decode("utf-8"))


def json_body(payload: Any) -> bytes:
    return json.dumps(payload).encode("utf-8")


class ClientCase(unittest.TestCase):
    def setUp(self) -> None:
        # `_report_unexpected` logs a warning, correctly. Without a handler the
        # root fallback prints it into the test output; a null handler keeps the
        # run readable while leaving `assertLogs` free to capture as usual.
        logger = logging.getLogger("fortaflow_connector.client")
        handler = logging.NullHandler()
        logger.addHandler(handler)
        self.addCleanup(logger.removeHandler, handler)

    def client(self, *answers: Any) -> ConnectorClient:
        self.transport = RecordingTransport(*answers)
        return ConnectorClient(
            API_URL, connector_version="0.1.0", transport=self.transport
        )

    def assertSecretAbsent(self, secret: str, error: BaseException) -> None:
        """A secret must survive neither stringification nor a traceback frame."""
        rendered = (str(error), repr(error), repr(error.args), f"{error}", f"{error!r}")
        for text in rendered:
            self.assertNotIn(secret, text)


class StatusMappingTest(ClientCase):
    def test_a_401_is_a_revoked_device(self) -> None:
        client = self.client((401, json_body({"error": "unauthorised"})))
        with self.assertRaises(DeviceRevoked):
            client.heartbeat(TOKEN, terminal_online=True)

    def test_a_revoked_device_is_never_retryable(self) -> None:
        # Retrying a 401 would hammer the endpoint with a credential that will
        # never work again, forever.
        client = self.client((401, b""))
        with self.assertRaises(DeviceRevoked) as caught:
            client.heartbeat(TOKEN, terminal_online=True)
        self.assertFalse(caught.exception.retryable)

    def test_a_revoked_device_tells_the_trader_what_to_do(self) -> None:
        client = self.client((401, b""))
        with self.assertRaises(DeviceRevoked) as caught:
            client.heartbeat(TOKEN, terminal_online=True)
        self.assertIn("pair again", str(caught.exception))

    def test_a_401_on_pairing_is_also_revoked_rather_than_a_pairing_failure(self) -> None:
        client = self.client((401, b""))
        with self.assertRaises(DeviceRevoked):
            client.pair(CODE, label="pc")

    def test_a_400_is_not_retryable(self) -> None:
        client = self.client((400, json_body({"error": "malformed payload"})))
        with self.assertRaises(ApiError) as caught:
            client.heartbeat(TOKEN, terminal_online=True)
        self.assertFalse(caught.exception.retryable)

    def test_a_404_is_not_retryable(self) -> None:
        client = self.client((404, json_body({"error": "no such function"})))
        with self.assertRaises(ApiError) as caught:
            client.heartbeat(TOKEN, terminal_online=True)
        self.assertFalse(caught.exception.retryable)

    def test_a_500_is_retryable(self) -> None:
        client = self.client((500, json_body({"error": "boom"})))
        with self.assertRaises(ApiError) as caught:
            client.heartbeat(TOKEN, terminal_online=True)
        self.assertTrue(caught.exception.retryable)

    def test_a_503_is_retryable(self) -> None:
        client = self.client((503, json_body({"error": "upstream is down"})))
        with self.assertRaises(ApiError) as caught:
            client.heartbeat(TOKEN, terminal_online=True)
        self.assertTrue(caught.exception.retryable)

    def test_a_429_is_retryable(self) -> None:
        # Rate limiting is the server asking for patience, not a client bug.
        client = self.client((429, json_body({"error": "slow down"})))
        with self.assertRaises(ApiError) as caught:
            client.heartbeat(TOKEN, terminal_online=True)
        self.assertTrue(caught.exception.retryable)

    def test_a_transport_failure_is_retryable(self) -> None:
        client = self.client(TransportFailure("could not reach the server"))
        with self.assertRaises(TransportFailure) as caught:
            client.heartbeat(TOKEN, terminal_online=True)
        self.assertTrue(caught.exception.retryable)

    def test_an_error_names_the_status_and_the_server_message(self) -> None:
        client = self.client((502, json_body({"error": "bad gateway"})))
        with self.assertRaises(ApiError) as caught:
            client.heartbeat(TOKEN, terminal_online=True)
        self.assertIn("502", str(caught.exception))
        self.assertIn("bad gateway", str(caught.exception))

    def test_a_body_that_is_not_json_is_an_api_error(self) -> None:
        client = self.client((200, b"<html>gateway</html>"))
        with self.assertRaises(ApiError):
            client.heartbeat(TOKEN, terminal_online=True)

    def test_a_json_array_is_not_an_acceptable_response(self) -> None:
        client = self.client((200, json_body([1, 2, 3])))
        with self.assertRaises(ApiError):
            client.heartbeat(TOKEN, terminal_online=True)

    def test_every_failure_is_one_connector_error(self) -> None:
        # The loop catches ConnectorError and branches on `retryable`. Anything
        # escaping that hierarchy would crash the process instead of backing off.
        for answer in ((401, b""), (400, b""), (500, b""), TransportFailure("x")):
            with self.subTest(answer=answer):
                client = self.client(answer)
                with self.assertRaises(ConnectorError):
                    client.heartbeat(TOKEN, terminal_online=True)


class SecrecyTest(ClientCase):
    """The token and the pairing code never reach a string a human will see.

    Product requirement. These assertions search the stringified exception for the
    literal secret; do not weaken them into "looks redacted".
    """

    def test_the_token_is_absent_from_a_401(self) -> None:
        client = self.client((401, b""))
        with self.assertRaises(DeviceRevoked) as caught:
            client.heartbeat(TOKEN, terminal_online=True)
        self.assertSecretAbsent(TOKEN, caught.exception)

    def test_the_token_is_absent_from_a_server_error(self) -> None:
        client = self.client((500, json_body({"error": "boom"})))
        with self.assertRaises(ApiError) as caught:
            client.ingest(TOKEN, run_id="r1", window_from="a", window_to="b", final=True, account={})
        self.assertSecretAbsent(TOKEN, caught.exception)

    def test_the_token_is_absent_from_a_malformed_response_error(self) -> None:
        client = self.client((200, b"not json at all"))
        with self.assertRaises(ApiError) as caught:
            client.heartbeat(TOKEN, terminal_online=True)
        self.assertSecretAbsent(TOKEN, caught.exception)

    def test_the_token_is_absent_from_a_transport_failure(self) -> None:
        # The URL is fine to name; the header is not, and the two are adjacent.
        client = self.client(TransportFailure(f"could not reach {API_URL}: timed out"))
        with self.assertRaises(TransportFailure) as caught:
            client.heartbeat(TOKEN, terminal_online=True)
        self.assertSecretAbsent(TOKEN, caught.exception)

    def test_the_pairing_code_is_absent_from_a_pairing_failure(self) -> None:
        client = self.client((400, json_body({"error": "that code has expired"})))
        with self.assertRaises(PairingFailed) as caught:
            client.pair(CODE, label="trader-pc")
        self.assertSecretAbsent(CODE, caught.exception)

    def test_the_pairing_code_is_absent_when_the_server_returns_no_token(self) -> None:
        client = self.client((200, json_body({"connectionId": "c1"})))
        with self.assertRaises(PairingFailed) as caught:
            client.pair(CODE, label="trader-pc")
        self.assertSecretAbsent(CODE, caught.exception)

    def test_the_pairing_code_is_absent_when_the_server_returns_no_connection(self) -> None:
        client = self.client((200, json_body({"deviceToken": TOKEN})))
        with self.assertRaises(PairingFailed) as caught:
            client.pair(CODE, label="trader-pc")
        self.assertSecretAbsent(CODE, caught.exception)
        self.assertSecretAbsent(TOKEN, caught.exception)

    def test_a_pairing_result_redacts_its_token(self) -> None:
        client = self.client((200, json_body({"deviceToken": TOKEN, "connectionId": "c1"})))
        result = client.pair(CODE, label="trader-pc")
        self.assertEqual(TOKEN, result.device_token)
        self.assertNotIn(TOKEN, repr(result))
        self.assertNotIn(TOKEN, str(result))
        self.assertIn(REDACTED, repr(result))

    def test_no_client_attribute_holds_the_token(self) -> None:
        # The token is passed per call rather than stored, so no attribute of this
        # object needs redacting -- and a future one must not quietly appear.
        client = self.client((200, json_body({"ok": True})))
        client.heartbeat(TOKEN, terminal_online=True)
        for name, value in vars(client).items():
            with self.subTest(attribute=name):
                self.assertNotIn(TOKEN, str(value))

    def test_headers_bound_for_a_logger_have_the_token_removed(self) -> None:
        safe = redacted_headers({"Authorization": f"Bearer {TOKEN}", "accept": "application/json"})
        self.assertEqual(REDACTED, safe["Authorization"])
        self.assertEqual("application/json", safe["accept"])

    def test_redaction_does_not_depend_on_header_casing(self) -> None:
        self.assertEqual(REDACTED, redacted_headers({"authorization": f"Bearer {TOKEN}"})["authorization"])


class RequestShapeTest(ClientCase):
    def test_the_authorization_header_carries_the_device_token(self) -> None:
        client = self.client((200, json_body({"ok": True})))
        client.heartbeat(TOKEN, terminal_online=True)
        self.assertEqual(f"Bearer {TOKEN}", self.transport.headers["Authorization"])

    def test_pairing_sends_no_authorization_header(self) -> None:
        # There is no token yet; sending an empty one would invite a server that
        # accepts one.
        client = self.client((200, json_body({"deviceToken": TOKEN, "connectionId": "c1"})))
        client.pair(CODE, label="trader-pc")
        self.assertNotIn("Authorization", self.transport.headers)

    def test_every_request_goes_to_the_one_endpoint(self) -> None:
        client = self.client((200, json_body({"ok": True})))
        client.heartbeat(TOKEN, terminal_online=True)
        self.assertEqual(API_URL + ENDPOINT_PATH, self.transport.calls[0]["url"])

    def test_a_trailing_slash_on_the_api_url_does_not_double_up(self) -> None:
        transport = RecordingTransport((200, json_body({"ok": True})))
        client = ConnectorClient(
            API_URL + "/", connector_version="0.1.0", transport=transport
        )
        client.heartbeat(TOKEN, terminal_online=True)
        self.assertEqual(API_URL + ENDPOINT_PATH, transport.calls[0]["url"])

    def test_the_request_names_its_action(self) -> None:
        client = self.client((200, json_body({"ok": True})))
        client.heartbeat(TOKEN, terminal_online=True)
        self.assertEqual("heartbeat", self.transport.sent["action"])

    def test_a_terminal_offline_heartbeat_says_so_explicitly(self) -> None:
        client = self.client((200, json_body({"ok": True})))
        client.heartbeat(TOKEN, terminal_online=False)
        self.assertIs(False, self.transport.sent["terminalOnline"])


class NoInboundCommandChannelTest(ClientCase):
    """The interval is never read from a response. Structurally, not just in fact.

    Product requirement, and the one most likely to be eroded by a reasonable
    request. See the docstring in ``client.py`` before changing any of this.
    """

    def test_the_interval_is_not_a_field_any_action_reads(self) -> None:
        for action, known in KNOWN_RESPONSE_FIELDS.items():
            with self.subTest(action=action):
                self.assertNotIn("syncIntervalSeconds", known)
                self.assertNotIn("pauseUntil", known)
                self.assertNotIn("nextAction", known)
                self.assertNotIn("requestFullResync", known)

    def test_a_heartbeat_reads_exactly_one_field(self) -> None:
        self.assertEqual(frozenset({"ok"}), KNOWN_RESPONSE_FIELDS["heartbeat"])

    def test_an_interval_in_a_response_changes_nothing(self) -> None:
        client = self.client(
            (200, json_body({"ok": True, "syncIntervalSeconds": 5, "nextAction": "resync"}))
        )
        before = dict(vars(client))
        self.assertTrue(client.heartbeat(TOKEN, terminal_online=True))
        self.assertEqual(before, dict(vars(client)))

    def test_an_interval_in_a_response_is_not_returned_to_the_caller(self) -> None:
        # `heartbeat` returns a bool. There is nowhere for an interval to go, and
        # that is deliberate: the loop reads its cadence from config.py only.
        client = self.client((200, json_body({"ok": True, "syncIntervalSeconds": 5})))
        self.assertIsInstance(client.heartbeat(TOKEN, terminal_online=True), bool)

    def test_an_unrecognised_field_is_reported_by_name(self) -> None:
        # Loud rather than silent: an attempt to grow a command channel shows up
        # in the log as a field that was noticed and ignored.
        client = self.client((200, json_body({"ok": True, "syncIntervalSeconds": 5})))
        with self.assertLogs("fortaflow_connector.client", level="WARNING") as logs:
            client.heartbeat(TOKEN, terminal_online=True)
        self.assertTrue(any("syncIntervalSeconds" in line for line in logs.output))

    def test_an_unrecognised_field_is_reported_without_its_value(self) -> None:
        client = self.client((200, json_body({"ok": True, "pauseUntil": "2030-01-01"})))
        with self.assertLogs("fortaflow_connector.client", level="WARNING") as logs:
            client.heartbeat(TOKEN, terminal_online=True)
        self.assertFalse(any("2030-01-01" in line for line in logs.output))

    def test_a_receipt_can_only_carry_a_run_id_and_a_count(self) -> None:
        names = {field.name for field in dataclasses.fields(IngestReceipt)}
        self.assertEqual({"run_id", "accepted"}, names)

    def test_an_ingest_receipt_ignores_everything_it_was_not_promised(self) -> None:
        client = self.client(
            (200, json_body({"ok": True, "runId": "r1", "accepted": {"deals": 1}, "pauseUntil": "x"}))
        )
        receipt = client.ingest(
            TOKEN, run_id="r1", window_from="a", window_to="b", final=True, account={}
        )
        self.assertEqual("r1", receipt.run_id)
        self.assertEqual({"deals": 1}, receipt.accepted)
        self.assertFalse(hasattr(receipt, "pauseUntil"))

    def test_a_heartbeat_without_ok_is_not_treated_as_success(self) -> None:
        client = self.client((200, json_body({})))
        self.assertFalse(client.heartbeat(TOKEN, terminal_online=True))

    def test_a_truthy_non_true_ok_is_not_success(self) -> None:
        client = self.client((200, json_body({"ok": "yes"})))
        self.assertFalse(client.heartbeat(TOKEN, terminal_online=True))


class StdlibTransportTest(unittest.TestCase):
    """The one test that exercises the real transport. It still opens no socket."""

    def patch_urlopen(self, behaviour: Any) -> None:
        original = urllib.request.urlopen
        self.addCleanup(setattr, urllib.request, "urlopen", original)
        setattr(urllib.request, "urlopen", behaviour)

    def test_an_error_status_comes_back_as_a_status_not_an_exception(self) -> None:
        # The client owns the whole status-to-exception mapping, so the transport
        # must hand 4xx/5xx back rather than raising its own error.
        error = urllib.error.HTTPError(
            "https://project.supabase.co/functions/v1/connector",
            503,
            "Service Unavailable",
            email.message.Message(),
            io.BytesIO(json_body({"error": "upstream is down"})),
        )
        # Closed here rather than left to the collector: `urllib_transport` reads
        # the error body without closing it, which is harmless against a BytesIO
        # but emits a ResourceWarning into the test output.
        self.addCleanup(error.close)

        def raise_http_error(request: Any, timeout: float | None = None) -> Any:
            raise error

        self.patch_urlopen(raise_http_error)
        status, body = urllib_transport(API_URL + ENDPOINT_PATH, b"{}", {}, 5.0)
        self.assertEqual(503, status)
        self.assertIn(b"upstream is down", body)

    def test_an_unreachable_server_is_a_retryable_transport_failure(self) -> None:
        def raise_url_error(request: Any, timeout: float | None = None) -> Any:
            raise urllib.error.URLError("getaddrinfo failed")

        self.patch_urlopen(raise_url_error)
        with self.assertRaises(TransportFailure) as caught:
            urllib_transport(API_URL + ENDPOINT_PATH, b"{}", {}, 5.0)
        self.assertTrue(caught.exception.retryable)

    def test_a_timeout_is_a_retryable_transport_failure(self) -> None:
        def raise_timeout(request: Any, timeout: float | None = None) -> Any:
            raise TimeoutError("timed out")

        self.patch_urlopen(raise_timeout)
        with self.assertRaises(TransportFailure) as caught:
            urllib_transport(API_URL + ENDPOINT_PATH, b"{}", {}, 5.0)
        self.assertTrue(caught.exception.retryable)

    def test_a_socket_error_is_a_retryable_transport_failure(self) -> None:
        def raise_os_error(request: Any, timeout: float | None = None) -> Any:
            raise OSError("connection reset by peer")

        self.patch_urlopen(raise_os_error)
        with self.assertRaises(TransportFailure) as caught:
            urllib_transport(API_URL + ENDPOINT_PATH, b"{}", {}, 5.0)
        self.assertTrue(caught.exception.retryable)

    def test_a_transport_failure_carries_no_header_detail(self) -> None:
        def raise_url_error(request: Any, timeout: float | None = None) -> Any:
            raise urllib.error.URLError("getaddrinfo failed")

        self.patch_urlopen(raise_url_error)
        with self.assertRaises(TransportFailure) as caught:
            urllib_transport(
                API_URL + ENDPOINT_PATH,
                b"{}",
                {"Authorization": f"Bearer {TOKEN}"},
                5.0,
            )
        self.assertNotIn(TOKEN, str(caught.exception))


if __name__ == "__main__":
    unittest.main()
