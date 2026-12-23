"""The transport. It talks in one direction, and that is the security model.

NO INBOUND COMMAND CHANNEL
--------------------------
This connector only ever POSTs. It never polls for instructions, never opens a
socket the server can write to, never subscribes to anything, and never acts on
anything in a response body. It decides when to sync from :mod:`config` and the
trader's own command line -- local state, on the trader's own machine.

Four responses come back. ``pair`` returns a token and the account this device
is allowed to read; ``heartbeat``, ``ingest`` and ``unpair`` return receipts. Every one of
them is destructured here into a frozen dataclass with named fields, and any
other field in the body is logged by name and discarded. Nothing in a response
reaches a decision.

The consequence, stated plainly: a completely compromised FortaFlow server --
attacker holding the service-role key, the database and this endpoint -- cannot
make this connector place a trade, close a position, move funds or run a
strategy. Not because the request would be refused, but because no message
exists that would express it. There is no verb, and there is no listener. The
absence is the control, and it is only a control while it is total.

IF YOU CAME HERE TO ADD "JUST ONE SMALL REMOTE-CONFIG FIELD"
------------------------------------------------------------
The answer is no, and the field you have in mind is almost certainly one of
these: ``syncIntervalSeconds`` so support can slow down a chatty PC;
``pauseUntil`` so maintenance can quiet the fleet; ``requestFullResync`` because
a backfill would be so much easier than asking the trader; ``configVersion``,
``symbols``, ``nextAction``, ``featureFlags``. Each is harmless alone. That is
the problem: none of them will ever look like the dangerous one.

What they share is shape. Each turns the response from a receipt into an
instruction, and each hands the next contributor the only argument that is ever
needed -- "we already read a field from the response, this is the same thing."
Once cadence comes from the server, the reason this file can promise a
compromised server cannot reach the terminal is gone, and no code review will
notice the promise leaving, because no diff will delete it.

If FortaFlow genuinely needs to influence a running connector, that is a product
decision with a threat model attached and a trader consenting to it -- not a
field added to a receipt. Until then: read what is named here, drop the rest, and
leave the docstring intact so the next person has to argue with it too.

WHAT IS NEVER LOGGED
--------------------
The device token. Not at debug level, not in an exception message, not on a crash
path. ``Authorization`` is replaced with a placeholder before any header dict
reaches a logger, request bodies are never logged (``pair`` carries the pairing
code), and no exception raised in this module is constructed from a header value
or a token. Response bodies are truncated and logged only on an API error, where
they carry a server message and never the token -- the server returns it exactly
once, to ``pair``, and that path does not log its body.
"""

from __future__ import annotations

import json
import logging
import urllib.error
import urllib.request
from dataclasses import dataclass, field
from typing import Any, Callable

from .config import REDACTED

LOGGER = logging.getLogger(__name__)

ENDPOINT_PATH = "/functions/v1/connector"

#: ``(url, body, headers, timeout) -> (status, body)``. Injected by the tests so
#: no test needs a network, and so nothing here needs a live server to be proven.
Transport = Callable[[str, bytes, "dict[str, str]", float], "tuple[int, bytes]"]


class ConnectorError(RuntimeError):
    """Base class for every failure this module raises."""

    #: Whether the service loop should back off and try again.
    retryable = False


class TransportFailure(ConnectorError):
    """The request never got an answer: DNS, TLS, timeout, cable unplugged.

    Routine on a trader's PC and always retryable. Carries no request detail
    beyond the URL, so a token cannot ride out in the message.
    """

    retryable = True


class ApiError(ConnectorError):
    """The server answered, and the answer was not success."""

    def __init__(self, status: int, message: str) -> None:
        super().__init__(f"FortaFlow API returned HTTP {status}: {message}")
        self.status = status
        self.message = message
        #: 5xx and 429 are the server's problem and worth retrying. 4xx is ours.
        self.retryable = status >= 500 or status == 429


class DeviceRevoked(ApiError):
    """HTTP 401. This device's token is no longer accepted.

    Never retried, anywhere. A 401 means the trader (or FortaFlow) removed this
    connection, and a connector that retried it would hammer the endpoint with a
    credential that will never work again, forever. The loop stops and exits
    non-zero so whatever supervises it reports a real failure.
    """

    retryable = False


class PairingFailed(ApiError):
    """The pairing code was wrong, expired, or already used.

    Pairing is one-time by design: a second attempt with the same code fails, so
    this is the expected outcome of running ``pair`` twice.
    """

    retryable = False


@dataclass(frozen=True)
class PairingResult:
    """Everything ``pair`` returns, and nothing else it might have sent."""

    device_token: str
    connection_id: str
    expected_login: int | None = None
    expected_server: str | None = None

    def __repr__(self) -> str:
        return (
            f"PairingResult(device_token={REDACTED!r}, "
            f"connection_id={self.connection_id!r}, "
            f"expected_login={self.expected_login!r}, "
            f"expected_server={self.expected_server!r})"
        )

    __str__ = __repr__


@dataclass(frozen=True)
class IngestReceipt:
    """A receipt, for logging. Deliberately inert -- nothing branches on it."""

    run_id: str = ""
    accepted: dict[str, Any] = field(default_factory=dict)


#: The only response fields any caller reads. Anything else is logged by name and
#: dropped -- which is how an attempt to grow a command channel becomes visible.
KNOWN_RESPONSE_FIELDS: dict[str, frozenset[str]] = {
    "pair": frozenset({"deviceToken", "connectionId", "expectedLogin", "expectedServer"}),
    "heartbeat": frozenset({"ok"}),
    "ingest": frozenset({"ok", "runId", "accepted"}),
    "unpair": frozenset({"ok"}),
}


def urllib_transport(
    url: str, body: bytes, headers: dict[str, str], timeout: float
) -> tuple[int, bytes]:
    """The default transport: stdlib only, so installing this needs no compiler.

    Returns the status and body for error statuses too, rather than raising, so
    that :class:`ConnectorClient` owns the whole status-to-exception mapping.
    """
    request = urllib.request.Request(url, data=body, headers=headers, method="POST")
    try:
        with urllib.request.urlopen(request, timeout=timeout) as response:
            return int(response.status), response.read()
    except urllib.error.HTTPError as exc:  # an answer, just not a good one
        return int(exc.code), exc.read() or b""
    except urllib.error.URLError as exc:
        raise TransportFailure(f"could not reach {url}: {exc.reason}") from exc
    except TimeoutError as exc:
        raise TransportFailure(f"{url} timed out") from exc
    except OSError as exc:
        raise TransportFailure(f"could not reach {url}: {exc}") from exc


def redacted_headers(headers: dict[str, str]) -> dict[str, str]:
    """A copy safe to log. The only function permitted to hand headers to a logger."""
    return {
        name: (REDACTED if name.lower() == "authorization" else value)
        for name, value in headers.items()
    }


def _report_unexpected(action: str, payload: dict[str, Any]) -> None:
    """Make an attempt to grow a command channel loud rather than silent.

    Names only, never values: the point is that a new field was noticed and
    ignored, and a value could be anything at all.
    """
    unexpected = sorted(set(payload) - KNOWN_RESPONSE_FIELDS.get(action, frozenset()))
    if unexpected:
        LOGGER.warning(
            "ignoring unrecognised field(s) in the %s response: %s. This connector "
            "acts on no instruction from the server -- see client.py.",
            action,
            ", ".join(unexpected),
        )


def _server_message(raw: bytes) -> str:
    """A human-readable reason from an error body. Only ever called on 4xx/5xx.

    A failed response cannot carry a device token -- the server returns one only
    in a successful ``pair`` body -- so this is safe to surface and to log.
    """
    try:
        parsed = json.loads(raw.decode("utf-8", "replace"))
    except ValueError:
        return raw.decode("utf-8", "replace")[:200].strip() or "no response body"
    if isinstance(parsed, dict):
        for key in ("error", "message", "msg"):
            value = parsed.get(key)
            if isinstance(value, str) and value.strip():
                return value.strip()[:300]
    return "no error message"


class ConnectorClient:
    """Outbound-only client for ``POST {api_url}/functions/v1/connector``.

    Stateless apart from configuration: the token is passed in per call rather
    than held on the instance, so no attribute of this object needs redacting.
    """

    def __init__(
        self,
        api_url: str,
        *,
        connector_version: str,
        timeout: float = 30.0,
        transport: Transport | None = None,
    ) -> None:
        self.url = api_url.rstrip("/") + ENDPOINT_PATH
        self.connector_version = connector_version
        self.timeout = float(timeout)
        self._transport = transport or urllib_transport

    def pair(self, code: str, *, label: str, platform: str = "mt5") -> PairingResult:
        """Exchange a one-time pairing code for a device token. No auth header."""
        payload = self._post(
            "pair",
            {
                "action": "pair",
                "code": code,
                "device": {
                    "label": label,
                    "platform": platform,
                    "connectorVersion": self.connector_version,
                },
            },
            token=None,
        )
        token = payload.get("deviceToken")
        connection_id = payload.get("connectionId")
        if not isinstance(token, str) or not token.strip():
            raise PairingFailed(200, "the server did not return a device token")
        if not isinstance(connection_id, str) or not connection_id.strip():
            raise PairingFailed(200, "the server did not return a connection id")
        return PairingResult(
            device_token=token.strip(),
            connection_id=connection_id.strip(),
            expected_login=_as_int(payload.get("expectedLogin")),
            expected_server=_as_str(payload.get("expectedServer")),
        )

    def heartbeat(
        self,
        device_token: str,
        *,
        terminal_online: bool,
        terminal: dict[str, Any] | None = None,
        mt: dict[str, Any] | None = None,
    ) -> bool:
        """Report liveness. ``terminal_online=False`` is a normal, expected report."""
        payload = self._post(
            "heartbeat",
            {
                "action": "heartbeat",
                "terminalOnline": bool(terminal_online),
                "terminal": dict(terminal or {}),
                "mt": dict(mt or {}),
            },
            token=device_token,
        )
        return payload.get("ok") is True

    def ingest(
        self,
        device_token: str,
        *,
        run_id: str,
        window_from: Any,
        window_to: Any,
        final: bool,
        account: dict[str, Any],
        positions: list[dict[str, Any]] | None = None,
        orders: list[dict[str, Any]] | None = None,
        deals: list[dict[str, Any]] | None = None,
    ) -> IngestReceipt:
        """Push one window of read data. ``final`` closes the run server-side."""
        payload = self._post(
            "ingest",
            {
                "action": "ingest",
                "runId": run_id,
                "window": {"from": window_from, "to": window_to},
                "final": bool(final),
                "account": account,
                "positions": list(positions or []),
                "orders": list(orders or []),
                "deals": list(deals or []),
            },
            token=device_token,
        )
        accepted = payload.get("accepted")
        return IngestReceipt(
            # The run id is the one WE minted, and the server's copy is discarded
            # rather than preferred. `ingest.ts` reads `runId` off the request body and
            # echoes it back, so the field carries no information this process did not
            # already have -- but reading it back would make a server response able to
            # change connector state, which is the one thing the protocol is built not
            # to allow (see INVARIANT 1 in `supabase/functions/connector/index.ts`).
            # Here that would only mislabel a log line; the point is that there is no
            # field in any response this client reads for its own state, so there is no
            # precedent to extend later.
            run_id=run_id,
            accepted=accepted if isinstance(accepted, dict) else {},
        )

    def unpair(self, device_token: str) -> None:
        """Tell FortaFlow this device deleted its own pairing. Returning means it knows."""
        payload = self._post("unpair", {"action": "unpair"}, token=device_token)
        if payload.get("ok") is not True:
            raise ApiError(200, "the server did not confirm the removal")

    def _post(self, action: str, body: dict[str, Any], *, token: str | None) -> dict[str, Any]:
        """The single egress point. Every status-to-exception rule lives here."""
        encoded = json.dumps(body, default=str).encode("utf-8")
        headers = {
            "content-type": "application/json",
            "accept": "application/json",
            "user-agent": f"FortaFlowConnector/{self.connector_version}",
        }
        if token:
            headers["Authorization"] = f"Bearer {token}"
        # Redacted headers, and a byte count instead of the body: the `pair` body
        # holds a pairing code and the header holds the token. Never log either.
        LOGGER.debug(
            "POST %s action=%s bytes=%d headers=%s",
            self.url,
            action,
            len(encoded),
            redacted_headers(headers),
        )
        status, raw = self._transport(self.url, encoded, headers, self.timeout)
        if status == 401:
            raise DeviceRevoked(
                401,
                "this device is no longer authorised. Reconnect this computer in "
                "FortaFlow under Settings, then Connections, and pair again. If you "
                "disconnected it on purpose, run 'python -m fortaflow_connector unpair' "
                "to remove what is left on this computer.",
            )
        if status >= 400:
            message = _server_message(raw)
            if action == "pair":
                raise PairingFailed(status, message)
            raise ApiError(status, message)
        try:
            payload = json.loads(raw.decode("utf-8", "replace")) if raw else {}
        except ValueError as exc:
            raise ApiError(status, "the response was not valid JSON") from exc
        if not isinstance(payload, dict):
            raise ApiError(status, "the response was not a JSON object")
        _report_unexpected(action, payload)
        return payload


def _as_int(value: Any) -> int | None:
    try:
        return int(value)
    except (TypeError, ValueError):
        return None


def _as_str(value: Any) -> str | None:
    return value.strip() or None if isinstance(value, str) else None
