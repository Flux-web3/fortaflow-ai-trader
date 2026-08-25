"""MetaTrader 5, read through the allowlist wrapper.

This file is a translator and nothing else. It reads the local terminal through
``fortaflow_connector.mt5_readonly`` -- it does not import the terminal package,
and ``connector/tests/test_readonly.py`` fails the build if it ever does -- and
turns what it read into the wire shape: ``snake_case`` -> ``camelCase``, integer
enums widened to MetaQuotes names, epoch times to ISO-8601 UTC, tickets to
strings.

It deliberately does **not** normalise. No derived values, no schema decisions,
no folding of two fields into one. FortaFlow's normalisation is ~600 lines of
server-side mappers keyed on MetaQuotes enum names, and it stays there: a
connector that owned the schema contract would put that contract on the trader's
own machine, where every change becomes a redeploy someone else has to perform.
See ``docs/integrations/mt5-connector-plan.md`` section 9.

Four things here are load-bearing and look like details:

1. ``sl=0.0`` / ``tp=0.0`` means *not set*. The terminal has no null, so an
   untouched stop arrives as zero. Emitting it verbatim "would report a stop at
   the top of the price scale as a stop at zero" -- the same bug the server's
   ``num()`` helper exists to prevent, arriving mirrored. Unset stops are
   ``None``. The same holds for ticket-shaped integers: ``position_by_id == 0``
   means *no attached position*, not position number zero.
2. ``positions_get()`` publishes one ``profit``, and the server's position
   mapper wants unrealised and realised separately. ``profit`` is the unrealised
   figure, so that is what it is emitted as; realised is **absent**, not zero and
   not a copy. Realised-per-position can only be reconstructed by grouping
   ``history_deals_get()`` on ``position_id``, which needs history the connector's
   window does not contain. That reconstruction is a server concern; a guess here
   would be indistinguishable from a fact downstream.
3. Tickets are integers locally and become string identifiers server-side, so
   they are emitted as strings here rather than converted at the far end where a
   float coercion could round one.
4. ``time_msc`` is milliseconds since the epoch, ``time`` is seconds. Both are
   emitted as ISO-8601 UTC, and the millisecond field keeps its milliseconds
   (integer arithmetic, not ``/1000``, so no binary-float artefacts).

Enum fields outside this connector's five tables -- ``reason``, ``type_time``,
``type_filling``, ``trade_mode``, ``margin_mode``, ``margin_so_mode`` -- are
forwarded as the raw integers the terminal returned, and a note says so on every
batch that contains one. Silently shipping an integer where the server reads a
name is exactly the mislabelling this module is built to avoid; a visible gap is
the cheaper failure.
"""

from __future__ import annotations

from datetime import datetime, timezone
from typing import Any, Iterable

from fortaflow_connector import mt5_readonly as terminal
from fortaflow_connector.adapters.base import (
    AccountMismatch,
    PlatformAdapter,
    SyncBatch,
    TerminalIdentity,
    TerminalUnavailable,
)
from fortaflow_connector.enums import (
    DEAL_ENTRY,
    DEAL_TYPE,
    ORDER_STATE,
    ORDER_TYPE,
    POSITION_TYPE,
    EnumTable,
)

__all__ = ["Mt5Adapter", "RAW_ENUM_NOTE"]

#: Emitted once per batch when a raw enum integer was forwarded unwidened.
RAW_ENUM_NOTE = (
    "raw enum integers forwarded unwidened: reason, typeTime, typeFilling, "
    "tradeMode, marginMode, marginSoMode. These are not in the connector's five "
    "enum tables; the server must widen them or read them as integers."
)


def _camel(snake: str) -> str:
    """``time_msc`` -> ``timeMsc``. The whole of the field-name translation."""
    head, *rest = snake.split("_")
    return head + "".join(word[:1].upper() + word[1:] for word in rest)


def _text(value: Any) -> str | None:
    return value if isinstance(value, str) else None


def _int(value: Any) -> int | None:
    """A whole number, truncating a float.

    Truncation is right for the timestamp fields that use this and wrong for tickets,
    which is why ``_ticket`` does not call it. A terminal that ever reported
    ``1609459200.5`` for ``time`` loses half a second here and nothing else, whereas
    refusing the value would drop the timestamp, and a deal with no execution time is
    a deal the app cannot place in any window the trader looks at.
    """
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    return int(value)


def _bool(value: Any) -> bool | None:
    return bool(value) if isinstance(value, (bool, int)) else None


def _num(value: Any) -> float | None:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    return float(value)


def _level(value: Any) -> float | None:
    """A price level where the terminal spells "unset" as ``0.0``."""
    number = _num(value)
    return None if number is None or number == 0.0 else number


def _ticket(value: Any) -> str | None:
    """A ticket-shaped integer. ``0`` is the terminal's "none", not a ticket.

    A FRACTIONAL VALUE IS REFUSED RATHER THAN TRUNCATED. ``int(3.7)`` is ``3``, which
    is not a rounding error but a *different ticket that also looks valid*. Every join
    in the payload is keyed on this string -- deal to order, deal to position -- so a
    truncated ticket silently reattributes one trader's fill to a different trade of
    their own, and nothing downstream can detect it because the value is well-formed.
    Returning ``None`` drops the row instead, which shows up as a gap between what the
    connector sent and what ``ingest`` reports accepted.

    A real MT5 terminal always reports integral tickets, so this branch should never
    be taken. It is here because the cost of being wrong is a corrupted history and
    the cost of the check is one comparison.
    """
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    # NaN and both infinities are not integral, so they leave by this door too.
    if isinstance(value, float) and not value.is_integer():
        return None
    number = int(value)
    return None if number == 0 else str(number)


def _iso_seconds(value: Any) -> str | None:
    number = _int(value)
    if number is None or number == 0:
        return None
    return _stamp(datetime.fromtimestamp(number, tz=timezone.utc))


def _iso_millis(value: Any) -> str | None:
    number = _int(value)
    if number is None or number == 0:
        return None
    whole, remainder = divmod(number, 1000)
    moment = datetime.fromtimestamp(whole, tz=timezone.utc)
    return _stamp(moment.replace(microsecond=remainder * 1000))


def _stamp(moment: datetime) -> str:
    return moment.isoformat().replace("+00:00", "Z")


#: Field kinds, keyed by the coercion each group's fields need.
_KINDS = {
    "text": _text,
    "int": _int,
    "bool": _bool,
    "num": _num,
    "level": _level,
    "ticket": _ticket,
    "sec": _iso_seconds,
    "msc": _iso_millis,
}

#: Enum-valued fields with no table here. Forwarded raw; see ``RAW_ENUM_NOTE``.
_RAW_ENUM_ATTRS = frozenset(
    {"reason", "type_time", "type_filling", "trade_mode", "margin_mode", "margin_so_mode"}
)

#: Emitted once per batch that contains at least one position.
POSITION_PROFIT_NOTE = (
    "positions carry `profit` as the unrealised figure only; realised-per-position "
    "is absent, not zero -- the terminal does not publish the split and it can only "
    "be rebuilt from history deals grouped by positionId, server-side"
)


def _spec(enums: tuple = (), **kinds: str):
    """Declare a group's fields by kind. Names are auto-translated to camelCase."""
    fields = tuple(
        (attr, _camel(attr), _KINDS[kind])
        for kind, names in kinds.items()
        for attr in names.split()
    )
    return fields, tuple(enums)


_ACCOUNT = _spec(
    int="login trade_mode leverage limit_orders margin_so_mode margin_mode currency_digits",
    bool="trade_allowed trade_expert fifo_close",
    num=(
        "balance credit profit equity margin margin_free margin_level margin_so_call "
        "margin_so_so margin_initial margin_maintenance assets liabilities commission_blocked"
    ),
    text="name server currency company",
)

_POSITION = _spec(
    ticket="ticket identifier",
    sec="time time_update",
    msc="time_msc time_update_msc",
    int="magic reason",
    num="volume price_open price_current swap profit",
    level="sl tp",
    text="symbol comment external_id",
    enums=(("type", POSITION_TYPE),),
)

_ORDER = _spec(
    ticket="ticket position_id position_by_id",
    sec="time_setup time_done time_expiration",
    msc="time_setup_msc time_done_msc",
    int="magic reason type_time type_filling",
    num="volume_initial volume_current price_open price_current",
    level="sl tp price_stoplimit",
    text="symbol comment external_id",
    enums=(("type", ORDER_TYPE), ("state", ORDER_STATE)),
)

_DEAL = _spec(
    ticket="ticket order position_id",
    sec="time",
    msc="time_msc",
    int="magic reason",
    num="volume price commission swap profit fee",
    text="symbol comment external_id",
    enums=(("type", DEAL_TYPE), ("entry", DEAL_ENTRY)),
)


class _Notes:
    """Batch notes, de-duplicated: one unknown enum per kind, not per row."""

    def __init__(self) -> None:
        self._seen: dict[str, None] = {}

    def add(self, note: str | None) -> None:
        if note:
            self._seen.setdefault(note, None)

    def as_list(self) -> list[str]:
        return list(self._seen)


def _map(source: Any, spec: tuple, notes: _Notes) -> dict[str, Any]:
    fields, enums = spec
    out: dict[str, Any] = {}
    for attr, key, coerce in fields:
        out[key] = coerce(getattr(source, attr, None))
        if out[key] is not None and attr in _RAW_ENUM_ATTRS:
            notes.add(RAW_ENUM_NOTE)
    for attr, table in enums:
        widened = table.widen(getattr(source, attr, None))
        out[_camel(attr)] = widened.name
        notes.add(widened.note)
    return out


def _naive_utc(moment: datetime) -> datetime:
    """The terminal reads a naive datetime as UTC and shifts an aware one."""
    if moment.tzinfo is None:
        return moment
    return moment.astimezone(timezone.utc).replace(tzinfo=None)


def _match(left: str | None, right: str | None) -> bool:
    if left is None or right is None:
        return False
    return left.strip().casefold() == right.strip().casefold()


class Mt5Adapter(PlatformAdapter):
    """The MT5 half of the platform seam. Reads; never writes."""

    platform = "mt5"

    def __init__(self) -> None:
        self._attached = False

    def attach(self) -> TerminalIdentity:
        if not terminal.initialize():
            raise TerminalUnavailable(
                f"could not attach to the local MT5 terminal: {terminal.last_error()}"
            )
        self._attached = True
        info = terminal.terminal_info()
        account = terminal.account_info()
        if account is None:
            raise TerminalUnavailable(
                "the terminal is running but published no account; the trader is "
                "signed out. Not fatal -- report the terminal offline and retry."
            )
        return TerminalIdentity(
            online=True,
            build=_int(getattr(info, "build", None)),
            name=_text(getattr(info, "name", None)),
            company=_text(getattr(info, "company", None)),
            login=_int(getattr(account, "login", None)),
            server=_text(getattr(account, "server", None)),
        )

    def verify(self, expected_login: int | None, expected_server: str | None) -> None:
        """Fail closed. Anything short of a positive match refuses the sync."""
        if expected_login is None:
            raise AccountMismatch(
                "no paired account number to verify against, so nothing can be "
                "matched; refusing to sync. The alternative to failing closed here "
                "is matching everything, which hands one trader another's data."
            )
        account = terminal.account_info()
        if account is None:
            raise AccountMismatch(
                "the attached terminal published no account information; an account "
                "that cannot be identified is a mismatch, not a pass"
            )
        found_login = _int(getattr(account, "login", None))
        found_server = _text(getattr(account, "server", None))
        if found_login != int(expected_login):
            raise AccountMismatch(
                f"this device is paired to account {int(expected_login)} but the "
                f"terminal is signed in to {found_login}; refusing to sync"
            )
        if expected_server is not None and not _match(found_server, expected_server):
            raise AccountMismatch(
                f"account {int(expected_login)} is paired on server "
                f"{expected_server!r} but the terminal reports {found_server!r}; "
                "refusing to sync"
            )

    def read(self, window_from: datetime, window_to: datetime) -> SyncBatch:
        notes = _Notes()
        account = terminal.account_info()
        if account is None:
            raise TerminalUnavailable(
                "the terminal published no account information; nothing to sync"
            )
        since, until = _naive_utc(window_from), _naive_utc(window_to)
        wire_account = _map(account, _ACCOUNT, notes)
        wire_account["platform"] = self.platform
        positions = self._rows(terminal.positions_get(), _POSITION, notes, "positions_get")
        orders = self._rows(terminal.orders_get(), _ORDER, notes, "orders_get")
        orders += self._rows(
            terminal.history_orders_get(since, until), _ORDER, notes, "history_orders_get"
        )
        deals = self._rows(
            terminal.history_deals_get(since, until), _DEAL, notes, "history_deals_get"
        )
        if positions:
            notes.add(POSITION_PROFIT_NOTE)
        return SyncBatch(
            account=wire_account,
            positions=positions,
            orders=orders,
            deals=deals,
            notes=notes.as_list(),
        )

    def detach(self) -> None:
        if not self._attached:
            return
        self._attached = False
        terminal.shutdown()

    @staticmethod
    def _rows(
        rows: Iterable[Any] | None, spec: tuple, notes: _Notes, source: str
    ) -> list[dict[str, Any]]:
        """``None`` is the package's error return, and is not the same as empty."""
        if rows is None:
            notes.add(
                f"{source} returned no result ({terminal.last_error()}); read as "
                "empty for this window, which may hide data rather than mean none"
            )
            return []
        return [_map(row, spec, notes) for row in rows]

